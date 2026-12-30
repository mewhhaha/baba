import { decodeGpuFrontendPlan } from "./frontend_plan.ts";
export {
  decodeGpuFrontendPlan,
  inspectGpuFrontendPlan,
} from "./frontend_plan.ts";
export type { GpuFrontendPlanInspection } from "./frontend_plan.ts";
import type { WebGpuLexerContext, WebGpuRuntime } from "./context.ts";
import {
  type GpuIslandExecution,
  GpuIslandExecutor,
} from "./island_executor.ts";
export { GpuFrontendCapacityError } from "./frontend_capacity.ts";
import {
  GPU_FRONTEND_DIAGNOSTIC_DELIMITER as DIAGNOSTIC_DELIMITER,
  GPU_FRONTEND_DIAGNOSTIC_DEPTH_CAPACITY as DIAGNOSTIC_DEPTH_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_DUPLICATE_BINDING as DIAGNOSTIC_DUPLICATE_BINDING,
  GPU_FRONTEND_DIAGNOSTIC_EDGE_CAPACITY as DIAGNOSTIC_EDGE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_HISTORY_CAPACITY as DIAGNOSTIC_HISTORY_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_INTEGER_BOUNDS as DIAGNOSTIC_INTEGER_BOUNDS,
  GPU_FRONTEND_DIAGNOSTIC_LEXICAL as DIAGNOSTIC_LEXICAL,
  GPU_FRONTEND_DIAGNOSTIC_NODE_CAPACITY as DIAGNOSTIC_NODE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_REFERENCE_CYCLE as DIAGNOSTIC_REFERENCE_CYCLE,
  GPU_FRONTEND_DIAGNOSTIC_REPEAT_LIMIT as DIAGNOSTIC_REPEAT_LIMIT,
  GPU_FRONTEND_DIAGNOSTIC_SYNTAX as DIAGNOSTIC_SYNTAX,
  GPU_FRONTEND_DIAGNOSTIC_TOKEN_CAPACITY as DIAGNOSTIC_TOKEN_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_UNKNOWN_REFERENCE as DIAGNOSTIC_UNKNOWN_REFERENCE,
  GPU_FRONTEND_DIAGNOSTIC_WORDS as DIAGNOSTIC_WORDS,
  GPU_FRONTEND_EDGE_WORDS as EDGE_WORDS,
  GPU_FRONTEND_NODE_WORDS as NODE_WORDS,
  GPU_FRONTEND_TOKEN_WORDS as TOKEN_WORDS,
  type GpuFrontendDiagnosticRecord as RawDiagnostic,
  type GpuFrontendPlan,
} from "./frontend_contract.ts";

/** Owned host arrays with offsets in UTF-16 code units. */
export interface CompactFrontendProgram {
  /** Terminal, start, exclusive end and lexer spec. */
  readonly tokens: Int32Array;
  /** Eight words per node, including rule, span and edge range. */
  readonly nodes: Int32Array;
  /** Field, ordinal, target kind (token 0 or node 1) and target ID. */
  readonly edges: Int32Array;
  /** Six words per definition. */
  readonly symbols: Int32Array;
  /** Reserved type table. */
  readonly types: Int32Array;
}

/** Source or capacity diagnostic. */
export interface FrontendDiagnostic {
  /** Machine-readable identifier. */
  readonly code: string;
  /** Human-readable explanation. */
  readonly message: string;
  /** Inclusive UTF-16 offset. */
  readonly start: number;
  /** Exclusive UTF-16 offset. */
  readonly end: number;
  /** Affected index or count, depending on code. */
  readonly subjectId: number;
  /** Eight words including numeric code, span and parameters. */
  readonly record: Int32Array;
}

/** Host and device timings in milliseconds. Phases may overlap. */
export interface GpuFrontendTimings {
  /** Source encoding on GPU runs or table preparation on CPU runs. */
  readonly uploadMs: number;
  /** GPU lease and complete round trip, or CPU lexing. */
  readonly lexMs: number;
  /** CPU delimiter matching. GPU runs include it in lexMs. */
  readonly delimitersMs: number;
  /** GPU submission and readback within lexMs, or CPU island execution. */
  readonly islandsMs: number;
  /** Host semantic checks plus CPU record creation on CPU runs. */
  readonly semanticsMs: number;
  /** Host diagnostic sorting and conversion. */
  readonly readbackMs: number;
  /** End-to-end wall time. */
  readonly totalMs: number;
  /** Device timestamps by stage when collected. */
  readonly stagesMs: Readonly<Record<string, number>> | null;
}

/** 32-bit word offsets and capacities in records. */
export interface GpuResidentFrontendLayout {
  /** Total buffer extent in bytes. */
  readonly byteLength: number;
  /** Size of the status and counts header. */
  readonly headerWords: number;
  /** Status index. Zero status means success. */
  readonly statusWord: 0;
  /** Index of actual token count. */
  readonly tokenCountWord: 1;
  /** Index of actual node count. */
  readonly nodeCountWord: 2;
  /** Index of actual edge count. */
  readonly edgeCountWord: 3;
  /** Allocated token slots. */
  readonly tokenCapacity: number;
  /** Allocated node slots. */
  readonly nodeCapacity: number;
  /** Allocated edge slots. */
  readonly edgeCapacity: number;
  /** Start of four-word tokens. */
  readonly tokenOffsetWords: number;
  /** Start of eight-word nodes. */
  readonly nodeOffsetWords: number;
  /** Start of four-word edges. */
  readonly edgeOffsetWords: number;
}

