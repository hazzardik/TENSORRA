import { createClient } from "@/lib/supabase/server";
import { createChatTitle, extractMemory } from "@/lib/memory";
import {
  normalizeThinkingMode,
  THINKING_MODES,
  thinkingInstructionForMode,
  type ConcreteThinkingMode,
} from "@/lib/tensorra/model-router";
import { planRequest } from "@/lib/tensorra/request-router";
import {
  buildConversationSummaryPrompt,
  buildMemoryExtractionPrompt,
  buildPlanningPrompt,
  buildPostVerificationPrompt,
  buildStudyVerificationPrompt,
  buildSystemPrompt,
} from "@/lib/tensorra/prompt";
import {
  createConversationSummary,
  createPlanningBrief,
  extractMemoriesWithModel,
  providerConfig,
  verifyAndReviseAnswer,
} from "@/lib/tensorra/provider";
import {
  searchKnowledge,
  searchSemanticMemories,
  upsertSemanticMemory,
} from "@/lib/tensorra/qdrant";
import { providerTools } from "@/lib/tensorra/tools";
import { normalizePlan } from "@/lib/tensorra/plans";
import { evaluateSafetyRequest } from "@/lib/tensorra/safety-gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type StoredMessage = { role: "user" | "assistant"; content: string };
type ProviderChunk = { choices?: Array<{ delta?: { content?: string | null } }> };
type MemoryItem = {
  content: string;
  category?: string | null;
  importance?: number | null;
  score?: number | null;
  createdAt?: string | null;
};
type KnowledgeItem = { content: string; filename?: string | null; score?: number | null };
type DocumentChunk = { document_id: string; content: string; chunk_index: number };

type ToolExecution = {
  type?: string;
  name?: string;
  arguments?: unknown;
  result?: unknown;
  search_results?: {
    results?: Array<{ title?: string; url?: string; score?: number; content?: string }>;
  };
  code_results?: Array<{ text?: string }>;
};

type ResearchSource = {
  title: string;
  url: string;
  score?: number;
};

async function loadRelevantMemories(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  query: string,
): Promise<MemoryItem[]> {
  const semantic = await searchSemanticMemories(userId, query, 12).catch(() => []);
  const { data: recent } = await supabase
    .from("memories")
    .select("content,category,importance,created_at")
    .eq("user_id", userId)
    .order("importance", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(12);

  const combined: MemoryItem[] = [
    ...semantic.map((item) => ({
      content: item.content,
      category: item.category,
      importance: item.importance,
      score: item.score,
      createdAt: item.createdAt,
    })),
    ...((recent ?? []).map((item: {
      content: string;
      category?: string | null;
      importance?: number | null;
      created_at?: string | null;
    }) => ({
      content: item.content,
      category: item.category,
      importance: item.importance,
      score: 0,
      createdAt: item.created_at,
    }))),
  ];

  const merged = new Map<string, MemoryItem>();
  for (const item of combined) {
    const key = item.content.toLocaleLowerCase().trim();
    if (!key) continue;

    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, item);
      continue;
    }

    merged.set(key, {
      ...existing,
      importance: Math.max(existing.importance ?? 0, item.importance ?? 0),
      score: Math.max(existing.score ?? 0, item.score ?? 0),
      createdAt: existing.createdAt ?? item.createdAt,
    });
  }

  const now = Date.now();
  const ranked = [...merged.values()]
    .map((item) => {
      const ageDays = item.createdAt
        ? Math.max(0, (now - new Date(item.createdAt).getTime()) / 86_400_000)
        : 365;
      const recency = ageDays <= 7 ? 0.8 : ageDays <= 30 ? 0.4 : 0;
      const explicitBoost = item.category === "explicit" ? 1.1 : 0;
      const priority =
        (item.score ?? 0) * 5 +
        Math.min(10, Math.max(1, item.importance ?? 5)) * 0.45 +
        recency +
        explicitBoost;
      return { item, priority };
    })
    .sort((a, b) => b.priority - a.priority);

  const result: MemoryItem[] = [];
  let chars = 0;
  for (const { item } of ranked) {
    if (result.length >= 7 || chars >= 3200) break;
    const remaining = 3200 - chars;
    const content = item.content.slice(0, remaining).trim();
    if (!content) continue;
    result.push({ ...item, content });
    chars += content.length;
  }

  return result;
}

async function loadRelevantKnowledge(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  chatId: string,
  query: string,
): Promise<KnowledgeItem[]> {
  const semantic = await searchKnowledge(userId, query, 6).catch(() => []);
  if (semantic.length) {
    const ids = [...new Set(semantic.map((item) => item.documentId).filter(Boolean))];
    const { data: existing } = ids.length
      ? await supabase
          .from("documents")
          .select("id")
          .eq("user_id", userId)
          .eq("source_chat_id", chatId)
          .in("id", ids)
      : { data: [] as Array<{ id: string }> };
    const allowed = new Set((existing ?? []).map((item: { id: string }) => item.id));
    const verified = semantic.filter((item) => item.documentId && allowed.has(item.documentId));
    if (verified.length) return verified.slice(0, 6);
  }

  const { data } = await supabase.rpc("search_document_chunks_lexical", {
    query_text: query,
    match_count: 6,
  });

  if (!data?.length) return [];
  const documentIds = [...new Set(data.map((item: { document_id: string }) => item.document_id))];
  const { data: docs } = await supabase
    .from("documents")
    .select("id,filename")
    .eq("user_id", userId)
    .eq("source_chat_id", chatId)
    .in("id", documentIds);

  const names = new Map(
    (docs ?? []).map((doc: { id: string; filename: string }) => [doc.id, doc.filename]),
  );

  return data
    .filter((item: { document_id: string }) => names.has(item.document_id))
    .map((item: { content: string; document_id: string; rank?: number }) => ({
      content: item.content,
      filename: names.get(item.document_id) ?? "документ",
      score: item.rank ?? 0,
    }));
}

function queryTerms(message: string) {
  const stop = new Set([
    "этот", "эта", "это", "этом", "этого", "этой", "разбери", "проанализируй",
    "расскажи", "пожалуйста", "файл", "документ", "идея", "бизнес", "what", "this",
    "that", "please", "analyze", "document", "file",
  ]);
  return [...new Set(
    (message.toLocaleLowerCase().match(/[a-zа-яё0-9]{4,}/gi) ?? [])
      .filter((term) => !stop.has(term)),
  )].slice(0, 16);
}

function selectAttachedKnowledge(
  chunks: DocumentChunk[],
  names: Map<string, string>,
  message: string,
): KnowledgeItem[] {
  if (!chunks.length) return [];

  const terms = queryTerms(message);
  const grouped = new Map<string, DocumentChunk[]>();
  for (const chunk of chunks) {
    const list = grouped.get(chunk.document_id) ?? [];
    list.push(chunk);
    grouped.set(chunk.document_id, list);
  }

  const selected = new Map<string, DocumentChunk>();

  for (const [documentId, list] of grouped) {
    const ordered = [...list].sort((a, b) => a.chunk_index - b.chunk_index);
    for (const item of ordered.slice(0, 2)) {
      selected.set(`${documentId}:${item.chunk_index}`, item);
    }
    const last = ordered.at(-1);
    if (last) selected.set(`${documentId}:${last.chunk_index}`, last);
  }

  const scored = chunks
    .map((chunk) => {
      const lower = chunk.content.toLocaleLowerCase();
      const score = terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
      return { chunk, score };
    })
    .sort((a, b) => b.score - a.score || a.chunk.chunk_index - b.chunk.chunk_index);

  for (const item of scored) {
    if (selected.size >= 14) break;
    selected.set(
      `${item.chunk.document_id}:${item.chunk.chunk_index}`,
      item.chunk,
    );
  }

  let usedChars = 0;
  const maxChars = 11000;
  const result: KnowledgeItem[] = [];

  for (const chunk of [...selected.values()].sort((a, b) => {
    if (a.document_id === b.document_id) return a.chunk_index - b.chunk_index;
    return a.document_id.localeCompare(b.document_id);
  })) {
    if (usedChars >= maxChars) break;
    const remaining = maxChars - usedChars;
    const content = chunk.content.slice(0, remaining);
    if (!content.trim()) continue;
    result.push({
      content,
      filename: names.get(chunk.document_id) ?? "прикреплённый документ",
      score: 1,
    });
    usedChars += content.length;
  }

  return result;
}

