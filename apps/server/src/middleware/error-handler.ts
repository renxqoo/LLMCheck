import type { Context, ErrorHandler } from "hono";
import { ZodError } from "zod";
import { redactSecretsInText, redactUnknownValue } from "@llmcheck/core";
import { LLMCheckError } from "@llmcheck/spec";

export type SupportedErrorHttpStatus =
  400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502 | 503;

const SUPPORTED_STATUS_CODES = new Set<number>([
  400, 401, 403, 404, 409, 422, 429, 500, 502, 503,
]);

const DEFAULT_INTERNAL_ERROR_MESSAGE = "Unexpected internal server error";

export interface ErrorHandlerOptions {
  readonly knownSecrets?: readonly string[];
}

function toSupportedStatus(code: number): SupportedErrorHttpStatus {
  return SUPPORTED_STATUS_CODES.has(code)
    ? (code as SupportedErrorHttpStatus)
    : 500;
}

function extractRawErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  if (
    typeof err === "number" ||
    typeof err === "boolean" ||
    typeof err === "bigint"
  ) {
    return String(err);
  }
  if (err !== null && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string") {
      return msg;
    }
  }
  return "";
}

export function handleServerError(
  err: unknown,
  c: Context,
  options: ErrorHandlerOptions = {},
): Response {
  const knownSecrets = options.knownSecrets;

  if (err instanceof LLMCheckError) {
    const payload = err.toJSON();
    const redactedDetails =
      payload.error.details !== undefined
        ? redactUnknownValue(payload.error.details, knownSecrets)
        : undefined;
    return c.json(
      {
        error: {
          ...payload.error,
          message: redactSecretsInText(payload.error.message, knownSecrets),
          ...(redactedDetails !== undefined
            ? { details: redactedDetails }
            : {}),
        },
      },
      toSupportedStatus(err.statusCode),
    );
  }

  if (err instanceof ZodError) {
    return c.json(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed",
          details: {
            issues: redactUnknownValue(err.issues, knownSecrets),
          },
        },
      },
      400,
    );
  }

  const rawMessage = extractRawErrorMessage(err).trim();
  const safeMessage =
    redactSecretsInText(
      rawMessage || DEFAULT_INTERNAL_ERROR_MESSAGE,
      knownSecrets,
    ) || DEFAULT_INTERNAL_ERROR_MESSAGE;

  return c.json(
    {
      error: {
        code: "INTERNAL_ERROR",
        message: safeMessage,
      },
    },
    500,
  );
}

export function createErrorHandler(
  options: ErrorHandlerOptions = {},
): ErrorHandler {
  return (err, c) => handleServerError(err, c, options);
}