/** Host costs through submission in milliseconds. */
export interface GpuResidentFrontendTimings {
  /** Prepare UTF-16 source units. */
  readonly uploadMs: number;
  /** CPU time to submit commands before device completion. */
  readonly submitMs: number;
  /** Wall time through submission. */
  readonly totalMs: number;
}

/**
 * Device-resident syntax IR. Counts and status remain in the buffer header.
 * Submit consumers on the same queue before disposal. Queue ordering
 * makes the result visible without waiting on the host.
 */
export interface GpuResidentFrontendResult {
  /** Borrowed until disposal. */
  readonly buffer: GPUBuffer;
  /** Header indices and record sections. */
  readonly layout: GpuResidentFrontendLayout;
  /** Submission costs. */
  readonly timings: GpuResidentFrontendTimings;
  /** Release the execution slot after queuing consumers. */
  dispose(): void;
}

/** Either a complete program or diagnostics for rejected input. */
export type GpuFrontendResult =
  | {
    readonly ok: true;
    readonly program: CompactFrontendProgram;
    readonly diagnostics: [];
    readonly timings: GpuFrontendTimings;
  }
  | {
    readonly ok: false;
    readonly program: null;
    readonly diagnostics: FrontendDiagnostic[];
    readonly timings: GpuFrontendTimings;
  };

/** Optional nonnegative record limits per input. */
export interface FrontendAllocationLimits {
  /** Node count ceiling. */
  readonly maxNodes?: number;
  /** Edge count ceiling. */
  readonly maxEdges?: number;
}

/** Settings for ingestion with readback. */
export interface WebGpuFrontendOptions extends FrontendAllocationLimits {
  /** Positive token capacity including trivia. */
  readonly lexerCapacityRecords?: number;
  /** Collect per-dispatch GPU timestamps instead of batching dependent stages. */
  readonly stageTimings?: "collect";
}

/** Limits for a device-resident result. */
export interface GpuResidentFrontendOptions extends FrontendAllocationLimits {
  /** Minimum scratch records for earlier nested matches. Status 13 reports the required count. */
  readonly historyCapacityRecords?: number;
  /** Positive token capacity including trivia. */
  readonly lexerCapacityRecords?: number;
}

const SOURCE_TEXT_ENCODER = new TextEncoder();
const HOST_IS_LITTLE_ENDIAN = new Uint8Array(
  new Uint16Array([1]).buffer,
)[0] === 1;
const EMPTY_U16 = new Uint16Array(0);
const EMPTY_I32 = new Int32Array(0);

interface SourceUnitsScratch {
  u8: Uint8Array;
  u8_32: Uint32Array;
  u16: Uint16Array;
  u16_32: Uint32Array;
}

function encodeSourceIntoScratch(
  source: string,
  scratch: SourceUnitsScratch,
): Uint16Array {
  const length = source.length;
  if (length === 0) {
    return EMPTY_U16;
  }
  const aligned = (length + 3) & ~3;
  if (scratch.u8.length < aligned) {
    scratch.u8 = new Uint8Array(aligned);
    scratch.u8_32 = new Uint32Array(scratch.u8.buffer);
    scratch.u16 = new Uint16Array(aligned);
    scratch.u16_32 = new Uint32Array(scratch.u16.buffer);
  }
  const u8 = scratch.u8;
  const u16 = scratch.u16;
  const encoded = SOURCE_TEXT_ENCODER.encodeInto(
    source,
    u8.subarray(0, length),
  );
  if (encoded.read === length && encoded.written === length) {
    if (HOST_IS_LITTLE_ENDIAN) {
      const u8_32 = scratch.u8_32;
      const u16_32 = scratch.u16_32;
      const quads = length >>> 2;
      for (let q = 0, w = 0; q < quads; q += 1, w += 2) {
        const word = u8_32[q];
        u16_32[w] = (word & 0xff) | ((word & 0xff00) << 8);
        u16_32[w + 1] = ((word >>> 16) & 0xff) | ((word >>> 8) & 0x00ff0000);
      }
      for (let i = quads << 2; i < length; i += 1) {
        u16[i] = u8[i];
      }
    } else {
      for (let i = 0; i < length; i += 1) {
        u16[i] = u8[i];
      }
    }
    return u16.subarray(0, length);
  }
  for (let index = 0; index < length; index += 1) {
    u16[index] = source.charCodeAt(index);
  }
  return u16.subarray(0, length);
}

/**
 * Device session for an opt-in frontend plan. Lexing, delimiter matching,
 * island execution, and flat token/node/edge allocation execute through WGSL.
 * Semantic recipes currently consume the read-back flat IR on the host.
 */
