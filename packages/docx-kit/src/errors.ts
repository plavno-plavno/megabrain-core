export type DocxKitErrorCode =
  | "INVALID_BLUEPRINT"
  | "DOC_TOO_LARGE"
  | "invalid_docx"
  | "ZIP_GUARD_EXCEEDED"
  | "INVALID_PATCH"
  | "BLOCK_NOT_FOUND";

export class DocxKitError extends Error {
  readonly code: DocxKitErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: DocxKitErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DocxKitError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
