import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Context, Hono } from "hono";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8",
};

const HASHED_ASSET_RE =
  /(?:^|\/)assets\/.+[.-](?=[a-z0-9_-]*\d)[a-z0-9_-]{8,}\.[a-z0-9]+$|(?:[.-](?=[a-f0-9]*\d)[a-f0-9]{8,})\.[a-z0-9]+$/i;

const STATIC_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|json|wasm)$/i;

function guessMime(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  const ext = dot >= 0 ? filePath.slice(dot).toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function buildWeakEtag(size: number, mtimeMs: number): string {
  return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const normalizedTarget = etag.replace(/^W\//, "");
  return header.split(",").some((part) => {
    const trimmed = part.trim();
    return (
      trimmed === "*" ||
      trimmed === etag ||
      trimmed.replace(/^W\//, "") === normalizedTarget
    );
  });
}

function cacheControlForFile(relPath: string): string {
  if (relPath.toLowerCase().endsWith(".html")) {
    return "no-cache";
  }
  if (HASHED_ASSET_RE.test(relPath)) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=300";
}

function isEscapingDir(dir: string, target: string): boolean {
  const rel = relative(dir, target);
  return (
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  );
}

function isStrictlyInsideDir(realDir: string, realTarget: string): boolean {
  const rel = relative(realDir, realTarget);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

type ResolvedStaticTarget =
  | {
      readonly kind: "ok";
      readonly realPath: string;
      readonly relPath: string;
    }
  | { readonly kind: "escaped" }
  | { readonly kind: "missing" };

function resolveSafeTarget(
  realDistDir: string,
  targetPath: string,
): ResolvedStaticTarget {
  let realTarget: string;
  try {
    realTarget = realpathSync(targetPath);
  } catch {
    return { kind: "missing" };
  }
  if (realTarget === realDistDir) {
    return { kind: "missing" };
  }
  if (!isStrictlyInsideDir(realDistDir, realTarget)) {
    return { kind: "escaped" };
  }
  return {
    kind: "ok",
    realPath: realTarget,
    relPath: relative(realDistDir, realTarget).replaceAll("\\", "/"),
  };
}

function serveRegularFile(
  c: Context,
  realFilePath: string,
  relPath: string,
): Response | null {
  try {
    const stat = statSync(realFilePath);
    if (!stat.isFile()) return null;

    const etag = buildWeakEtag(stat.size, stat.mtimeMs);
    const cacheControl = cacheControlForFile(relPath);
    const baseHeaders: Record<string, string> = {
      etag,
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
    };

    if (matchesIfNoneMatch(c.req.header("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    return new Response(readFileSync(realFilePath), {
      status: 200,
      headers: {
        "content-type": guessMime(realFilePath),
        ...baseHeaders,
      },
    });
  } catch {
    return null;
  }
}

export function mountStaticSpa(app: Hono, webDistDir?: string): void {
  const distDir = webDistDir
    ? resolve(webDistDir)
    : resolve(import.meta.dir, "../../web/dist");

  app.get("*", (c) => {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(c.req.path);
    } catch {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: "Invalid URI path" } },
        400,
      );
    }
    if (decodedPath.includes("\0")) {
      return c.json(
        { error: { code: "VALIDATION_ERROR", message: "Invalid path byte" } },
        400,
      );
    }

    let realDistDir: string | null = null;
    if (existsSync(distDir)) {
      try {
        realDistDir = realpathSync(distDir);
      } catch {
        realDistDir = null;
      }
    }

    if (!realDistDir) {
      return c.json({
        name: "LLMCheck Hono v5 Server",
        hint: "Run `bun run build:web` to build the Web UI bundle, or query /api/health and /mcp.",
      });
    }

    const reqPath = decodedPath === "/" ? "/index.html" : decodedPath;
    const candidate = resolve(realDistDir, `.${reqPath}`);
    if (isEscapingDir(realDistDir, candidate)) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Not found" } },
        404,
      );
    }

    if (isStrictlyInsideDir(realDistDir, candidate)) {
      const resolved = resolveSafeTarget(realDistDir, candidate);
      if (resolved.kind === "escaped") {
        return c.json(
          { error: { code: "NOT_FOUND", message: "Not found" } },
          404,
        );
      }
      if (resolved.kind === "ok") {
        const response = serveRegularFile(
          c,
          resolved.realPath,
          resolved.relPath,
        );
        if (response) return response;
      }
    }

    // Never return index.html for missing JS/CSS/media assets (avoids MIME mismatch on stale lazy chunks)
    if (STATIC_ASSET_EXT_RE.test(reqPath)) {
      return c.text("Not found", 404);
    }

    const indexPath = join(realDistDir, "index.html");
    const resolvedIndex = resolveSafeTarget(realDistDir, indexPath);
    if (resolvedIndex.kind === "escaped") {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Not found" } },
        404,
      );
    }
    if (resolvedIndex.kind === "ok") {
      const indexResponse = serveRegularFile(
        c,
        resolvedIndex.realPath,
        resolvedIndex.relPath,
      );
      if (indexResponse) return indexResponse;
    }

    return c.json({
      name: "LLMCheck Hono v5 Server",
      hint: "Run `bun run build:web` to build the Web UI bundle, or query /api/health and /mcp.",
    });
  });
}