export class WebGpuFrontend {
  /** Decoded frontend section. */
  readonly plan: GpuFrontendPlan;
  /** Owner of this session. */
  readonly runtime: WebGpuRuntime;
  readonly #lexer: WebGpuLexerContext;
  readonly #islands: GpuIslandExecutor;
  readonly #sourceScratchPool: SourceUnitsScratch[] = [];
  #activeJobs = 0;
  #residentResults = 0;
  #disposed = false;

  private constructor(
    plan: GpuFrontendPlan,
    runtime: WebGpuRuntime,
    lexer: WebGpuLexerContext,
    islands: GpuIslandExecutor,
  ) {
    this.plan = plan;
    this.runtime = runtime;
    this.#lexer = lexer;
    this.#islands = islands;
  }

  /** Compile the plan and register a session on the runtime. */
  static async create(
    runtime: WebGpuRuntime,
    planBytes: Uint8Array,
  ): Promise<WebGpuFrontend> {
    const plan = decodeGpuFrontendPlan(planBytes);
    const lexer = await runtime.compileLexer(planBytes);
    const islands = await GpuIslandExecutor.create(runtime.device, plan);
    const frontend = new WebGpuFrontend(plan, runtime, lexer, islands);
    try {
      runtime.registerFrontend(frontend);
    } catch (error) {
      islands.destroy();
      throw error;
    }
    return frontend;
  }

  /** Build owned syntax arrays and run host semantic checks. */
  async ingest(
    source: string,
    options: WebGpuFrontendOptions = {},
  ): Promise<GpuFrontendResult> {
    this.#startJob();
    try {
      return await this.#ingest(source, options);
    } finally {
      this.#activeJobs -= 1;
    }
  }

