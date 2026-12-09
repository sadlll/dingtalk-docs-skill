/**
 * CLI 统一响应契约、标准错误码与退出码映射
 */

export type TransportKind = "http" | "ws" | "playwright" | "local";

export type ErrorCode =
  | "AUTH_MISSING"
  | "AUTH_EXPIRED"
  | "INVALID_NODE_REF"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "TARGET_NOT_FOUND"
  | "AMBIGUOUS_MATCH"
  | "REVISION_CONFLICT"
  | "OPAQUE_BLOCK_PROTECTED"
  | "UNSUPPORTED_OVERWRITE_RISK"
  | "CONFIRMATION_REQUIRED"
  | "WRITE_VERIFICATION_FAILED"
  | "PROTOCOL_ERROR"
  | "INVALID_ARGUMENT";

export const ERROR_EXIT_CODES: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 2,
  INVALID_NODE_REF: 2,
  AUTH_MISSING: 3,
  AUTH_EXPIRED: 3,
  REVISION_CONFLICT: 4,
  OPAQUE_BLOCK_PROTECTED: 4,
  UNSUPPORTED_OVERWRITE_RISK: 4,
  CONFIRMATION_REQUIRED: 4,
  TARGET_NOT_FOUND: 5,
  AMBIGUOUS_MATCH: 5,
  UNSUPPORTED_CONTENT_TYPE: 5,
  WRITE_VERIFICATION_FAILED: 6,
  PROTOCOL_ERROR: 6,
};

export interface CliSuccessResponse<T = Record<string, unknown>> {
  ok: true;
  command: string;
  nodeId?: string;
  transport?: TransportKind;
  data: T;
}

export interface CliErrorResponse {
  ok: false;
  command: string;
  errorCode: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type CliResponse<T = Record<string, unknown>> =
  | CliSuccessResponse<T>
  | CliErrorResponse;

export class CliError extends Error {
  public readonly errorCode: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    errorCode: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CliError";
    this.errorCode = errorCode;
    this.details = details;
  }
}

export function getExitCodeForError(errorCode: ErrorCode): number {
  return ERROR_EXIT_CODES[errorCode] ?? 1;
}
