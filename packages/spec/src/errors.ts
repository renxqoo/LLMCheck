import { z } from "zod";

export const LLMCheckErrorCodeSchema = z.enum([
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "TARGET_NOT_FOUND",
  "TARGET_CONFLICT",
  "RUN_NOT_FOUND",
  "RUN_CONFLICT",
  "BUDGET_EXCEEDED",
  "CANCELLED",
  "DRIVER_UNAVAILABLE",
  "PROTOCOL_UNSUPPORTED",
  "NETWORK_ERROR",
  "UPSTREAM_ERROR",
  "AUTH_REQUIRED",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
]);
export type LLMCheckErrorCode = z.infer<typeof LLMCheckErrorCodeSchema>;

export class LLMCheckError extends Error {
  readonly code: LLMCheckErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: LLMCheckErrorCode,
    message: string,
    options?: {
      statusCode?: number;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options?.cause });
    this.name = "LLMCheckError";
    this.code = code;
    this.statusCode = options?.statusCode ?? defaultStatusForCode(code);
    this.details = options?.details;
  }

  toJSON(): {
    error: {
      code: LLMCheckErrorCode;
      message: string;
      details?: Record<string, unknown>;
    };
  } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

const ERROR_STATUS_MAP: Record<LLMCheckErrorCode, number> = {
  VALIDATION_ERROR: 400,
  PROTOCOL_UNSUPPORTED: 400,
  AUTH_REQUIRED: 401,
  NOT_FOUND: 404,
  TARGET_NOT_FOUND: 404,
  RUN_NOT_FOUND: 404,
  TARGET_CONFLICT: 409,
  RUN_CONFLICT: 409,
  BUDGET_EXCEEDED: 422,
  CANCELLED: 422,
  DRIVER_UNAVAILABLE: 422,
  RATE_LIMITED: 429,
  NETWORK_ERROR: 502,
  UPSTREAM_ERROR: 502,
  INTERNAL_ERROR: 500,
};

export function defaultStatusForCode(code: LLMCheckErrorCode): number {
  return ERROR_STATUS_MAP[code];
}