  async #ingest(
    source: string,
    options: WebGpuFrontendOptions,
  ): Promise<GpuFrontendResult> {
    if (
      options.lexerCapacityRecords !== undefined &&
      (
        !Number.isSafeInteger(options.lexerCapacityRecords) ||
        options.lexerCapacityRecords < 1
      )
    ) {
      throw new TypeError(
        `lexerCapacityRecords must be a positive safe integer; received ${options.lexerCapacityRecords}.`,
      );
    }
    assertFrontendAllocationLimits(options);
    if (
      options.stageTimings !== undefined &&
      options.stageTimings !== "collect"
    ) {
      throw new TypeError(
        `stageTimings must be 'collect' when provided, got '${options.stageTimings}'.`,
      );
    }
    const started = performance.now();
    const scratch = this.#acquireSourceScratch();
    let execution: GpuIslandExecution;
    let afterUpload = started;
    try {
      const units = encodeSourceIntoScratch(source, scratch);
      afterUpload = performance.now();
      const lexerLease = await this.#lexer.acquireIntegratedLexer();
      let runtimeLease;
      try {
        this.#islands.assertExecutionSlotAvailable(lexerLease.lexer);
        runtimeLease = await this.runtime.acquireLease();
      } catch (error) {
        lexerLease.release();
        throw error;
      }
      try {
        execution = await this.#islands.execute(
          lexerLease.lexer,
          units,
          options.lexerCapacityRecords,
          options.maxNodes,
          options.maxEdges,
          options.stageTimings,
        );
      } finally {
        runtimeLease.release();
        lexerLease.release();
      }
    } finally {
      this.#releaseSourceScratch(scratch);
    }
    const rawDiagnostics: RawDiagnostic[] = [];
    let gpuProgram: CompactFrontendProgram | null = null;
    const islandExecutionMs = execution.submitAndReadbackMs;
    const stagesMs = execution.stagesMs;
    if (execution.diagnostic !== null) {
      rawDiagnostics.push({
        code: executionStatusDiagnostic(execution.status),
        ...execution.diagnostic,
      });
    } else {
      gpuProgram = execution.program;
    }
    const afterLex = performance.now();
    const afterIslands = performance.now();
    let program: CompactFrontendProgram | null = null;
    if (gpuProgram !== null && rawDiagnostics.length === 0) {
      const symbols = executeCompactSemanticRecipes(
        gpuProgram,
        this.plan,
        source,
        rawDiagnostics,
      );
      program = { ...gpuProgram, symbols };
    }
    const afterSemantics = performance.now();
    rawDiagnostics.sort((left, right) =>
      left.start - right.start ||
      left.code - right.code ||
      left.subjectId - right.subjectId
    );
    const diagnostics = rawDiagnostics.map(materializeDiagnostic);
    const finished = performance.now();
    const timings: GpuFrontendTimings = {
      uploadMs: afterUpload - started,
      lexMs: afterLex - afterUpload,
      delimitersMs: 0,
      islandsMs: islandExecutionMs,
      semanticsMs: afterSemantics - afterIslands,
      readbackMs: finished - afterSemantics,
      totalMs: finished - started,
      stagesMs,
    };
    if (diagnostics.length > 0 || program === null) {
      return { ok: false, program: null, diagnostics, timings };
    }
    return { ok: true, program, diagnostics: [], timings };
  }

  /** Submit syntax work. Dispose the result after queuing consumers. */
  async ingestResident(
    source: string | Uint16Array,
    options: GpuResidentFrontendOptions = {},
  ): Promise<GpuResidentFrontendResult> {
    this.#startJob();
    try {
      return await this.#ingestResident(source, options);
    } finally {
      this.#activeJobs -= 1;
    }
  }

  async #ingestResident(
    source: string | Uint16Array,
    options: GpuResidentFrontendOptions,
  ): Promise<GpuResidentFrontendResult> {
    if (
      options.lexerCapacityRecords !== undefined &&
      (
        !Number.isSafeInteger(options.lexerCapacityRecords) ||
        options.lexerCapacityRecords < 1
      )
    ) {
      throw new TypeError(
        `lexerCapacityRecords must be a positive safe integer; received ${options.lexerCapacityRecords}.`,
      );
    }
    if (
      options.historyCapacityRecords !== undefined &&
      (!Number.isSafeInteger(options.historyCapacityRecords) ||
        options.historyCapacityRecords < 0)
    ) {
      throw new TypeError(
        "historyCapacityRecords must be a non-negative safe integer.",
      );
    }
    assertFrontendAllocationLimits(options);
    const started = performance.now();
    let scratch: SourceUnitsScratch | null = null;
    let units: Uint16Array;
    if (typeof source === "string") {
      scratch = this.#acquireSourceScratch();
      units = encodeSourceIntoScratch(source, scratch);
    } else {
      units = source;
    }
    const afterUpload = performance.now();
    let lexerLease;
    let runtimeLease;
    let execution;
    try {
      lexerLease = await this.#lexer.acquireIntegratedLexer();
      try {
        this.#islands.assertExecutionSlotAvailable(lexerLease.lexer);
        runtimeLease = await this.runtime.acquireLease();
      } catch (error) {
        lexerLease.release();
        throw error;
      }
      try {
        execution = await this.#islands.executeResident(
          lexerLease.lexer,
          units,
          options.lexerCapacityRecords,
          options.maxNodes,
          options.maxEdges,
          options.historyCapacityRecords,
        );
      } catch (error) {
        runtimeLease.release();
        lexerLease.release();
        throw error;
      }
    } finally {
      if (scratch !== null) {
        this.#releaseSourceScratch(scratch);
      }
    }
    const finished = performance.now();
    this.#residentResults += 1;
    let disposed = false;
    return {
      buffer: execution.buffer,
      layout: {
        byteLength: execution.byteLength,
        headerWords: execution.headerWords,
        statusWord: 0,
        tokenCountWord: 1,
        nodeCountWord: 2,
        edgeCountWord: 3,
        tokenCapacity: execution.tokenCapacity,
        nodeCapacity: execution.nodeCapacity,
        edgeCapacity: execution.edgeCapacity,
        tokenOffsetWords: execution.tokenOffsetWords,
        nodeOffsetWords: execution.nodeOffsetWords,
        edgeOffsetWords: execution.edgeOffsetWords,
      },
      timings: {
        uploadMs: afterUpload - started,
        submitMs: execution.submitMs,
        totalMs: finished - started,
      },
      dispose: () => {
        if (disposed) {
          return;
        }
        disposed = true;
        execution.release();
        lexerLease.release();
        runtimeLease.release();
        this.#residentResults -= 1;
      },
    };
  }

  /** True after session cleanup. */
  get isDisposed(): boolean {
    return this.#disposed;
  }

  /** Free an idle session. Its cached lexer remains shared. */
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.assertDisposable();
    this.#disposed = true;
    this.#sourceScratchPool.length = 0;
    this.#islands.destroy();
    this.runtime.releaseFrontend(this);
  }

  #acquireSourceScratch(): SourceUnitsScratch {
    const existing = this.#sourceScratchPool.pop();
    if (existing !== undefined) {
      return existing;
    }
    return {
      u8: new Uint8Array(0),
      u8_32: new Uint32Array(0),
      u16: EMPTY_U16,
      u16_32: new Uint32Array(0),
    };
  }

  #releaseSourceScratch(scratch: SourceUnitsScratch): void {
    if (!this.#disposed) {
      this.#sourceScratchPool.push(scratch);
    }
  }

  /** Throw while jobs or resident results are live. */
  assertDisposable(): void {
    if (this.#activeJobs > 0 || this.#residentResults > 0) {
      throw new Error(
        `Cannot dispose WebGpuFrontend while ${this.#activeJobs} ingestion job(s) and ${this.#residentResults} resident result(s) are active.`,
      );
    }
  }

  #startJob(): void {
    if (this.#disposed) {
      throw new Error("WebGpuFrontend has been disposed.");
    }
    if (this.#residentResults >= this.runtime.maxInFlight) {
      throw new Error(
        "GPU frontend resident result must be disposed before reusing its execution slot.",
      );
    }
    this.#activeJobs += 1;
  }
}

export function assertFrontendAllocationLimits(
  limits: FrontendAllocationLimits,
): void {
  for (
    const [name, value] of [
      ["maxNodes", limits.maxNodes],
      ["maxEdges", limits.maxEdges],
    ] as const
  ) {
    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) || value < 0)
    ) {
      throw new TypeError(
        `${name} must be a non-negative safe integer; received ${value}.`,
      );
    }
  }
}

