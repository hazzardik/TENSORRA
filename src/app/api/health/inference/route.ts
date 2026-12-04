import { createClient } from "@/lib/supabase/server";
import { providerConfig } from "@/lib/tensorra/provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

type ModelProbe = {
  role: "fast" | "deep";
  model: string;
  status: "ok" | "rate_limited" | "timeout" | "unavailable" | "empty_response" | "network_error";
  httpStatus: number | null;
  latencyMs: number;
  retryAfter: string | null;
  remainingRequests: string | null;
  remainingTokens: string | null;
};

async function probeModel(
  baseUrl: string,
  apiKey: string,
  target: { role: "fast" | "deep"; model: string },
): Promise<ModelProbe> {
  const startedAt = Date.now();

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: target.model,
        stream: false,
        temperature: 0,
        max_completion_tokens: 96,
        reasoning_effort: "low",
        include_reasoning: false,
        messages: [
          {
            role: "system",
            content: "Reply with exactly TENSORRA_OK and no other text.",
          },
          { role: "user", content: "Connection test." },
        ],
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });

    const latencyMs = Date.now() - startedAt;
    const data = response.ok
      ? await response.json().catch(() => null) as {
          choices?: Array<{ message?: { content?: string | null } }>;
        } | null
      : null;
    const answer = data?.choices?.[0]?.message?.content?.trim() ?? "";

    const status: ModelProbe["status"] = !response.ok
      ? response.status === 429
        ? "rate_limited"
        : response.status === 408 || response.status === 504
          ? "timeout"
          : "unavailable"
      : answer
        ? "ok"
        : "empty_response";

    return {
      role: target.role,
      model: target.model,
      status,
      httpStatus: response.status,
      latencyMs,
      retryAfter: response.headers.get("retry-after"),
      remainingRequests: response.headers.get("x-ratelimit-remaining-requests"),
      remainingTokens: response.headers.get("x-ratelimit-remaining-tokens"),
    };
  } catch (error) {
    return {
      role: target.role,
      model: target.model,
      status: error instanceof DOMException && error.name === "TimeoutError"
        ? "timeout"
        : "network_error",
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      retryAfter: null,
      remainingRequests: null,
      remainingTokens: null,
    };
  }
}

export async function POST() {
  const supabase = await createClient();
  const { data: claimsData } = await supabase.auth.getClaims();

  if (!claimsData?.claims?.sub) {
    return new Response("Требуется вход в аккаунт.", { status: 401 });
  }

  const provider = providerConfig();
  if (!provider.apiKey) {
    return Response.json(
      { status: "unconfigured", error: "AI-провайдер не настроен." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const targets = [
    {
      role: "fast" as const,
      model: process.env.TENSORRA_FAST_MODEL ?? "openai/gpt-oss-20b",
    },
    {
      role: "deep" as const,
      model: process.env.TENSORRA_DEEP_MODEL ?? "openai/gpt-oss-120b",
    },
  ];

  // Sequential probes avoid creating a short burst against shared provider limits.
  const results: ModelProbe[] = [];
  for (const target of targets) {
    results.push(await probeModel(provider.baseUrl, provider.apiKey, target));
  }

  return Response.json(
    {
      status: results.every((item) => item.status === "ok") ? "ok" : "degraded",
      provider: provider.providerName,
      testedAt: new Date().toISOString(),
      models: results,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
