/**
 * Experimental WebGPU execution for an existing `parser.plan`.
 * The guard-free lexer matches Wasm `lex_all`. Frontend plans also support
 * owned records with `ingest()` and device buffers with `ingestResident()`.
 * Software adapters require `allowFallbackAdapter`. Use `CpuFrontend`
 * for synchronous ingestion without WebGPU.
 *
 * The asynchronous GPU paths favor repeated work on large inputs.
 * See `docs/webgpu-lexer.md` and `docs/webgpu-frontend.md` for costs.
 * Experimental APIs can change or disappear in any minor release.
 *
 * @module
 */

export { GpuLexerCapacityError, WebGpuLexer } from "./lexer.ts";
export type {
  GpuCompactLexResult,
  GpuIntegratedLexEncoding,
  GpuLexerLimits,
  GpuLexerOptions,
  GpuLexResult,
  GpuLexTimings,
  GpuSetupTimings,
  WebGpuLexerCreateOptions,
} from "./lexer.ts";

export { WebGpuLexerContext, WebGpuRuntime } from "./context.ts";
export type {
  RuntimeFrontend,
  WebGpuIntegratedLexerLease,
  WebGpuLexerContextOptions,
  WebGpuRuntimeCapabilities,
  WebGpuRuntimeCreateOptions,
  WebGpuRuntimeLease,
  WebGpuRuntimeLimits,
} from "./context.ts";

export { decodeLexerPlanTables } from "./plan_tables.ts";
export type {
  CompactSection,
  LexerPlanTables,
  PlanAlphabet,
} from "./plan_tables.ts";

export type { AlphabetTables, ClassRange } from "./alphabet.ts";
export type { PackedTables } from "./kernel_wgsl.ts";

export {
  decodeGpuFrontendPlan,
  GpuFrontendCapacityError,
  inspectGpuFrontendPlan,
  WebGpuFrontend,
} from "./frontend.ts";
export { CpuFrontend } from "./cpu_frontend.ts";
export type { CpuFrontendOptions } from "./cpu_frontend.ts";
export type {
  CompactFrontendProgram,
  FrontendAllocationLimits,
  FrontendDiagnostic,
  GpuFrontendPlanInspection,
  GpuFrontendResult,
  GpuFrontendTimings,
  GpuResidentFrontendLayout,
  GpuResidentFrontendOptions,
  GpuResidentFrontendResult,
  GpuResidentFrontendTimings,
  WebGpuFrontendOptions,
} from "./frontend.ts";
export type { GpuFrontendPlan } from "./frontend_contract.ts";
