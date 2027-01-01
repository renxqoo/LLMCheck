import { createHash, timingSafeEqual } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { LLMCheckError } from "@llmcheck/spec";

export interface SecurityMiddlewareOptions {
  readonly apiToken?: string;
  readonly corsOrigins?: readonly string[];
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

function sha256(str: string): Buffer {
  return createHash("sha256").update(str, "utf8").digest();
}

export function verifyBearerHeader(
  authHeader: string,
  expectedToken: string,
): boolean {
  const expected = `Bearer ${expectedToken}`;
  return timingSafeEqual(sha256(authHeader), sha256(expected));
}

export function isAllowedOrigin(
  origin: string,
  extraOrigins?: ReadonlySet<string>,
): boolean {
  if (extraOrigins?.has(origin)) return true;
  try {
    const parsed = new URL(origin);
    return (
      parsed.origin === origin &&
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]" ||
        parsed.hostname === "::1")
    );
  } catch {
    return false;
  }
}

export function createCorsMiddleware(
  extraOrigins: ReadonlySet<string>,
): MiddlewareHandler {
  return cors({
    origin: (origin) =>
      isAllowedOrigin(origin, extraOrigins) ? origin : undefined,
    allowMethods: ["GET", ...STATE_CHANGING_METHODS, "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "Idempotency-Key",
      "Last-Event-ID",
      "Mcp-Session-Id",
    ],
  });
}

export function createCsrfOriginGuard(
  extraOrigins: ReadonlySet<string>,
): MiddlewareHandler {
  return async (c: Context, next: () => Promise<void>) => {
    const method = c.req.method.toUpperCase();
    if (STATE_CHANGING_METHODS.has(method)) {
      const origin = c.req.header("origin");
      const fetchSite = (c.req.header("sec-fetch-site") ?? "").toLowerCase();
      if (
        (origin !== undefined && !isAllowedOrigin(origin, extraOrigins)) ||
        fetchSite === "cross-site"
      ) {
        const err = new LLMCheckError(
          "AUTH_REQUIRED",
          "Cross-origin state-changing request blocked",
          { statusCode: 403 },
        );
        return c.json(err.toJSON(), 403);
      }
    }
    return next();
  };
}

export function createBearerAuthGuard(apiToken: string): MiddlewareHandler {
  return async (c: Context, next: () => Promise<void>) => {
    const method = c.req.method.toUpperCase();
    if (
      method === "OPTIONS" ||
      ((method === "GET" || method === "HEAD") && c.req.path === "/api/health")
    ) {
      return next();
    }
    const auth = c.req.header("authorization") ?? "";
    if (!verifyBearerHeader(auth, apiToken)) {
      throw new LLMCheckError("AUTH_REQUIRED", "Valid Bearer token required");
    }
    return next();
  };
}

export function applySecurityMiddleware(
  app: Hono,
  options: SecurityMiddlewareOptions,
): void {
  const extraOrigins = new Set(options.corsOrigins ?? []);
  const corsMiddleware = createCorsMiddleware(extraOrigins);
  const csrfOriginGuard = createCsrfOriginGuard(extraOrigins);

  app.use("/api/*", corsMiddleware, csrfOriginGuard);
  app.use("/mcp/*", corsMiddleware, csrfOriginGuard);

  // Constant-time Bearer auth middleware protecting BOTH /api/* AND /mcp*
  if (options.apiToken) {
    const authGuard = createBearerAuthGuard(options.apiToken);
    app.use("/api/*", authGuard);
    app.use("/mcp/*", authGuard);
  }
}
