import type { Diagnostic, SourceSpan } from "./ast.ts";

/** Structured baba error used by the stable public API and CLI. */
export class BabaError extends Error {
  readonly code: string;
  readonly severity?: Diagnostic["severity"];
  readonly backend?: Diagnostic["backend"];
  readonly span?: SourceSpan;
  readonly path?: string;
  readonly sourceLine?: string;
  readonly related?: Diagnostic["related"];
  override readonly cause?: unknown;

  constructor(diagnostic: Diagnostic, options: { cause?: unknown } = {}) {
    super(diagnostic.message);
    this.name = "BabaError";
    this.code = diagnostic.code;
    this.severity = diagnostic.severity;
    this.backend = diagnostic.backend;
    this.span = diagnostic.span;
    this.path = diagnostic.path;
    this.sourceLine = diagnostic.sourceLine;
    this.related = diagnostic.related;
    this.cause = options.cause;
  }

  /** Converts this error to a serializable diagnostic. */
  toDiagnostic(): Diagnostic {
    return {
      code: this.code,
      message: this.message,
      severity: this.severity,
      backend: this.backend,
      span: this.span,
      path: this.path,
      sourceLine: this.sourceLine,
      related: this.related,
    };
  }
}

export function isError(diagnostic: Diagnostic): boolean {
  return diagnostic.severity === undefined || diagnostic.severity === "error";
}

/** Formats a diagnostic or BabaError for CLI output. */
export function formatDiagnostic(
  errorOrDiagnostic: BabaError | Diagnostic,
): string {
  let diagnostic: Diagnostic = errorOrDiagnostic;
  if (errorOrDiagnostic instanceof BabaError) {
    diagnostic = errorOrDiagnostic.toDiagnostic();
  }
  const prefix = formatDiagnosticPrefix(diagnostic);
  let suffix = "";
  if (diagnostic.path) suffix = ` (${diagnostic.path})`;
  if (!diagnostic.span || !diagnostic.sourceLine) {
    return `${prefix}: ${diagnostic.message}${suffix}`;
  }

  const markerWidth = Math.max(1, diagnostic.span.end - diagnostic.span.start);
  const marker = `${" ".repeat(Math.max(0, diagnostic.span.column - 1))}${
    "^".repeat(markerWidth)
  }`;
  return `${prefix}: ${diagnostic.message}${suffix}\n${diagnostic.sourceLine}\n${marker}`;
}

function formatDiagnosticPrefix(diagnostic: Diagnostic): string {
  const { severity = "error", backend } = diagnostic;
  const details = [severity, backend].filter(Boolean).join("/");
  return `${diagnostic.code} [${details}]`;
}

/** Converts unknown thrown values into a BabaError. */
export function toBabaError(error: unknown, code = "BABA_ERROR"): BabaError {
  if (error instanceof BabaError) return error;
  let message = String(error);
  if (error instanceof Error) {
    message = error.message;
  }
  const structuredError = error as Partial<Diagnostic> | null;
  return new BabaError(
    {
      code,
      message,
      span: structuredError?.span,
      sourceLine: structuredError?.sourceLine,
    },
    { cause: error },
  );
}