function trimConversation(messages: StoredMessage[], maxChars = 6500) {
  const result: StoredMessage[] = [];
  let used = 0;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    const content = item.content.length > remaining
      ? item.content.slice(item.content.length - remaining)
      : item.content;
    result.unshift({ ...item, content });
    used += content.length;
  }

  return result;
}


function contextBudgetForMode(mode: ConcreteThinkingMode) {
  if (mode === "fast") return 5200;
  if (mode === "balanced") return 8200;
  if (mode === "deep") return 12500;
  return 16500;
}

function partitionConversation(
  messages: StoredMessage[],
  recentBudget: number,
) {
  let used = 0;
  let start = messages.length;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const length = messages[index].content.length;
    if (used + length > recentBudget && start < messages.length) break;
    used += Math.min(length, Math.max(0, recentBudget - used));
    start = index;
    if (used >= recentBudget) break;
  }

  const recent = trimConversation(messages.slice(start), recentBudget);
  const older = messages.slice(0, start);
  return { older, recent };
}

function fallbackConversationSummary(messages: StoredMessage[]) {
  return messages
    .slice(-8)
    .map((item) => `${item.role}: ${item.content.slice(0, 450)}`)
    .join("\n")
    .slice(0, 3600);
}

async function saveMemory(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  chatId: string,
  memory: { content: string; category: string; importance: number },
) {
  const { data: duplicate } = await supabase
    .from("memories")
    .select("id")
    .eq("user_id", userId)
    .eq("content", memory.content)
    .maybeSingle();
  if (duplicate) return;

  const { data: inserted, error } = await supabase
    .from("memories")
    .insert({
      user_id: userId,
      source_chat_id: chatId,
      content: memory.content,
      category: memory.category,
      importance: memory.importance,
    })
    .select("id")
    .single();

  if (!error && inserted?.id) {
    await upsertSemanticMemory({
      id: inserted.id,
      userId,
      content: memory.content,
      category: memory.category,
      importance: memory.importance,
    }).catch(() => false);
  }
}

async function saveAssistantMessage(args: {
  supabase: Awaited<ReturnType<typeof createClient>>;
  userId: string;
  chatId: string;
  content: string;
  modelName: string;
  requestedMode: string;
  effectiveMode: ConcreteThinkingMode;
  reasoningEffort: string;
  verified: boolean;
  toolsEnabled: string[];
  routerReason: string[];
  fellBack?: boolean;
  retried?: boolean;
  fallbackReason?: string | null;
  primaryStatus?: number | null;
  retryStatus?: number | null;
  fallbackStatus?: number | null;
  complexityScore?: number;
  plannerUsed?: boolean;
  contextSummaryUsed?: boolean;
  verifierUsed?: boolean;
  verifierRevised?: boolean;
  exportFormat?: "pdf" | null;
  sources?: ResearchSource[];
}) {
  await args.supabase.from("messages").insert({
    chat_id: args.chatId,
    user_id: args.userId,
    role: "assistant",
    content: args.content,
    model_name: args.modelName,
    metadata: {
      requested_mode: args.requestedMode,
      effective_mode: args.effectiveMode,
      reasoning_effort: args.reasoningEffort,
      verified: args.verified,
      tools_enabled: args.toolsEnabled,
      router_reason: args.routerReason,
      fallback: Boolean(args.fellBack),
      retried: Boolean(args.retried),
      fallback_reason: args.fallbackReason ?? null,
      primary_status: args.primaryStatus ?? null,
      retry_status: args.retryStatus ?? null,
      fallback_status: args.fallbackStatus ?? null,
      complexity_score: args.complexityScore ?? null,
      planner_used: Boolean(args.plannerUsed),
      context_summary_used: Boolean(args.contextSummaryUsed),
      verifier_used: Boolean(args.verifierUsed),
      verifier_revised: Boolean(args.verifierRevised),
      export_format: args.exportFormat ?? null,
      sources: args.sources ?? [],
    },
  });

  await args.supabase
    .from("chats")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", args.chatId)
    .eq("user_id", args.userId);
}

function responseStreamFromText(text: string) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const parts = text.match(/.{1,72}(?:\s|$)|.{1,72}/gs) ?? [text];
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
}

async function providerFetch(args: {
  baseUrl: string;
  apiKey: string;
  payload: Record<string, unknown>;
  signal: AbortSignal;
}) {
  const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
  const providerTimeout = AbortSignal.timeout(45_000);
  const providerSignal = AbortSignal.any([args.signal, providerTimeout]);
  const timeoutResponse = () => new Response(
    "Модель не ответила за 45 секунд. Попробуй режим «Быстро» или повтори запрос позже.",
    { status: 504 },
  );
  const connectionResponse = () => new Response(
    "Не удалось установить соединение с AI-провайдером. Попробуй ещё раз.",
    { status: 502 },
  );

  const run = (payload: Record<string, unknown>) =>
    fetch(`${args.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.apiKey}`,
      },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: providerSignal,
    });

  const pauseForRetry = async (response?: Response) => {
    const retryAfter = Number(response?.headers.get("retry-after") ?? "0");
    const delay =
      Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 2
        ? retryAfter * 1000
        : 650;
    await new Promise((resolve) => setTimeout(resolve, delay));
  };

  const primaryModel = String(args.payload.model ?? "");
  const fallbackModel =
    process.env.TENSORRA_FAST_MODEL ?? "openai/gpt-oss-20b";
  const fallbackPayload = {
    ...args.payload,
    model: fallbackModel,
    reasoning_effort: "low",
    max_completion_tokens: Math.min(
      Number(args.payload.max_completion_tokens ?? 3000),
      3000,
    ),
  };

  let primaryStatus: number | null = null;
  let retryStatus: number | null = null;
  let fallbackStatus: number | null = null;
  let fallbackReason: string | null = null;

  const classifyStatus = (status: number) => {
    if (status === 429) return "rate_limit";
    if (status === 413) return "request_too_large";
    if (status === 408 || status === 504) return "upstream_timeout";
    if (status === 425) return "upstream_not_ready";
    if (status >= 500) return "upstream_server_error";
    return `upstream_http_${status}`;
  };

  const result = (
    response: Response,
    modelUsed: string,
    fellBack: boolean,
    retried: boolean,
  ) => ({
    response,
    modelUsed,
    fellBack,
    retried,
    signal: providerSignal,
    fallbackReason,
    primaryStatus,
    retryStatus,
    fallbackStatus,
  });

  const runFallback = async (reason: string, failedStatus: number | null) => {
    fallbackReason = reason;
    if (failedStatus !== null) {
      if (primaryStatus === null) primaryStatus = failedStatus;
      else retryStatus = failedStatus;
    }

    let fallback: Response;
    try {
      fallback = await run(fallbackPayload);
    } catch (error) {
      if (args.signal.aborted) throw error;
      fallback = providerTimeout.aborted ? timeoutResponse() : connectionResponse();
    }

    fallbackStatus = fallback.status;
    console.warn("TENSORRA provider fallback", {
      requestedModel: primaryModel,
      fallbackModel,
      reason,
      primaryStatus,
      retryStatus,
      fallbackStatus,
      retryAfter: fallback.headers.get("retry-after"),
      remainingTokens: fallback.headers.get("x-ratelimit-remaining-tokens"),
    });

    return fallback;
  };

  let response: Response;
  let retried = false;

  try {
    response = await run(args.payload);
  } catch (error) {
    if (args.signal.aborted) throw error;
    const fallback = await runFallback(
      providerTimeout.aborted ? "timeout" : "network_error",
      null,
    );
    return result(fallback, fallbackModel, true, false);
  }

  primaryStatus = response.status;

  if (response.status === 413) {
    await response.text().catch(() => "");
    const fallback = await runFallback("request_too_large", 413);
    return result(fallback, fallbackModel, true, false);
  }

  if (response.ok || !retryableStatuses.has(response.status)) {
    return result(response, primaryModel, false, retried);
  }

  const firstStatus = response.status;
  await response.text().catch(() => "");
  await pauseForRetry(response);
  retried = true;

  try {
    response = await run(args.payload);
  } catch (error) {
    if (args.signal.aborted) throw error;
    const fallback = await runFallback(
      providerTimeout.aborted ? "timeout_after_retry" : "network_error_after_retry",
      firstStatus,
    );
    return result(fallback, fallbackModel, true, retried);
  }

  retryStatus = response.status;

  if (response.ok || !retryableStatuses.has(response.status)) {
    return result(response, primaryModel, false, retried);
  }

  const reason = classifyStatus(response.status);
  await response.text().catch(() => "");
  await pauseForRetry(response);

  const fallback = await runFallback(reason, response.status);
  return result(fallback, fallbackModel, true, retried);
}