function executionStatusDiagnostic(status: number): number {
  if (
    status === DIAGNOSTIC_LEXICAL ||
    status === DIAGNOSTIC_DELIMITER ||
    status === DIAGNOSTIC_SYNTAX ||
    status === DIAGNOSTIC_TOKEN_CAPACITY ||
    status === DIAGNOSTIC_NODE_CAPACITY ||
    status === DIAGNOSTIC_EDGE_CAPACITY ||
    status === DIAGNOSTIC_HISTORY_CAPACITY ||
    status === DIAGNOSTIC_DEPTH_CAPACITY
  ) {
    return status;
  }
  throw new Error(`GPU island executor returned unknown status ${status}.`);
}

export function materializeDiagnostic(
  raw: RawDiagnostic,
): FrontendDiagnostic {
  const record = new Int32Array(DIAGNOSTIC_WORDS);
  record.set([
    raw.code,
    raw.start,
    raw.end,
    raw.subjectId,
    raw.parameter0,
    raw.parameter1,
    0,
    0,
  ]);
  if (raw.code === DIAGNOSTIC_LEXICAL) {
    return {
      code: "GPU_FRONTEND_LEXICAL_ERROR",
      message:
        `No token matches source span [${raw.start}, ${raw.end}); first UTF-16 unit is ${raw.parameter0}.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code === DIAGNOSTIC_DELIMITER) {
    return {
      code: "GPU_FRONTEND_MALFORMED_DELIMITER",
      message:
        `Delimiter at span [${raw.start}, ${raw.end}) expected terminal ${raw.parameter0}, received ${raw.parameter1}.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code >= DIAGNOSTIC_TOKEN_CAPACITY) {
    let code = "GPU_FRONTEND_TOKEN_CAPACITY";
    let subject = "tokens";
    if (raw.code === DIAGNOSTIC_NODE_CAPACITY) {
      code = "GPU_FRONTEND_NODE_CAPACITY";
      subject = "nodes";
    }
    if (raw.code === DIAGNOSTIC_EDGE_CAPACITY) {
      code = "GPU_FRONTEND_EDGE_CAPACITY";
      subject = "edges";
    }
    if (raw.code <= DIAGNOSTIC_EDGE_CAPACITY) {
      return {
        code,
        message:
          `GPU frontend produced ${raw.parameter0} ${subject}, exceeding the source budget (${raw.parameter1}).`,
        start: raw.start,
        end: raw.end,
        subjectId: raw.subjectId,
        record,
      };
    }
  }
  if (raw.code === DIAGNOSTIC_HISTORY_CAPACITY) {
    return {
      code: "GPU_FRONTEND_HISTORY_CAPACITY",
      message:
        `GPU frontend needs ${raw.parameter0} earlier island matches, exceeding the available space (${raw.parameter1}).`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code === DIAGNOSTIC_DEPTH_CAPACITY) {
    return {
      code: "GPU_FRONTEND_DEPTH_CAPACITY",
      message:
        `GPU frontend nesting depth ${raw.parameter0} exceeds the device parser limit ${raw.parameter1}.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code === DIAGNOSTIC_DUPLICATE_BINDING) {
    return {
      code: "GPU_FRONTEND_DUPLICATE_BINDING",
      message:
        `Binding at span [${raw.start}, ${raw.end}) duplicates symbol ${raw.parameter0}.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code === DIAGNOSTIC_UNKNOWN_REFERENCE) {
    return {
      code: "GPU_FRONTEND_UNKNOWN_REFERENCE",
      message:
        `Reference at span [${raw.start}, ${raw.end}) does not resolve in its namespace.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code === DIAGNOSTIC_REFERENCE_CYCLE) {
    return {
      code: "GPU_FRONTEND_REFERENCE_CYCLE",
      message:
        `Definition at span [${raw.start}, ${raw.end}) participates in a reference cycle.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code === DIAGNOSTIC_INTEGER_BOUNDS) {
    return {
      code: "GPU_FRONTEND_INTEGER_BOUNDS",
      message:
        `Integer at span [${raw.start}, ${raw.end}) is outside the signed I32 domain.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  if (raw.code === DIAGNOSTIC_REPEAT_LIMIT) {
    return {
      code: "GPU_FRONTEND_REPEAT_LIMIT",
      message:
        `Repeat count at span [${raw.start}, ${raw.end}) must be between 0 and ${raw.parameter0}.`,
      start: raw.start,
      end: raw.end,
      subjectId: raw.subjectId,
      record,
    };
  }
  return {
    code: "GPU_FRONTEND_SYNTAX_ERROR",
    message:
      `Island ${raw.parameter0} rejected syntax at span [${raw.start}, ${raw.end}).`,
    start: raw.start,
    end: raw.end,
    subjectId: raw.subjectId,
    record,
  };
}

interface PreparedSemanticPlan {
  readonly defineFieldByRule: Int32Array;
  readonly referenceFieldByRule: Int32Array;
  readonly repeatLimitFieldByRule: Int32Array;
  readonly hasDefine: boolean;
  readonly hasReference: boolean;
  readonly hasRepeatLimit: boolean;
  readonly primitiveNames: ReadonlySet<string>;
}

const PREPARED_SEMANTIC_PLANS = new WeakMap<
  GpuFrontendPlan,
  PreparedSemanticPlan
>();

function getPreparedSemanticPlan(plan: GpuFrontendPlan): PreparedSemanticPlan {
  const cached = PREPARED_SEMANTIC_PLANS.get(plan);
  if (cached !== undefined) {
    return cached;
  }
  let maxRuleId = -1;
  for (let index = 0; index < plan.semanticRecipes.length; index += 1) {
    const ruleId = plan.semanticRecipes[index].ruleId;
    if (ruleId > maxRuleId) {
      maxRuleId = ruleId;
    }
  }
  const length = maxRuleId + 1;
  const defineFieldByRule = new Int32Array(length);
  defineFieldByRule.fill(-1);
  const referenceFieldByRule = new Int32Array(length);
  referenceFieldByRule.fill(-1);
  const repeatLimitFieldByRule = new Int32Array(length);
  repeatLimitFieldByRule.fill(-1);

  for (let index = 0; index < plan.semanticRecipes.length; index += 1) {
    const recipe = plan.semanticRecipes[index];
    const ruleId = recipe.ruleId;
    if (ruleId < 0) {
      continue;
    }
    defineFieldByRule[ruleId] = -1;
    referenceFieldByRule[ruleId] = -1;
    repeatLimitFieldByRule[ruleId] = -1;
    if (recipe.opcode === "define") {
      for (let f = 0; f < recipe.fields.length; f += 1) {
        const field = recipe.fields[f];
        if (field.target === "binder" || field.target === "name") {
          defineFieldByRule[ruleId] = field.field;
          break;
        }
      }
    } else if (recipe.opcode === "reference") {
      for (let f = 0; f < recipe.fields.length; f += 1) {
        const field = recipe.fields[f];
        if (field.target === "name" || field.target === "reference") {
          referenceFieldByRule[ruleId] = field.field;
          break;
        }
      }
    } else if (recipe.opcode === "repeat-limit") {
      for (let f = 0; f < recipe.fields.length; f += 1) {
        const field = recipe.fields[f];
        if (field.target === "count") {
          repeatLimitFieldByRule[ruleId] = field.field;
          break;
        }
      }
    }
  }

  let hasDefine = false;
  let hasReference = false;
  let hasRepeatLimit = false;
  for (let ruleId = 0; ruleId < length; ruleId += 1) {
    if (defineFieldByRule[ruleId] >= 0) {
      hasDefine = true;
    }
    if (referenceFieldByRule[ruleId] >= 0) {
      hasReference = true;
    }
    if (repeatLimitFieldByRule[ruleId] >= 0) {
      hasRepeatLimit = true;
    }
  }

  const primitiveNames = new Set<string>();
  for (let index = 0; index < plan.primitives.length; index += 1) {
    primitiveNames.add(plan.primitives[index].source);
  }
  const prepared: PreparedSemanticPlan = {
    defineFieldByRule,
    referenceFieldByRule,
    repeatLimitFieldByRule,
    hasDefine,
    hasReference,
    hasRepeatLimit,
    primitiveNames,
  };
  PREPARED_SEMANTIC_PLANS.set(plan, prepared);
  return prepared;
}

export function executeCompactSemanticRecipes(
  program: CompactFrontendProgram,
  plan: GpuFrontendPlan,
  source: string,
  diagnostics: RawDiagnostic[],
): Int32Array {
  const prepared = getPreparedSemanticPlan(plan);
  const nodes = program.nodes;
  const tokens = program.tokens;
  const edges = program.edges;
  const nodeCount = nodes.length / NODE_WORDS;
  const ruleLimit = prepared.defineFieldByRule.length;

  let defCount = 0;
  let defCap = 0;
  let defStarts = EMPTY_I32;
  let defEnds = EMPTY_I32;
  let orderedDefinitionSpans = true;
  let symWords = EMPTY_I32;
  const definitionByName = new Map<string, number>();

  if (prepared.hasDefine) {
    const defineFieldByRule = prepared.defineFieldByRule;
    for (
      let nodeId = 0, nodeOffset = 0;
      nodeId < nodeCount;
      nodeId += 1, nodeOffset += NODE_WORDS
    ) {
      const ruleId = nodes[nodeOffset];
      if (ruleId < 0 || ruleId >= ruleLimit) {
        continue;
      }
      const field = defineFieldByRule[ruleId];
      if (field < 0) {
        continue;
      }
      const tokenIndex = compactTokenForField(nodes, edges, nodeOffset, field);
      if (tokenIndex < 0) {
        continue;
      }
      const tokenOffset = tokenIndex * TOKEN_WORDS;
      const tokenStart = tokens[tokenOffset + 1];
      const tokenEnd = tokens[tokenOffset + 2];
      const name = source.slice(tokenStart, tokenEnd);
      const previous = definitionByName.get(name);
      if (previous !== undefined) {
        diagnostics.push({
          code: DIAGNOSTIC_DUPLICATE_BINDING,
          start: tokenStart,
          end: tokenEnd,
          subjectId: nodeId,
          parameter0: previous,
          parameter1: 0,
        });
        continue;
      }
      if (defCount === defCap) {
        const nextCap = Math.min(nodeCount, Math.max(64, defCap * 2));
        const nextStarts = new Int32Array(nextCap);
        const nextEnds = new Int32Array(nextCap);
        const nextSymWords = new Int32Array(nextCap * 6);
        if (defCount > 0) {
          nextStarts.set(defStarts);
          nextEnds.set(defEnds);
          nextSymWords.set(symWords);
        }
        defStarts = nextStarts;
        defEnds = nextEnds;
        symWords = nextSymWords;
        defCap = nextCap;
      }
      const symbol = defCount;
      definitionByName.set(name, symbol);
      defStarts[symbol] = nodes[nodeOffset + 2];
      defEnds[symbol] = nodes[nodeOffset + 3];
      if (symbol > 0 && defStarts[symbol] < defEnds[symbol - 1]) {
        orderedDefinitionSpans = false;
      }
      const symOffset = symbol * 6;
      symWords[symOffset + 2] = tokenIndex;
      symWords[symOffset + 3] = -1;
      symWords[symOffset + 4] = -1;
      symWords[symOffset + 5] = nodeId;
      defCount += 1;
    }
  }

  let referencesByDefinition: (number[] | undefined)[] | undefined;
  if (prepared.hasReference) {
    const referenceFieldByRule = prepared.referenceFieldByRule;
    const primitiveNames = prepared.primitiveNames;
    let defCursor = 0;
    for (
      let nodeId = 0, nodeOffset = 0;
      nodeId < nodeCount;
      nodeId += 1, nodeOffset += NODE_WORDS
    ) {
      const ruleId = nodes[nodeOffset];
      if (ruleId < 0 || ruleId >= ruleLimit) {
        continue;
      }
      const field = referenceFieldByRule[ruleId];
      if (field < 0) {
        continue;
      }
      const tokenIndex = compactTokenForField(nodes, edges, nodeOffset, field);
      if (tokenIndex < 0) {
        continue;
      }
      const tokenOffset = tokenIndex * TOKEN_WORDS;
      const tokenStart = tokens[tokenOffset + 1];
      const tokenEnd = tokens[tokenOffset + 2];
      const name = source.slice(tokenStart, tokenEnd);
      const target = definitionByName.get(name);
      if (target === undefined) {
        if (!primitiveNames.has(name)) {
          diagnostics.push({
            code: DIAGNOSTIC_UNKNOWN_REFERENCE,
            start: tokenStart,
            end: tokenEnd,
            subjectId: nodeId,
            parameter0: 0,
            parameter1: 0,
          });
        }
        continue;
      }
      const nodeStart = nodes[nodeOffset + 2];
      const nodeEnd = nodes[nodeOffset + 3];
      let ownerSymbol = -1;
      if (orderedDefinitionSpans) {
        // The first end covering the reference preserves definition-order
        // ownership, including empty spans at adjoining definition boundaries.
        let low = defCursor;
        if (
          low < defCount &&
          defEnds[low] >= nodeEnd &&
          (low === 0 || defEnds[low - 1] < nodeEnd)
        ) {
          // Exact lower bound at current cursor.
        } else if (
          low + 1 < defCount &&
          defEnds[low] < nodeEnd &&
          defEnds[low + 1] >= nodeEnd
        ) {
          low += 1;
          defCursor = low;
        } else {
          low = 0;
          let high = defCount;
          while (low < high) {
            const middle = (low + high) >>> 1;
            if (defEnds[middle] < nodeEnd) {
              low = middle + 1;
            } else {
              high = middle;
            }
          }
          if (low < defCount) {
            defCursor = low;
          }
        }
        if (low < defCount && defStarts[low] <= nodeStart) {
          ownerSymbol = low;
        }
      } else {
        for (let defIndex = 0; defIndex < defCount; defIndex += 1) {
          if (
            nodeStart >= defStarts[defIndex] && nodeEnd <= defEnds[defIndex]
          ) {
            ownerSymbol = defIndex;
            break;
          }
        }
      }
      if (ownerSymbol < 0) {
        continue;
      }
      if (referencesByDefinition === undefined) {
        referencesByDefinition = new Array(defCount);
      }
      const references = referencesByDefinition[ownerSymbol];
      if (references === undefined) {
        referencesByDefinition[ownerSymbol] = [target];
      } else {
        references.push(target);
      }
    }
  }

  if (referencesByDefinition !== undefined) {
    reportReferenceCycles(
      defCount,
      defStarts,
      defEnds,
      symWords,
      referencesByDefinition,
      diagnostics,
    );
  }

  for (
    let tokenOffset = 0, limit = tokens.length;
    tokenOffset < limit;
    tokenOffset += TOKEN_WORDS
  ) {
    const tokenStart = tokens[tokenOffset + 1];
    const tokenEnd = tokens[tokenOffset + 2];
    // A shorter decimal cannot exceed either signed i32 bound.
    if (tokenEnd - tokenStart < 10) continue;
    const integer = boundedDecimal(source, tokenStart, tokenEnd);
    const isI32MinimumMagnitude = integer === 2147483648 &&
      tokenStart > 0 &&
      source.charCodeAt(tokenStart - 1) === 45;
    if (
      integer < -2147483648 ||
      (integer > 2147483647 && !isI32MinimumMagnitude)
    ) {
      diagnostics.push({
        code: DIAGNOSTIC_INTEGER_BOUNDS,
        start: tokenStart,
        end: tokenEnd,
        subjectId: tokenOffset >>> 2,
        parameter0: 0,
        parameter1: 0,
      });
    }
  }

  if (prepared.hasRepeatLimit) {
    const repeatLimitFieldByRule = prepared.repeatLimitFieldByRule;
    for (
      let nodeId = 0, nodeOffset = 0;
      nodeId < nodeCount;
      nodeId += 1, nodeOffset += NODE_WORDS
    ) {
      const ruleId = nodes[nodeOffset];
      if (ruleId < 0 || ruleId >= ruleLimit) {
        continue;
      }
      const field = repeatLimitFieldByRule[ruleId];
      if (field < 0) {
        continue;
      }
      const tokenIndex = compactTokenForField(nodes, edges, nodeOffset, field);
      if (tokenIndex < 0) {
        continue;
      }
      const tokenOffset = tokenIndex * TOKEN_WORDS;
      const tokenStart = tokens[tokenOffset + 1];
      const tokenEnd = tokens[tokenOffset + 2];
      let count = boundedDecimal(source, tokenStart, tokenEnd);
      if (Number.isNaN(count)) {
        // Preserve the accepted non-decimal forms and syntax errors.
        count = Number(BigInt(source.slice(tokenStart, tokenEnd)));
      }
      if (count < 0 || count > 1_000_000) {
        diagnostics.push({
          code: DIAGNOSTIC_REPEAT_LIMIT,
          start: tokenStart,
          end: tokenEnd,
          subjectId: nodeId,
          parameter0: 1_000_000,
          parameter1: 0,
        });
      }
    }
  }

  if (defCount === 0) {
    return new Int32Array(0);
  }
  const requiredWords = defCount * 6;
  if (symWords.length === requiredWords) {
    return symWords;
  }
  return symWords.slice(0, requiredWords);
}

function compactTokenForField(
  nodes: Int32Array,
  edges: Int32Array,
  nodeOffset: number,
  field: number,
): number {
  const edgeStart = nodes[nodeOffset + 4];
  const edgeEnd = edgeStart + nodes[nodeOffset + 5];
  for (
    let edgeOffset = edgeStart * EDGE_WORDS, limit = edgeEnd * EDGE_WORDS;
    edgeOffset < limit;
    edgeOffset += EDGE_WORDS
  ) {
    if (
      edges[edgeOffset] === field &&
      edges[edgeOffset + 2] === 0
    ) {
      return edges[edgeOffset + 3];
    }
  }
  return -1;
}

// Keep enough magnitude for both bounds checks without constructing a
// BigInt for a user-sized decimal. A trailing non-digit still invalidates it.
function boundedDecimal(source: string, start: number, end: number): number {
  const negative = source.charCodeAt(start) === 45;
  if (negative) start++;
  if (start >= end) return NaN;
  let value = 0;
  for (let index = start; index < end; index++) {
    const digit = source.charCodeAt(index) - 48;
    if (!(digit >= 0 && digit <= 9)) return NaN;
    if (value <= 2147483648) value = value * 10 + digit;
  }
  if (negative) return -value;
  return value;
}

function reportReferenceCycles(
  defCount: number,
  defStarts: Int32Array,
  defEnds: Int32Array,
  symbols: Int32Array,
  referencesByDefinition: readonly (readonly number[] | undefined)[],
  diagnostics: RawDiagnostic[],
): void {
  // Preserve DFS diagnostic order without consuming a call frame per edge.
  const active = 1;
  const reported = 2;
  const done = 3;
  const states = new Uint8Array(defCount);
  const stack = new Int32Array(defCount);
  const nextEdge = new Uint32Array(defCount);
  for (let root = 0; root < defCount; root++) {
    if (states[root] !== 0) continue;
    let depth = 1;
    stack[0] = root;
    states[root] = active;
    while (depth > 0) {
      const symbol = stack[depth - 1];
      const references = referencesByDefinition[symbol];
      if (references === undefined || nextEdge[symbol] === references.length) {
        states[symbol] = done;
        depth--;
        continue;
      }
      const target = references[nextEdge[symbol]++];
      if (states[target] === 0) {
        stack[depth++] = target;
        states[target] = active;
      } else if (states[target] === active) {
        diagnostics.push({
          code: DIAGNOSTIC_REFERENCE_CYCLE,
          start: defStarts[target],
          end: defEnds[target],
          subjectId: symbols[target * 6 + 5],
          parameter0: target,
          parameter1: 0,
        });
        states[target] = reported;
      }
    }
  }
}
