const TOKEN_STORAGE_KEY = "llmcheck_api_token";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    options?: {
      code?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = "ApiError";
    this.status = status;
    this.code = options?.code;
    this.details = options?.details;
  }
}

export function getToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
    } else {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage restriction
  }
}

export function authHeaders(extra?: HeadersInit): Record<string, string> {
  const result: Record<string, string> = {};
  if (extra) {
    for (const [key, value] of new Headers(extra).entries()) {
      result[key] = value;
    }
  }
  const token = getToken();
  if (token && !("authorization" in result)) {
    result.Authorization = `Bearer ${token}`;
  }
  return result;
}

interface ErrorEnvelope {
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
}

export async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = authHeaders(init?.headers);
  const hasBody = init?.body !== undefined && init?.body !== null;
  const hasContentType = Object.keys(headers).some(
    (k) => k.toLowerCase() === "content-type",
  );
  if (hasBody && !hasContentType && !(init.body instanceof FormData)) {
    headers["content-type"] = "application/json";
  }

  const resp = await fetch(url, {
    ...init,
    headers,
  });

  const text = await resp.text();
  let data: (T & ErrorEnvelope) | undefined;
  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text) as T & ErrorEnvelope;
    } catch (cause) {
      if (!resp.ok) {
        throw new ApiError(
          `Request failed (${resp.status}): ${text.trim().slice(0, 140)}`,
          resp.status,
          { cause },
        );
      }
      throw new ApiError(
        `Invalid JSON response (${resp.status})`,
        resp.status,
        {
          cause,
        },
      );
    }
  }

  if (!resp.ok) {
    throw new ApiError(
      data?.error?.message ?? `Request failed (${resp.status})`,
      resp.status,
      {
        code: data?.error?.code,
        details: data?.error?.details,
      },
    );
  }

  return (data ?? {}) as T;
}
