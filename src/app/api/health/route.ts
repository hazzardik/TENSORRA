export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const required = {
    supabaseUrl: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL),
    supabaseKey: Boolean(process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY),
    aiKey: Boolean(
      process.env.TENSORRA_MODEL_API_KEY ??
      process.env.GROQ_API_KEY ??
      process.env.AI_API_KEY
    ),
  };

  let supabaseAuth = false;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  if (supabaseUrl && supabaseKey) {
    try {
      const authHealth = await fetch(
        `${supabaseUrl.replace(/\\/$/, "")}/auth/v1/health`,
        {
          headers: { apikey: supabaseKey },
          cache: "no-store",
          signal: AbortSignal.timeout(6000),
        },
      );
      supabaseAuth = authHealth.ok;
    } catch {
      supabaseAuth = false;
    }
  }

  const checks = { ...required, supabaseAuth };
  const configured = Object.values(required).every(Boolean);
  const ready = configured && supabaseAuth;

  return Response.json(
    {
      service: "TENSORRA",
      version: "0.22.1",
      status: !configured
        ? "configuration_required"
        : !supabaseAuth
          ? "supabase_unavailable"
          : "ready",
      checks,
      features: {
        responsiveUI: true,
        adaptiveComposer: true,
        smartRouter: true,
        scoredAutoRouter: true,
        providerRetryFallback: true,
        promptInjectionHardening: true,
        corePlanner: true,
        postAnswerVerifier: true,
        longContextSummary: true,
        prioritizedMemory: true,
        dedicatedModelEndpoint: true,
        coreEvalSet: true,
        modelLabTraining: true,
        subscriptionFoundation: true,
        planEntitlements: true,
        coreStatusWorkspace: true,
        studyGenerationRecovery: true,
        studyQualityVerifier: true,
        officialExamFormatGuard: true,
        mathRenderer: true,
        preModelSafetyGate: true,
        preferenceTrainingDpo: true,
        stagedModelRegistry: true,
        positionBalancedModelEval: true,
        strictPromotionGate: true,
        contextualIntentCarryover: true,
        contextualSafetyCarryover: true,
        pastYearStudyRecovery: true,
        userFacingJsonGuard: true,
        structuredAnswerFallback: true,
        responseQualityLint: true,
        mobileFirstAnswerContract: true,
        technologicalVisualSystem: true,
        privateModelEvalRegistry: true,
        pdfArtifactExport: true,
        generationCancellation: true,
        chatManagement: true,
        autonomousWeb: true,
        autonomousCode: true,
        vision: true,
        chatAttachments: true,
        privateRag: true,
        memory: true,
      },
      timestamp: new Date().toISOString(),
    },
    {
      status: ready ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