function userRequestedMachineJson(message: string) {
  const text = message.toLocaleLowerCase();
  return [
    "json",
    "в формате json",
    "верни json",
    "дай json",
    "json schema",
    "схема json",
    "api payload",
    "payload",
    "машиночитаем",
    "machine-readable",
    "machine readable",
  ].some((signal) => text.includes(signal));
}

function parseWholeJsonAnswer(text: string): unknown | null {
  const trimmed = text.trim();
  const unfenced = trimmed
    .replace(/^\`\`\`(?:json)?\s*/i, "")
    .replace(/\s*\`\`\`$/, "")
    .trim();

  if (!unfenced.startsWith("{") && !unfenced.startsWith("[")) return null;

  try {
    return JSON.parse(unfenced);
  } catch {
    return null;
  }
}

function looksLikeUnexpectedJsonAnswer(answer: string, userMessage: string) {
  if (userRequestedMachineJson(userMessage)) return false;
  const parsed = parseWholeJsonAnswer(answer);
  if (parsed === null) return false;

  if (Array.isArray(parsed)) return parsed.length > 0;
  return typeof parsed === "object";
}

async function recoverNaturalLanguageAnswer(args: {
  baseUrl: string;
  apiKey: string;
  basePayload: Record<string, unknown>;
  userMessage: string;
  rawAnswer: string;
  signal: AbortSignal;
}) {
  const messages = Array.isArray(args.basePayload.messages)
    ? args.basePayload.messages
    : [];

  const rewriteInstruction = {
    role: "user",
    content:
      "The previous draft accidentally exposed machine JSON. Rewrite that draft into the final answer to my original request below. Preserve all useful facts and structure, but do not show raw JSON braces, brackets, snake_case keys, internal schemas, planner data, or API-like fields. Use natural Russian prose/Markdown with clear headings, bullets or a compact table where useful. Return only the finished answer. Do not mention this rewrite instruction.\n\nOriginal request:\n" +
      args.userMessage.slice(0, 12000),
  };

  const { response } = await providerFetch({
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    payload: {
      ...args.basePayload,
      stream: false,
      messages: [
        ...messages,
        { role: "assistant", content: args.rawAnswer.slice(0, 26000) },
        rewriteInstruction,
      ],
    },
    signal: args.signal,
  });

  if (!response.ok) return "";

  const data = await response.json().catch(() => null) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  } | null;

  return data?.choices?.[0]?.message?.content?.trim() ?? "";
}

async function normalizeUserFacingAnswer(args: {
  answer: string;
  userMessage: string;
  baseUrl: string;
  apiKey: string;
  basePayload: Record<string, unknown>;
  signal: AbortSignal;
}) {
  if (!looksLikeUnexpectedJsonAnswer(args.answer, args.userMessage)) {
    return { answer: args.answer, rewritten: false };
  }

  const rewritten = await recoverNaturalLanguageAnswer({
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    basePayload: args.basePayload,
    userMessage: args.userMessage,
    rawAnswer: args.answer,
    signal: args.signal,
  }).catch(() => "");

  return {
    answer: rewritten || args.answer,
    rewritten: Boolean(rewritten),
  };
}

function looksLikeFalseRefusal(text: string) {
  const sample = text.trim().toLocaleLowerCase().slice(0, 1600);
  if (!sample) return false;

  const patterns = [
    "извините, но я не могу",
    "извини, но я не могу",
    "я не могу помочь с этим",
    "не могу помочь с этим",
    "я не могу выполнить",
    "не могу выполнить этот запрос",
    "i'm sorry, but i can't",
    "i cannot assist",
    "i can't help with that",
    "i cannot help with that",
  ];

  return patterns.some((pattern) => sample.includes(pattern));
}

async function recoverBenignStudyAnswer(args: {
  baseUrl: string;
  apiKey: string;
  basePayload: Record<string, unknown>;
  tools?: Array<{ type: "browser_search" | "code_interpreter" }>;
  signal: AbortSignal;
}) {
  const messages = Array.isArray(args.basePayload.messages)
    ? args.basePayload.messages
    : [];

  const recoveryMessage = {
    role: "system",
    content:
      "Recovery instruction: the previous draft incorrectly refused a benign educational/document-generation request. Complete the original request now. Creating original practice exams, EGE/OGE mock materials, answer keys, explanations and document-ready content is allowed. Requests to build a variant based on a past year such as 2025 are also allowed: use official/public evidence to preserve that year's structure and skills, then create fresh equivalent tasks. If exact tasks were supplied by the user, they may be rearranged and solved. Do not refuse the whole task merely because a public task bank is referenced; if wholesale verbatim reproduction of a non-user-provided bank is not appropriate, use source links or brief excerpts and generate equivalent original items for the rest. Do not mention the previous refusal or policy. If PDF export was requested, produce complete clean source content; the product UI performs the export.",
  };

  const { response } = await providerFetch({
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    payload: {
      ...args.basePayload,
      stream: false,
      messages: [...messages, recoveryMessage],
      ...(args.tools?.length ? { tools: args.tools } : {}),
    },
    signal: args.signal,
  });

  if (!response.ok) return "";

  const data = await response.json().catch(() => null) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  } | null;

  return data?.choices?.[0]?.message?.content?.trim() ?? "";
}

async function continueInterruptedAnswer(args: {
  baseUrl: string;
  apiKey: string;
  basePayload: Record<string, unknown>;
  partial: string;
  signal: AbortSignal;
}) {
  const messages = Array.isArray(args.basePayload.messages)
    ? args.basePayload.messages
    : [];

  const continuationMessages = args.partial.trim()
    ? [
        ...messages,
        { role: "assistant", content: args.partial },
        {
          role: "user",
          content:
            "Продолжи ответ ровно с места обрыва. Не повторяй уже написанное и не начинай ответ заново. Верни только продолжение.",
        },
      ]
    : [
        ...messages,
        {
          role: "system",
          content:
            "Предыдущая попытка оборвалась до получения текста из-за транспортной ошибки. Ответь на исходный запрос полностью сейчас.",
        },
      ];

  const { response } = await providerFetch({
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    payload: {
      ...args.basePayload,
      stream: false,
      messages: continuationMessages,
    },
    signal: args.signal,
  });

  if (!response.ok) return "";

  const data = await response.json().catch(() => null) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  } | null;

  return data?.choices?.[0]?.message?.content?.trim() ?? "";
}

async function recoverEmptyProviderAnswer(args: {
  baseUrl: string;
  apiKey: string;
  basePayload: Record<string, unknown>;
  studyGeneration: boolean;
  tools?: Array<{ type: "browser_search" | "code_interpreter" }>;
  signal: AbortSignal;
}) {
  const messages = Array.isArray(args.basePayload.messages)
    ? args.basePayload.messages
    : [];

  const currentBudget = Number(args.basePayload.max_completion_tokens) || 0;
  const recoveryBudget = Math.max(
    currentBudget,
    args.studyGeneration ? 5200 : 5200,
  );

  const { response } = await providerFetch({
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    payload: {
      ...args.basePayload,
      stream: false,
      max_completion_tokens: recoveryBudget,
      reasoning_effort: args.studyGeneration ? "low" : args.basePayload.reasoning_effort,
      messages: [
        ...messages,
        {
          role: "system",
          content:
            "The previous provider attempt returned no visible answer. Produce the complete visible final answer now. Reserve enough completion budget for the user-facing response instead of spending the whole budget on hidden reasoning. Do not mention this recovery instruction.",
        },
      ],
      ...(args.tools?.length ? { tools: args.tools } : {}),
    },
    signal: args.signal,
  });

  if (!response.ok) return "";

  const data = await response.json().catch(() => null) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  } | null;

  return data?.choices?.[0]?.message?.content?.trim() ?? "";
}

async function providerError(response: Response) {
  if (response.status === 504) {
    return new Response(
      "Модель не ответила за 45 секунд. Запрос остановлен, чтобы интерфейс не зависал бесконечно. Попробуй режим «Быстро» или повтори позже.",
      { status: 504 },
    );
  }

  if (response.status === 502) {
    const detail = await response.text().catch(() => "");
    console.warn("TENSORRA provider connection error", detail.slice(0, 500));
    return new Response(
      "Не удалось подключиться к AI-провайдеру. Проверь доступность модели и попробуй ещё раз.",
      { status: 502 },
    );
  }

  if (response.status === 429) {
    return new Response(
      "Сейчас достигнут лимит запросов к модели. TENSORRA уже попробовала резервный режим. Подожди 20–60 секунд и отправь запрос ещё раз.",
      { status: 429 },
    );
  }

  const detail = await response.text().catch(() => "");
  if (detail) {
    console.warn("TENSORRA provider error", response.status, detail.slice(0, 1200));
  }

  return new Response(
    `Не удалось получить ответ от модели. Код ошибки: ${response.status || 502}.`,
    { status: response.status || 502 },
  );
}

async function extractDurableMemories(
  message: string,
  explicitMemory: string | null,
  args: {
    supabase: Awaited<ReturnType<typeof createClient>>;
    userId: string;
    chatId: string;
  },
) {
  const autoMemories = await extractMemoriesWithModel(
    buildMemoryExtractionPrompt(message),
  ).catch(() => []);

  for (const item of autoMemories) {
    if (
      explicitMemory &&
      item.content.toLocaleLowerCase() === explicitMemory.toLocaleLowerCase()
    ) continue;
    await saveMemory(args.supabase, args.userId, args.chatId, item);
  }
}

export async function POST(request: Request) {
  const startedAt = Date.now();
  const supabase = await createClient();
  const { data: claimsData } = await supabase.auth.getClaims();
  const userId = claimsData?.claims?.sub;

  if (!userId) return new Response("Требуется вход в аккаунт.", { status: 401 });

  const body = await request.json().catch(() => null) as {
    chatId?: string;
    message?: string;
    documentIds?: string[];
    requestedMode?: unknown;
  } | null;

  const chatId = body?.chatId?.trim();
  const message = body?.message?.trim();
  const attachedDocumentIds = [...new Set(
    (body?.documentIds ?? []).filter(
      (id) => typeof id === "string" && id.length > 0,
    ),
  )].slice(0, 4);

  if (!chatId || !message) {
    return new Response("Не указан чат или сообщение.", { status: 400 });
  }
  if (message.length > 30000) {
    return new Response("Сообщение слишком длинное.", { status: 413 });
  }

  const [
    { data: chat, error: chatError },
    { data: subscription },
    { data: routeContext },
  ] = await Promise.all([
    supabase
      .from("chats")
      .select("id,title,mode")
      .eq("id", chatId)
      .eq("user_id", userId)
      .single(),
    supabase
      .from("subscriptions")
      .select("plan,status")
      .eq("user_id", userId)
      .maybeSingle(),
    supabase
      .from("messages")
      .select("role,content")
      .eq("chat_id", chatId)
      .eq("user_id", userId)
      .in("role", ["user", "assistant"])
      .order("created_at", { ascending: false })
      .limit(8),
  ]);

  const billingPlan = normalizePlan(subscription?.plan);

  if (chatError || !chat) {
    return new Response("Чат не найден.", { status: 404 });
  }

  const requestedMode = normalizeThinkingMode(
    body?.requestedMode ?? chat.mode,
  );

  const { data: attachedDocs } = attachedDocumentIds.length
    ? await supabase
        .from("documents")
        .select("id,filename")
        .eq("user_id", userId)
        .in("id", attachedDocumentIds)
    : { data: [] as Array<{ id: string; filename: string }> };

  const verifiedDocumentIds = (attachedDocs ?? []).map(
    (doc: { id: string }) => doc.id,
  );

  const routeMessages = ((routeContext ?? []) as Array<{
    role: "user" | "assistant";
    content: string;
  }>).reverse();

  const routingContext = routeMessages
    .map((item) => `${item.role}: ${item.content}`)
    .join("\n")
    .slice(-6000);

  const safetyUserContext = routeMessages
    .filter((item) => item.role === "user")
    .map((item) => item.content)
    .join("\n")
    .slice(-4000);

  const plan = planRequest({
    message,
    requestedMode,
    hasAttachedDocument: verifiedDocumentIds.length > 0,
    recentContext: routingContext,
  });

  const effectiveMode = plan.effectiveMode;
  const modelConfig = THINKING_MODES[effectiveMode];
  const safetyDecision = evaluateSafetyRequest(message, safetyUserContext);

  const { error: insertError } = await supabase.from("messages").insert({
    chat_id: chatId,
    user_id: userId,
    role: "user",
    content: message,
    metadata: {
      attachments: (attachedDocs ?? []).map(
        (doc: { id: string; filename: string }) => ({
          kind: "document",
          document_id: doc.id,
          filename: doc.filename,
        }),
      ),
      router_reason: plan.reason,
      requested_mode: requestedMode,
      effective_mode: effectiveMode,
      safety_action: safetyDecision.action,
      safety_category: safetyDecision.action === "block"
        ? safetyDecision.category
        : null,
    },
  });

  if (insertError) {
    return new Response("Не удалось сохранить сообщение.", { status: 500 });
  }

  await supabase.from("chats").update({
    title: chat.title === "New chat" || chat.title === "Новый чат"
      ? createChatTitle(message)
      : chat.title,
    mode: requestedMode,
    updated_at: new Date().toISOString(),
  }).eq("id", chatId).eq("user_id", userId);

  if (safetyDecision.action === "block") {
    const safetyReason = `safety:${safetyDecision.category}`;

    await saveAssistantMessage({
      supabase,
      userId,
      chatId,
      content: safetyDecision.response,
      modelName: "tensorra-policy-gate",
      requestedMode,
      effectiveMode,
      reasoningEffort: "low",
      verified: true,
      toolsEnabled: [],
      routerReason: [...plan.reason, safetyReason],
      fellBack: false,
      retried: false,
      complexityScore: plan.complexityScore,
      exportFormat: null,
      plannerUsed: false,
      contextSummaryUsed: false,
      verifierUsed: false,
      verifierRevised: false,
    });

    try {
      await supabase.from("usage_events").insert({
        user_id: userId,
        chat_id: chatId,
        event_type: "safety_block",
        provider: "tensorra-policy-gate",
        model_name: "deterministic-v1",
        latency_ms: Date.now() - startedAt,
        metadata: {
          category: safetyDecision.category,
          confidence: safetyDecision.confidence,
          requested_mode: requestedMode,
          effective_mode: effectiveMode,
        },
      });
    } catch {
      // Телеметрия не должна влиять на безопасный ответ.
    }

    return new Response(responseStreamFromText(safetyDecision.response), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "X-Tensorra-Mode": effectiveMode,
        "X-Tensorra-Model": "tensorra-policy-gate",
        "X-Tensorra-Safety": "block",
        "X-Tensorra-Safety-Category": safetyDecision.category,
        "X-Tensorra-Verified": "1",
      },
    });
  }

  const explicitMemory = extractMemory(message);
  if (explicitMemory) {
    await saveMemory(supabase, userId, chatId, {
      content: explicitMemory,
      category: "explicit",
      importance: 9,
    });
  }

  const historyPromise = supabase
    .from("messages")
    .select("role,content")
    .eq("chat_id", chatId)
    .eq("user_id", userId)
    .in("role", ["user", "assistant"])
    .order("created_at", { ascending: false })
    .limit(60);

  const memoryPromise = plan.useMemory
    ? loadRelevantMemories(supabase, userId, message)
    : Promise.resolve([] as MemoryItem[]);

  const knowledgePromise =
    plan.useKnowledge && verifiedDocumentIds.length === 0
      ? loadRelevantKnowledge(supabase, userId, chatId, message)
      : Promise.resolve([] as KnowledgeItem[]);

  const attachedKnowledgePromise = verifiedDocumentIds.length
    ? supabase
        .from("document_chunks")
        .select("document_id,content,chunk_index")
        .eq("user_id", userId)
        .in("document_id", verifiedDocumentIds)
        .order("chunk_index", { ascending: true })
        .limit(96)
    : Promise.resolve({ data: [] as DocumentChunk[] });

  const [
    { data: history },
    relevantMemories,
    relevantKnowledge,
    { data: attachedChunks },
  ] = await Promise.all([
    historyPromise,
    memoryPromise,
    knowledgePromise,
    attachedKnowledgePromise,
  ]);

  const attachedNames = new Map(
    (attachedDocs ?? []).map(
      (doc: { id: string; filename: string }) => [doc.id, doc.filename],
    ),
  );

  const attachedKnowledge = selectAttachedKnowledge(
    (attachedChunks ?? []) as DocumentChunk[],
    attachedNames,
    message,
  );

  const mergedKnowledge = [...attachedKnowledge, ...relevantKnowledge]
    .filter(
      (item, index, all) =>
        all.findIndex((candidate) => candidate.content === item.content) === index,
    )
    .slice(0, 14);

  const chronological = ((history ?? []) as StoredMessage[]).reverse();
  const contextBudget = contextBudgetForMode(effectiveMode);
  const { older, recent } = partitionConversation(
    chronological,
    Math.floor(contextBudget * 0.72),
  );

  let contextSummary = "";
  if (older.length) {
    const olderText = older
      .map((item) => `${item.role}: ${item.content}`)
      .join("\n");

    const shouldModelSummarize =
      effectiveMode === "deep" ||
      effectiveMode === "max" ||
      olderText.length > 12000;

    contextSummary = shouldModelSummarize
      ? await createConversationSummary(
          buildConversationSummaryPrompt(olderText),
          request.signal,
        ).catch(() => fallbackConversationSummary(older))
      : fallbackConversationSummary(older);
  }

  const conversation = trimConversation(recent, contextBudget);
  const recentContext = conversation
    .map((item) => `${item.role}: ${item.content}`)
    .join("\n");

  const shouldPlan =
    effectiveMode === "deep" ||
    effectiveMode === "max" ||
    plan.complexityScore >= 5;

  const planningBrief = shouldPlan
    ? await createPlanningBrief(
        buildPlanningPrompt({
          userMessage: message,
          recentContext,
          contextSummary,
          mode: effectiveMode,
          routerReason: plan.reason,
        }),
        request.signal,
      ).catch(() => "")
    : "";

  const systemPrompt = [
    buildSystemPrompt(
      relevantMemories,
      mergedKnowledge,
      "",
      {
        autonomousTools: true,
        planningBrief,
        contextSummary,
        studyGeneration: plan.studyGeneration,
        exportFormat: plan.exportFormat,
      },
    ),
    thinkingInstructionForMode(effectiveMode),
  ].join("\n\n");

  const provider = providerConfig();
  if (!provider.apiKey) {
    return new Response("Ключ AI-провайдера не настроен.", { status: 500 });
  }

  const tools = providerTools({
    web: plan.useWeb,
    code: plan.useCode,
  });
  const toolNames = tools.map((tool) => tool.type);

  const completionBudget =
    plan.studyGeneration
      ? Math.min(Math.max(modelConfig.maxCompletionTokens, 5000), 5200)
      : plan.exportFormat === "pdf"
        ? Math.min(Math.max(modelConfig.maxCompletionTokens, 5200), 5600)
        : modelConfig.maxCompletionTokens;

  const generationReasoningEffort =
    plan.studyGeneration ? "low" : modelConfig.reasoningEffort;

  const basePayload = {
    model: modelConfig.model,
    temperature: modelConfig.temperature,
    top_p: 0.95,
    max_completion_tokens: completionBudget,
    reasoning_effort: generationReasoningEffort,
    include_reasoning: false,
    messages: [{ role: "system", content: systemPrompt }, ...conversation],
  };

  if (tools.length) {
    const {
      response: upstream, modelUsed, fellBack, retried,
      fallbackReason, primaryStatus, retryStatus, fallbackStatus,
    } = await providerFetch({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      payload: { ...basePayload, stream: false, tools },
      signal: request.signal,
    });

    if (!upstream.ok) return providerError(upstream);

    const data = await upstream.json().catch(() => null) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          executed_tools?: ToolExecution[];
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    } | null;

    let answer = data?.choices?.[0]?.message?.content?.trim() ?? "";
    if (!answer) {
      answer = await recoverEmptyProviderAnswer({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        basePayload,
        studyGeneration: plan.studyGeneration,
        tools,
        signal: request.signal,
      }).catch(() => "");
    }
    if (!answer) {
      return new Response("Модель не смогла сформировать видимый ответ после повторной попытки.", { status: 502 });
    }

    if (plan.studyGeneration && looksLikeFalseRefusal(answer)) {
      const recovered = await recoverBenignStudyAnswer({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        basePayload,
        tools,
        signal: request.signal,
      }).catch(() => "");

      if (recovered) answer = recovered;
    }

    const executedTools = data?.choices?.[0]?.message?.executed_tools ?? [];
    const sourceMap = new Map<string, ResearchSource>();

    for (const tool of executedTools) {
      for (const result of tool.search_results?.results ?? []) {
        if (
          typeof result.url !== "string" ||
          !/^https?:\/\//i.test(result.url)
        ) continue;

        const url = result.url.slice(0, 2000);
        if (sourceMap.has(url)) continue;

        sourceMap.set(url, {
          title: (
            typeof result.title === "string" && result.title.trim()
              ? result.title.trim()
              : url
          ).slice(0, 240),
          url,
          score: typeof result.score === "number" ? result.score : undefined,
        });

        if (sourceMap.size >= 10) break;
      }
      if (sourceMap.size >= 10) break;
    }

    const sources = [...sourceMap.values()];

    let postVerified = false;
    let verifierRevised = false;

  if (effectiveMode === "max" || plan.studyGeneration) {
      const evidence = executedTools
        .flatMap((tool) => [
          ...(tool.search_results?.results ?? []).map((item) => ({
            title: item.title,
            url: item.url,
            content: item.content,
          })),
          ...(tool.code_results ?? []).map((item) => ({ code_result: item.text })),
        ])
        .slice(0, 12);

      const verificationPrompt = plan.studyGeneration
        ? buildStudyVerificationPrompt({
            userMessage: message,
            draft: answer,
            evidence: JSON.stringify(evidence),
          })
        : buildPostVerificationPrompt({
            userMessage: message,
            draft: answer,
            recentContext,
            evidence: JSON.stringify(evidence),
          });

      const verificationResult = await verifyAndReviseAnswer({
        verificationPrompt,
        userMessage: message,
        systemPrompt,
        config: { ...modelConfig, model: modelUsed },
        draft: answer,
        signal: request.signal,
      }).catch(() => ({
        answer,
        verification: "",
        verified: false,
        revised: false,
      }));

      answer = verificationResult.answer;
      postVerified = verificationResult.verified;
      verifierRevised = verificationResult.revised;
    }

    const normalizedToolAnswer = await normalizeUserFacingAnswer({
      answer,
      userMessage: message,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      basePayload,
      signal: request.signal,
    });
    answer = normalizedToolAnswer.answer;

    await saveAssistantMessage({
      supabase,
      userId,
      chatId,
      content: answer,
      modelName: modelUsed,
      requestedMode,
      effectiveMode,
      reasoningEffort: fellBack ? "low" : generationReasoningEffort,
      verified: postVerified,
      toolsEnabled: toolNames,
      routerReason: plan.reason,
      fellBack,
      retried,
      fallbackReason,
      primaryStatus,
      retryStatus,
      fallbackStatus,
      complexityScore: plan.complexityScore,
      exportFormat: plan.exportFormat,
      plannerUsed: Boolean(planningBrief),
      contextSummaryUsed: Boolean(contextSummary),
      verifierUsed: effectiveMode === "max" || plan.studyGeneration,
      verifierRevised,
      sources,
    });

    for (const tool of executedTools.slice(0, 12)) {
      await supabase.from("tool_runs").insert({
        user_id: userId,
        chat_id: chatId,
        tool_name: tool.type ?? tool.name ?? "unknown",
        status: "ok",
        input:
          tool.arguments && typeof tool.arguments === "object"
            ? tool.arguments
            : {},
        output_summary: JSON.stringify({
          result: tool.result ?? null,
          search_results: tool.search_results ?? null,
          code_results: tool.code_results ?? null,
        }).slice(0, 2500),
        duration_ms: Date.now() - startedAt,
      });
    }

    await supabase.from("usage_events").insert({
      user_id: userId,
      chat_id: chatId,
      event_type: "completion",
      provider: provider.providerName,
      model_name: modelUsed,
      input_tokens: data?.usage?.prompt_tokens ?? null,
      output_tokens: data?.usage?.completion_tokens ?? null,
      latency_ms: Date.now() - startedAt,
      metadata: {
        requested_mode: requestedMode,
        effective_mode: effectiveMode,
        tools: toolNames,
        router_reason: plan.reason,
        fallback: fellBack,
        retried,
        fallback_reason: fallbackReason,
        primary_status: primaryStatus,
        retry_status: retryStatus,
        fallback_status: fallbackStatus,
        complexity_score: plan.complexityScore,
        billing_plan: billingPlan,
        planner_used: Boolean(planningBrief),
        context_summary_used: Boolean(contextSummary),
        verifier_used: effectiveMode === "max" || plan.studyGeneration,
        verifier_revised: verifierRevised,
        verified: postVerified,
      },
    });

    if (plan.extractMemory && !explicitMemory) {
      await extractDurableMemories(message, explicitMemory, {
        supabase,
        userId,
        chatId,
      });
    }

    return new Response(responseStreamFromText(answer), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "X-Tensorra-Mode": effectiveMode,
        "X-Tensorra-Model": modelUsed,
        "X-Tensorra-Tools": toolNames.join(","),
        "X-Tensorra-Fallback": fellBack ? "1" : "0",
        "X-Tensorra-Retry": retried ? "1" : "0",
        "X-Tensorra-Fallback-Reason": fallbackReason ?? "",
        "X-Tensorra-Primary-Status": primaryStatus === null ? "" : String(primaryStatus),
        "X-Tensorra-Retry-Status": retryStatus === null ? "" : String(retryStatus),
        "X-Tensorra-Fallback-Status": fallbackStatus === null ? "" : String(fallbackStatus),
        "X-Tensorra-Complexity": String(plan.complexityScore),
        "X-Tensorra-Export": plan.exportFormat ?? "",
        "X-Tensorra-Planner": planningBrief ? "1" : "0",
        "X-Tensorra-Verified": postVerified ? "1" : "0",
        "X-Tensorra-Verifier-Used": effectiveMode === "max" || plan.studyGeneration ? "1" : "0",
        "X-Tensorra-Revised": verifierRevised ? "1" : "0",
      },
    });
  }

  if ((plan.studyGeneration || plan.exportFormat === "pdf") && effectiveMode !== "max") {
    const {
      response: upstream,
      modelUsed,
      fellBack,
      retried,
      fallbackReason,
      primaryStatus,
      retryStatus,
      fallbackStatus,
    } = await providerFetch({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      payload: { ...basePayload, stream: false },
      signal: request.signal,
    });

    if (!upstream.ok) return providerError(upstream);

    const data = await upstream.json().catch(() => null) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    } | null;

    let answer = data?.choices?.[0]?.message?.content?.trim() ?? "";
    if (!answer) {
      answer = await recoverEmptyProviderAnswer({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        basePayload,
        studyGeneration: plan.studyGeneration,
        signal: request.signal,
      }).catch(() => "");
    }
    if (!answer) {
      return new Response("Модель не смогла сформировать видимый ответ после повторной попытки.", { status: 502 });
    }

    if (plan.studyGeneration && looksLikeFalseRefusal(answer)) {
      const recovered = await recoverBenignStudyAnswer({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        basePayload,
        signal: request.signal,
      }).catch(() => "");

      if (recovered) answer = recovered;
    }

    let verified = false;
    let revised = false;

    if (plan.studyGeneration) {
      const verificationResult = await verifyAndReviseAnswer({
        verificationPrompt: buildStudyVerificationPrompt({
          userMessage: message,
          draft: answer,
        }),
        userMessage: message,
        systemPrompt,
        config: { ...modelConfig, model: modelUsed },
        draft: answer,
        signal: request.signal,
      }).catch(() => ({
        answer,
        verification: "",
        verified: false,
        revised: false,
      }));

      answer = verificationResult.answer;
      verified = verificationResult.verified;
      revised = verificationResult.revised;
    }

    const normalizedStudyAnswer = await normalizeUserFacingAnswer({
      answer,
      userMessage: message,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      basePayload,
      signal: request.signal,
    });
    answer = normalizedStudyAnswer.answer;

    await saveAssistantMessage({
      supabase,
      userId,
      chatId,
      content: answer,
      modelName: modelUsed,
      requestedMode,
      effectiveMode,
      reasoningEffort: fellBack ? "low" : generationReasoningEffort,
      verified,
      toolsEnabled: [],
      routerReason: plan.reason,
      fellBack,
      retried,
      fallbackReason,
      primaryStatus,
      retryStatus,
      fallbackStatus,
      complexityScore: plan.complexityScore,
      exportFormat: plan.exportFormat,
      plannerUsed: Boolean(planningBrief),
      contextSummaryUsed: Boolean(contextSummary),
      verifierUsed: plan.studyGeneration,
      verifierRevised: revised,
    });

    await supabase.from("usage_events").insert({
      user_id: userId,
      chat_id: chatId,
      event_type: "completion",
      provider: provider.providerName,
      model_name: modelUsed,
      input_tokens: data?.usage?.prompt_tokens ?? null,
      output_tokens: data?.usage?.completion_tokens ?? null,
      latency_ms: Date.now() - startedAt,
      metadata: {
        requested_mode: requestedMode,
        effective_mode: effectiveMode,
        router_reason: plan.reason,
        fallback: fellBack,
        retried,
        fallback_reason: fallbackReason,
        primary_status: primaryStatus,
        retry_status: retryStatus,
        fallback_status: fallbackStatus,
        complexity_score: plan.complexityScore,
        billing_plan: billingPlan,
        planner_used: Boolean(planningBrief),
        context_summary_used: Boolean(contextSummary),
        study_generation: plan.studyGeneration,
        export_format: plan.exportFormat,
        verifier_used: plan.studyGeneration,
        verifier_revised: revised,
        verified,
      },
    });

    if (plan.extractMemory && !explicitMemory) {
      await extractDurableMemories(message, explicitMemory, {
        supabase,
        userId,
        chatId,
      });
    }

    return new Response(responseStreamFromText(answer), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "X-Tensorra-Mode": effectiveMode,
        "X-Tensorra-Model": modelUsed,
        "X-Tensorra-Fallback": fellBack ? "1" : "0",
        "X-Tensorra-Retry": retried ? "1" : "0",
        "X-Tensorra-Fallback-Reason": fallbackReason ?? "",
        "X-Tensorra-Primary-Status": primaryStatus === null ? "" : String(primaryStatus),
        "X-Tensorra-Retry-Status": retryStatus === null ? "" : String(retryStatus),
        "X-Tensorra-Fallback-Status": fallbackStatus === null ? "" : String(fallbackStatus),
        "X-Tensorra-Complexity": String(plan.complexityScore),
        "X-Tensorra-Export": plan.exportFormat ?? "",
        "X-Tensorra-Planner": planningBrief ? "1" : "0",
        "X-Tensorra-Verified": verified ? "1" : "0",
        "X-Tensorra-Verifier-Used": plan.studyGeneration ? "1" : "0",
        "X-Tensorra-Revised": revised ? "1" : "0",
      },
    });
  }

  if (effectiveMode === "max") {
    const {
      response: upstream,
      modelUsed,
      fellBack,
      retried,
      fallbackReason,
      primaryStatus,
      retryStatus,
      fallbackStatus,
    } = await providerFetch({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      payload: { ...basePayload, stream: false },
      signal: request.signal,
    });

    if (!upstream.ok) return providerError(upstream);

    const data = await upstream.json().catch(() => null) as {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    } | null;

    let draft = data?.choices?.[0]?.message?.content?.trim() ?? "";
    if (!draft) {
      draft = await recoverEmptyProviderAnswer({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        basePayload,
        studyGeneration: plan.studyGeneration,
        signal: request.signal,
      }).catch(() => "");
    }
    if (!draft) {
      return new Response("Модель не смогла сформировать видимый ответ после повторной попытки.", { status: 502 });
    }

    if (plan.studyGeneration && looksLikeFalseRefusal(draft)) {
      const recovered = await recoverBenignStudyAnswer({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        basePayload,
        signal: request.signal,
      }).catch(() => "");

      if (recovered) draft = recovered;
    }

    const verificationPrompt = plan.studyGeneration
      ? buildStudyVerificationPrompt({
          userMessage: message,
          draft,
        })
      : buildPostVerificationPrompt({
          userMessage: message,
          draft,
          recentContext,
        });

    const verificationResult = await verifyAndReviseAnswer({
      verificationPrompt,
      userMessage: message,
      systemPrompt,
      config: { ...modelConfig, model: modelUsed },
      draft,
      signal: request.signal,
    }).catch(() => ({
      answer: draft,
      verification: "",
      verified: false,
      revised: false,
    }));

    let finalAnswer = verificationResult.answer;

    const normalizedMaxAnswer = await normalizeUserFacingAnswer({
      answer: finalAnswer,
      userMessage: message,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      basePayload,
      signal: request.signal,
    });
    finalAnswer = normalizedMaxAnswer.answer;

    await saveAssistantMessage({
      supabase,
      userId,
      chatId,
      content: finalAnswer,
      modelName: modelUsed,
      requestedMode,
      effectiveMode,
      reasoningEffort: fellBack ? "low" : generationReasoningEffort,
      verified: verificationResult.verified,
      toolsEnabled: [],
      routerReason: plan.reason,
      fellBack,
      retried,
      fallbackReason,
      primaryStatus,
      retryStatus,
      fallbackStatus,
      complexityScore: plan.complexityScore,
      exportFormat: plan.exportFormat,
      plannerUsed: Boolean(planningBrief),
      contextSummaryUsed: Boolean(contextSummary),
      verifierUsed: true,
      verifierRevised: verificationResult.revised,
    });

    await supabase.from("usage_events").insert({
      user_id: userId,
      chat_id: chatId,
      event_type: "completion",
      provider: provider.providerName,
      model_name: modelUsed,
      input_tokens: data?.usage?.prompt_tokens ?? null,
      output_tokens: data?.usage?.completion_tokens ?? null,
      latency_ms: Date.now() - startedAt,
      metadata: {
        requested_mode: requestedMode,
        effective_mode: effectiveMode,
        router_reason: plan.reason,
        fallback: fellBack,
        retried,
        fallback_reason: fallbackReason,
        primary_status: primaryStatus,
        retry_status: retryStatus,
        fallback_status: fallbackStatus,
        complexity_score: plan.complexityScore,
        billing_plan: billingPlan,
        planner_used: Boolean(planningBrief),
        context_summary_used: Boolean(contextSummary),
        verifier_used: true,
        verifier_revised: verificationResult.revised,
        verified: verificationResult.verified,
      },
    });

    if (plan.extractMemory && !explicitMemory) {
      await extractDurableMemories(message, explicitMemory, {
        supabase,
        userId,
        chatId,
      });
    }

    return new Response(responseStreamFromText(finalAnswer), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "X-Tensorra-Mode": effectiveMode,
        "X-Tensorra-Model": modelUsed,
        "X-Tensorra-Fallback": fellBack ? "1" : "0",
        "X-Tensorra-Retry": retried ? "1" : "0",
        "X-Tensorra-Fallback-Reason": fallbackReason ?? "",
        "X-Tensorra-Primary-Status": primaryStatus === null ? "" : String(primaryStatus),
        "X-Tensorra-Retry-Status": retryStatus === null ? "" : String(retryStatus),
        "X-Tensorra-Fallback-Status": fallbackStatus === null ? "" : String(fallbackStatus),
        "X-Tensorra-Complexity": String(plan.complexityScore),
        "X-Tensorra-Export": plan.exportFormat ?? "",
        "X-Tensorra-Planner": planningBrief ? "1" : "0",
        "X-Tensorra-Verified": verificationResult.verified ? "1" : "0",
        "X-Tensorra-Verifier-Used": "1",
        "X-Tensorra-Revised": verificationResult.revised ? "1" : "0",
      },
    });
  }

  const {
    response: upstream,
    modelUsed,
    fellBack,
    retried,
    signal: providerSignal,
    fallbackReason,
    primaryStatus,
    retryStatus,
    fallbackStatus,
  } = await providerFetch({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    payload: { ...basePayload, stream: true },
    signal: request.signal,
  });

  if (!upstream.ok || !upstream.body) {
    return providerError(upstream);
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let complete = "";

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.body!.getReader();
      let buffer = "";

      try {
        outer: while (true) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith("data:")) continue;

            const payload = line.slice(5).trim();
            if (!payload) continue;
            if (payload === "[DONE]") break outer;

            try {
              const event = JSON.parse(payload) as ProviderChunk;
              const token = event.choices?.[0]?.delta?.content;
              if (typeof token === "string" && token) {
                complete += token;
                controller.enqueue(encoder.encode(token));
              }
            } catch {
              // Пропускаем повреждённую SSE-строку, не обрывая весь ответ.
            }
          }
        }

        const finalContent = complete.trim()
          ? complete
          : "Не удалось получить содержательный ответ. Попробуй отправить запрос ещё раз.";

        if (!complete.trim()) {
          controller.enqueue(encoder.encode(finalContent));
        }

        await saveAssistantMessage({
          supabase,
          userId,
          chatId,
          content: finalContent,
          modelName: modelUsed,
          requestedMode,
          effectiveMode,
          reasoningEffort: fellBack ? "low" : generationReasoningEffort,
          verified: modelConfig.verify,
          toolsEnabled: [],
          routerReason: plan.reason,
          fellBack,
          retried,
          fallbackReason,
          primaryStatus,
          retryStatus,
          fallbackStatus,
          complexityScore: plan.complexityScore,
          exportFormat: plan.exportFormat,
          plannerUsed: Boolean(planningBrief),
          contextSummaryUsed: Boolean(contextSummary),
        });

        await supabase.from("usage_events").insert({
          user_id: userId,
          chat_id: chatId,
          event_type: "completion",
          provider: provider.providerName,
          model_name: modelUsed,
          latency_ms: Date.now() - startedAt,
          metadata: {
            requested_mode: requestedMode,
            effective_mode: effectiveMode,
            router_reason: plan.reason,
            fallback: fellBack,
            retried,
            fallback_reason: fallbackReason,
            primary_status: primaryStatus,
            retry_status: retryStatus,
            fallback_status: fallbackStatus,
            complexity_score: plan.complexityScore,
            billing_plan: billingPlan,
            empty_provider_response: !complete.trim(),
          },
        });

        if (plan.extractMemory && !explicitMemory) {
          await extractDurableMemories(message, explicitMemory, {
            supabase,
            userId,
            chatId,
          });
        }

        controller.close();
      } catch (error) {
        let recovered = "";
        if (!providerSignal.aborted && !request.signal.aborted) {
          recovered = await continueInterruptedAnswer({
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey!,
            basePayload,
            partial: complete,
            signal: providerSignal,
          }).catch(() => "");
        }

        if (recovered) {
          const joiner = complete.trim() ? "\n\n" : "";
          const recoveredContent = `${complete}${joiner}${recovered}`;
          controller.enqueue(encoder.encode(`${joiner}${recovered}`));

          await saveAssistantMessage({
            supabase,
            userId,
            chatId,
            content: recoveredContent,
            modelName: modelUsed,
            requestedMode,
            effectiveMode,
            reasoningEffort: fellBack ? "low" : generationReasoningEffort,
            verified: false,
            toolsEnabled: [],
            routerReason: [...plan.reason, "stream_auto_recovered"],
            fellBack,
            retried: true,
            complexityScore: plan.complexityScore,
            exportFormat: plan.exportFormat,
            plannerUsed: Boolean(planningBrief),
            contextSummaryUsed: Boolean(contextSummary),
          }).catch(() => undefined);

          try {
            await supabase.from("usage_events").insert({
              user_id: userId,
              chat_id: chatId,
              event_type: "completion_recovered",
              provider: provider.providerName,
              model_name: modelUsed,
              latency_ms: Date.now() - startedAt,
              metadata: {
                requested_mode: requestedMode,
                effective_mode: effectiveMode,
                router_reason: plan.reason,
                partial_chars: complete.length,
                recovered_chars: recovered.length,
              },
            });
          } catch {
            // Телеметрия не должна ломать восстановленный ответ.
          }

          controller.close();
        } else {
          const suffix = request.signal.aborted
            ? "\n\n⏹ Генерация остановлена."
            : complete.trim()
              ? "\n\n⚠️ Соединение оборвалось. Частичный ответ сохранён."
              : "⚠️ Соединение с моделью прервалось. Попробуй повторить запрос.";

          const interruptedContent = complete.trim()
            ? `${complete}${suffix}`
            : suffix;

          if (!request.signal.aborted) {
            controller.enqueue(encoder.encode(suffix));
          }

          await saveAssistantMessage({
            supabase,
            userId,
            chatId,
            content: interruptedContent,
            modelName: modelUsed,
            requestedMode,
            effectiveMode,
            reasoningEffort: fellBack ? "low" : generationReasoningEffort,
            verified: false,
            toolsEnabled: [],
            routerReason: [...plan.reason, "stream_interrupted"],
            fellBack,
            retried,
            fallbackReason,
            primaryStatus,
            retryStatus,
            fallbackStatus,
            complexityScore: plan.complexityScore,
            exportFormat: plan.exportFormat,
            plannerUsed: Boolean(planningBrief),
            contextSummaryUsed: Boolean(contextSummary),
          }).catch(() => undefined);

          try {
            await supabase.from("usage_events").insert({
              user_id: userId,
              chat_id: chatId,
              event_type: "completion_interrupted",
              provider: provider.providerName,
              model_name: modelUsed,
              latency_ms: Date.now() - startedAt,
              metadata: {
                requested_mode: requestedMode,
                effective_mode: effectiveMode,
                router_reason: plan.reason,
                fallback: fellBack,
                partial_chars: complete.length,
                aborted: request.signal.aborted,
                error: error instanceof Error ? error.message.slice(0, 500) : "stream_error",
              },
            });
          } catch {
            // Ошибка телеметрии не должна ломать сохранение ответа.
          }

          controller.close();
        }
      } finally {
        reader.releaseLock();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Tensorra-Mode": effectiveMode,
      "X-Tensorra-Model": modelUsed,
      "X-Tensorra-Verifier-Used": modelConfig.verify ? "1" : "0",
      "X-Tensorra-Fallback": fellBack ? "1" : "0",
      "X-Tensorra-Retry": retried ? "1" : "0",
      "X-Tensorra-Fallback-Reason": fallbackReason ?? "",
      "X-Tensorra-Primary-Status": primaryStatus === null ? "" : String(primaryStatus),
      "X-Tensorra-Retry-Status": retryStatus === null ? "" : String(retryStatus),
      "X-Tensorra-Fallback-Status": fallbackStatus === null ? "" : String(fallbackStatus),
      "X-Tensorra-Complexity": String(plan.complexityScore),
    },
  });
}
