import { extractLastText, type MockRouteContext } from "../modes.ts";

const MODEL_CATALOG = [
  "gpt-5",
  "gpt-5-mini",
  "gpt-4o",
  "o3",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "gemini-3-pro",
  "gemini-2.5-flash",
  "deepseek-r1",
  "qwen3-235b",
  "text-embedding-3-small",
] as const;

function buildMockEmbeddingVector(
  mode: MockRouteContext["mode"],
  text: string,
  idx: number,
): number[] {
  if (mode === "corrupt_embedding_dim" && idx === 1) {
    return [0.5, 0.5, 0.5, 0.5]; // mismatched dimension
  }
  if (text.toLowerCase().includes("typescript")) {
    return idx === 0
      ? [0.9, 0.35, 0.2, 0.1, 0.02, 0.01, 0.0, 0.0]
      : [0.88, 0.38, 0.22, 0.12, 0.03, 0.01, 0.0, 0.0];
  }
  return [0.05, 0.04, 0.08, 0.94, 0.28, 0.12, 0.05, 0.02];
}

export async function handleAuxiliaryRoute(
  ctx: MockRouteContext,
  req: Request,
  url: URL,
  path: string,
): Promise<Response | null> {
  // Models catalog endpoints (OpenAI, Anthropic, Gemini)
  if (
    (path.endsWith("/models") || path.endsWith("/v1beta/models")) &&
    req.method === "GET"
  ) {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    if (path.includes("v1beta")) {
      return Response.json({
        models: MODEL_CATALOG.map((id) => ({ name: `models/${id}`, id })),
      });
    }
    return Response.json({
      object: "list",
      data: MODEL_CATALOG.map((id) => ({ id, object: "model" })),
    });
  }

  // Gemini batchEmbedContents endpoint
  if (path.includes(":batchEmbedContents") && req.method === "POST") {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    const embBody = (await req.json().catch(() => ({}))) as {
      requests?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const reqs = Array.isArray(embBody.requests) ? embBody.requests : [];
    const embeddings = reqs.map((item, idx) => {
      const text = String(
        item.content?.parts?.map((p) => p.text ?? "").join(" ") ?? "",
      );
      return { values: buildMockEmbeddingVector(ctx.mode, text, idx) };
    });
    return Response.json({ embeddings });
  }

  // Native count_tokens endpoints (Anthropic, OpenAI Responses, Gemini)
  if (
    (path.endsWith("/messages/count_tokens") ||
      path.endsWith("/responses/input_tokens") ||
      path.includes(":countTokens")) &&
    req.method === "POST"
  ) {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    const ctBody = (await req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const ctModel =
      typeof ctBody.model === "string"
        ? ctBody.model
        : (/\/models\/([^:]+):/.exec(path)?.[1] ?? "claude-opus-4-6");
    const textParts = Array.isArray(ctBody.messages)
      ? extractLastText(ctBody.messages as Array<Record<string, unknown>>)
      : Array.isArray(ctBody.contents)
        ? JSON.stringify(ctBody.contents)
        : typeof ctBody.input === "string"
          ? ctBody.input
          : JSON.stringify(ctBody.input ?? "");
    const exactCount = Math.max(1, ctx.mockCountTokens(textParts, ctModel) + 8);
    if (path.includes(":countTokens")) {
      return Response.json({ totalTokens: exactCount });
    }
    return Response.json({ input_tokens: exactCount });
  }

  // Moderations
  if (path.endsWith("/moderations") && req.method === "POST") {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    return Response.json({
      id: `modr_${Date.now()}`,
      model: "omni-moderation-latest",
      results: [
        {
          flagged: false,
          categories: { hate: false, violence: false, self_harm: false },
        },
      ],
    });
  }

  // Rerank
  if (path.endsWith("/rerank") && req.method === "POST") {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    const body = (await req.json().catch(() => ({}))) as {
      documents?: string[];
    };
    const docs = Array.isArray(body.documents) ? body.documents : [];
    const results = docs
      .map((doc, index) => ({
        index,
        relevance_score: doc.toLowerCase().includes("typescript") ? 0.96 : 0.08,
      }))
      .sort((a, b) => b.relevance_score - a.relevance_score);
    return Response.json({ id: `rerank_${Date.now()}`, results });
  }

  // Files CRUD lifecycle
  if (path.endsWith("/files") && req.method === "POST") {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    const id = `file_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    ctx.uploadedFiles.set(id, { id, filename: "llmcheck-probe.jsonl" });
    return Response.json({
      id,
      object: "file",
      purpose: "batch",
      filename: "llmcheck-probe.jsonl",
    });
  }
  const fileMatch = /\/files\/([^/]+)$/.exec(path);
  if (fileMatch) {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    const id = decodeURIComponent(fileMatch[1]!);
    const stored = ctx.uploadedFiles.get(id);
    if (!stored) {
      return Response.json(
        { error: { message: "File not found" } },
        { status: 404 },
      );
    }
    if (req.method === "GET") {
      return Response.json({ ...stored, object: "file", purpose: "batch" });
    }
    if (req.method === "DELETE") {
      ctx.uploadedFiles.delete(id);
      return Response.json({ id, object: "file", deleted: true });
    }
  }

  // Batches list
  if (path.endsWith("/batches") && req.method === "GET") {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    return Response.json({ object: "list", data: [], has_more: false });
  }

  // Embeddings endpoint
  if (path.endsWith("/embeddings") && req.method === "POST") {
    const authErr = ctx.checkNegativeAuthOrModel(req, url);
    if (authErr) return authErr;
    const embBody = (await req.json().catch(() => ({}))) as {
      model?: string;
      input?: string | string[];
    };
    const inputs = Array.isArray(embBody.input)
      ? embBody.input
      : [String(embBody.input ?? "")];
    const vectors = inputs.map((txt, idx) =>
      buildMockEmbeddingVector(ctx.mode, String(txt), idx),
    );
    return Response.json({
      object: "list",
      model: embBody.model ?? "text-embedding-3-small",
      data: vectors.map((embedding, index) => ({
        object: "embedding",
        index,
        embedding,
      })),
      usage: {
        prompt_tokens: inputs.length * 6,
        total_tokens: inputs.length * 6,
      },
    });
  }

  return null;
}
