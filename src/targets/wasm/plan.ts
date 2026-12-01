import type {
  BabaMetadata,
  Diagnostic,
  GeneratedFile,
  WasmTargetOptions,
} from "../../ast.ts";
import type { AnalyzedGrammar } from "../../compiler/ir.ts";
import type { Dfa } from "../../compiler/regex/dfa.ts";
import {
  collectRuleFieldSchemas,
  type RuleFieldSchema,
} from "../runtime/field_schema.ts";
import {
  PARSER_DIAGNOSTIC_CODES,
  PARSER_DIAGNOSTIC_DETAIL_KINDS,
  PARSER_DIAGNOSTIC_SCHEMAS,
} from "../runtime/diagnostic_codes.ts";
import { RUNTIME_IMPLEMENTATION_METADATA } from "../runtime/implementation.ts";
import {
  WASM_ABI_VERSION,
  WASM_ADAPTER_HANDLE_CAPABILITY_EPOCH,
  WASM_CURSOR_CHILD_RECORD_I32_COUNT,
  WASM_CURSOR_FIELD_RECORD_I32_COUNT,
  WASM_CURSOR_RULE_RECORD_I32_COUNT,
  WASM_CURSOR_VALUE_RECORD_I32_COUNT,
  WASM_HOST_OWNERSHIP_CALLER_MANAGED,
  WASM_I32_BYTES,
  WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT,
  WASM_ISLAND_RESULT_I32_COUNT,
  WASM_ISLAND_STATUS_CAPACITY,
  WASM_ISLAND_STATUS_INVALID,
  WASM_ISLAND_STATUS_LEXICAL,
  WASM_ISLAND_STATUS_OK,
  WASM_ISLAND_STATUS_TRACE_LIMIT,
  WASM_ISLAND_STATUS_TRAILING,
  WASM_ISLAND_STATUS_UNEXPECTED,
  WASM_LEX_RESULT_I32_COUNT,
  WASM_MAX_PAGES,
  WASM_PAGE_BYTES,
  WASM_RESULT_LIFETIME_CALLER_BUFFER,
  WASM_SOURCE_ENCODING_UTF16,
  WASM_SPAN_UNIT_UTF16,
  WASM_TARGET_KIND,
  WASM_TOKEN_RECORD_I32_COUNT,
  WASM_UTF16_UNIT_BYTES,
} from "../runtime/wasm_abi.ts";
import { emitSyntax } from "../../compiler/runtime_plan/syntax_emit.ts";
import {
  planWasmLexerRuntime,
  type RuntimeLexerPlan,
  type RuntimeLexerPlanningOptions,
} from "../runtime/plan.ts";
import { generatedSourceBanner } from "../runtime/provenance.ts";
import {
  emitWasmModule,
  type WasmCoreIslandPlan,
  type WasmModuleImage,
} from "../runtime/wasm_core_runtime.ts";
import {
  PARSER_PLAN_FORMAT,
  PARSER_PLAN_SEMANTICS,
  PARSER_PLAN_VERSION,
} from "../runtime/parser_plan_contract.ts";
import {
  encodeCombinedWasmParserPlan,
  parserPlanRuntimeMetadataVersion,
} from "../../runtime/wasm_plan.ts";
import {
  compileGpuFrontendPlan,
  type GpuFrontendPlan,
} from "../../compiler/gpu_frontend.ts";

export interface WasmRuntimeMetadata {
  readonly runtimeImplementation: typeof RUNTIME_IMPLEMENTATION_METADATA;
  readonly defaultPreserveTrivia: boolean;
  readonly ruleNames: readonly string[];
  readonly namedTokens: readonly WasmRuntimeNamedToken[];
  readonly literalTokens: readonly WasmRuntimeLiteralToken[];
  readonly lexerSpecs: readonly WasmRuntimeLexerSpec[];
  readonly acceptCandidates: readonly (readonly number[])[];
  readonly terminals: readonly WasmRuntimeTerminal[];
  readonly fieldNames: readonly string[];
  readonly fields: readonly RuleFieldSchema[];
  readonly gpuFrontend: GpuFrontendPlan | undefined;
}

export interface WasmRuntimeNamedToken {
  readonly id: number;
  readonly name: string;
  readonly trivia: boolean;
}

export interface WasmRuntimeLiteralToken {
  readonly id: number;
  readonly value: string;
}

export type WasmRuntimeLexerSpec =
  | { readonly type: "named"; readonly tokenId: number }
  | { readonly type: "literal"; readonly literalId: number };

export type WasmRuntimeTerminal =
  | { readonly id: number; readonly type: "eof"; readonly display: string }
  | {
    readonly id: number;
    readonly type: "named";
    readonly display: string;
    readonly tokenId: number;
  }
  | {
    readonly id: number;
    readonly type: "literal";
    readonly display: string;
    readonly literalId: number;
  };

export interface WasmPlan {
  analyzed: AnalyzedGrammar;
  dfa: Dfa;
  syntaxSource: string;
  runtimeMetadata: WasmRuntimeMetadata;
  gpuFrontend: GpuFrontendPlan | undefined;
  wasm: WasmModuleImage;
  parserPlanBytes: Uint8Array;
  directory: string;
  preserveTrivia: boolean;
  generatedBytes: number;
  diagnostics: readonly Diagnostic[];
}

export function planWasmTarget(
  analyzed: AnalyzedGrammar,
  options: WasmTargetOptions = {},
  metadata: BabaMetadata = {},
  runtimePlanInput?: RuntimeLexerPlan | { diagnostics: readonly Diagnostic[] },
): WasmPlan | { diagnostics: readonly Diagnostic[] } {
  const diagnostics = [...wasmOptionsDiagnostics(options)];
  let runtimePlan = runtimePlanInput;
  if (runtimePlan === undefined) {
    runtimePlan = planWasmLexerRuntime(
      analyzed,
      runtimePlanningOptions(options),
    );
    diagnostics.push(...runtimePlan.diagnostics);
  }
  if (hasErrors(diagnostics) || !isRuntimePlan(runtimePlan)) {
    return { diagnostics };
  }
  const runtimeDfa = runtimePlan.dfa;
  let preserveTrivia = true;
  if (options.preserveTrivia !== undefined) {
    preserveTrivia = options.preserveTrivia;
  }
  let gpuFrontend: GpuFrontendPlan | undefined;
  if (metadata.gpuFrontend !== undefined) {
    const compiledGpuFrontend = compileGpuFrontendPlan(
      analyzed,
      {
        lexer: runtimePlan.lexer,
        symbols: {
          terminals: runtimePlan.bnf.terminals,
          fields: runtimePlan.fields,
        },
      },
      metadata.gpuFrontend,
    );
    if ("diagnostics" in compiledGpuFrontend) {
      diagnostics.push(...compiledGpuFrontend.diagnostics);
    } else {
      gpuFrontend = compiledGpuFrontend;
      if (gpuFrontend.throughput === "strict") {
        const rootLoop = gpuFrontend.execution.rootLoop;
        if (rootLoop === null) {
          diagnostics.push({
            code: "WASM_ISLAND_ROOT_LOOP_REQUIRED",
            severity: "error",
            backend: "wasm",
            message:
              "Wasm generation requires one compiler-proven repeated root island.",
          });
        } else {
          const boundary = gpuFrontend.boundaries[rootLoop.island];
          if (boundary === undefined || boundary.kind !== "terminated") {
            let boundaryKind = "missing";
            if (boundary !== undefined) {
              boundaryKind = boundary.kind;
            }
            diagnostics.push({
              code: "WASM_ISLAND_TERMINATED_REGION_REQUIRED",
              severity: "error",
              backend: "wasm",
              message:
                `Wasm generation requires a terminated repeated region, received '${boundaryKind}' for island ${rootLoop.island}.`,
            });
          }
          const longRegion = gpuFrontend.execution.longRegions.find((region) =>
            region.island === rootLoop.island
          );
          if (longRegion === undefined) {
            diagnostics.push({
              code: "WASM_ISLAND_SIMD_REGION_REQUIRED",
              severity: "error",
              backend: "wasm",
              message:
                `Wasm generation requires repeated island ${rootLoop.island} to be a terminal-only transducer with at most seven states.`,
            });
          } else {
            const regionIsland = gpuFrontend.islands[rootLoop.island];
            if (regionIsland === undefined) {
              throw new Error(
                `GPU frontend root loop references unknown island ${rootLoop.island}.`,
              );
            }
            if (regionIsland.startState !== 0) {
              diagnostics.push({
                code: "WASM_ISLAND_DENSE_START_STATE_REQUIRED",
                severity: "error",
                backend: "wasm",
                message:
                  `Wasm generation requires repeated island '${regionIsland.ruleName}' to start at state 0, received ${regionIsland.startState}.`,
              });
            }
          }
        }
      }
    }
  }
  if (hasErrors(diagnostics)) {
    return { diagnostics };
  }
  const runtimeMetadata = createWasmRuntimeMetadata(
    analyzed,
    runtimePlan,
    preserveTrivia,
    gpuFrontend,
  );
  const wasm = emitWasmModule(
    runtimeDfa,
    wasmCoreRuntimeMetadata(
      runtimePlan,
      gpuFrontend,
      runtimeMetadata.acceptCandidates,
    ),
  );
  const parserPlanBytes = encodeCombinedWasmParserPlan(
    wasm.planBytes,
    compactWasmRuntimeMetadata(runtimeMetadata),
  );
  const syntaxSource = emitSyntax(
    analyzed,
    {
      version: PARSER_PLAN_VERSION,
      semantics: PARSER_PLAN_SEMANTICS,
    },
    runtimeMetadata.fields,
  );
  const generatedBytes = wasmGeneratedByteLengths(
    syntaxSource,
    wasm,
    parserPlanBytes,
  );
  if (
    options.generatedByteLimit !== undefined &&
    generatedBytes.total > options.generatedByteLimit
  ) {
    diagnostics.push({
      code: "WASM_GENERATED_BYTE_LIMIT",
      severity: "error",
      backend: "wasm",
      message:
        `The Wasm target generated ${generatedBytes.total} bytes, exceeding the configured limit (${options.generatedByteLimit}).`,
    });
  }
  if (hasErrors(diagnostics)) return { diagnostics };
  if (options.reportStats) {
    diagnostics.push(
      wasmStatsDiagnostic(analyzed, runtimePlan, gpuFrontend, generatedBytes),
    );
  }
  return {
    analyzed,
    dfa: runtimeDfa,
    syntaxSource,
    runtimeMetadata,
    gpuFrontend,
    wasm,
    parserPlanBytes,
    directory: wasmOutputDirectory(options),
    preserveTrivia,
    generatedBytes: generatedBytes.total,
    diagnostics,
  };
}

export function emitWasmTarget(
  plan: WasmPlan,
  options: WasmTargetOptions = {},
): GeneratedFile[] {
  const dir = plan.directory;
  void options;
  const files: GeneratedFile[] = [
    {
      path: `${dir}/abi.json`,
      content: wasmAbiDescriptorSource(),
      kind: "config",
      encoding: "utf-8",
    },
    {
      path: `${dir}/manifest.json`,
      content: wasmRuntimeManifestSource(),
      kind: "config",
      encoding: "utf-8",
    },
    {
      path: `${dir}/mod.ts`,
      content: wasmModSource(),
      kind: "source",
      encoding: "utf-8",
    },
    {
      path: `${dir}/parser.wasm`,
      content: plan.wasm.bytes,
      kind: "binary",
      encoding: "binary",
    },
    {
      path: `${dir}/parser.plan`,
      content: plan.parserPlanBytes,
      kind: "binary",
      encoding: "binary",
    },
    {
      path: `${dir}/syntax.ts`,
      content: plan.syntaxSource,
      kind: "source",
      encoding: "utf-8",
    },
  ];
  return files;
}

let cachedWasmAbiDescriptorSource: string | undefined;
let cachedWasmRuntimeManifestSource: string | undefined;
let cachedWasmModSource: string | undefined;
let cachedStaticWasmSourceBytes: number | undefined;

function wasmAbiDescriptorSource(): string {
  if (cachedWasmAbiDescriptorSource === undefined) {
    cachedWasmAbiDescriptorSource = `${
      JSON.stringify(wasmAbiDescriptor(), null, 2)
    }\n`;
  }
  return cachedWasmAbiDescriptorSource;
}

function wasmRuntimeManifestSource(): string {
  if (cachedWasmRuntimeManifestSource === undefined) {
    cachedWasmRuntimeManifestSource = `${
      JSON.stringify(
        {
          format: "baba-wasm-runtime",
          version: 1,
          abiVersion: WASM_ABI_VERSION,
          parserPlan: {
            format: PARSER_PLAN_FORMAT,
            version: PARSER_PLAN_VERSION,
            runtimeMetadataVersion: parserPlanRuntimeMetadataVersion,
            semantics: PARSER_PLAN_SEMANTICS,
            storage: "external-binary",
            moduleExport: "load_plan",
            path: "parser.plan",
          },
          runtimeImplementation: {
            format: RUNTIME_IMPLEMENTATION_METADATA.format,
            version: RUNTIME_IMPLEMENTATION_METADATA.version,
            semantics: RUNTIME_IMPLEMENTATION_METADATA.semantics,
            hash: RUNTIME_IMPLEMENTATION_METADATA.hash,
          },
          module: "parser.wasm",
          plan: "parser.plan",
        },
        null,
        2,
      )
    }\n`;
  }
  return cachedWasmRuntimeManifestSource;
}

function wasmAbiDescriptor(): unknown {
  return {
    format: "baba-wasm-abi",
    version: 1,
    targetKind: WASM_TARGET_KIND,
    parserPlan: {
      format: PARSER_PLAN_FORMAT,
      version: PARSER_PLAN_VERSION,
      runtimeMetadataVersion: parserPlanRuntimeMetadataVersion,
      semantics: PARSER_PLAN_SEMANTICS,
      storage: "external-binary",
    },
    runtimeImplementation: {
      format: RUNTIME_IMPLEMENTATION_METADATA.format,
      version: RUNTIME_IMPLEMENTATION_METADATA.version,
      semantics: RUNTIME_IMPLEMENTATION_METADATA.semantics,
      hash: RUNTIME_IMPLEMENTATION_METADATA.hash,
    },
    core: {
      abiVersion: WASM_ABI_VERSION,
      memory: {
        export: "memory",
        pageBytes: WASM_PAGE_BYTES,
        maxPages: WASM_MAX_PAGES,
        inputBase: "dynamic-after-load-plan",
      },
      plan: {
        storage: "external-binary",
        moduleExport: "load_plan",
        path: "parser.plan",
        layout: "core-tables-plus-runtime-metadata",
      },
      sourceEncoding: {
        kind: "utf16",
        value: WASM_SOURCE_ENCODING_UTF16,
        unitBytes: WASM_UTF16_UNIT_BYTES,
      },
      spanUnit: {
        kind: "utf16-code-units",
        value: WASM_SPAN_UNIT_UTF16,
      },
      ownership: {
        kind: "caller-managed-linear-memory",
        value: WASM_HOST_OWNERSHIP_CALLER_MANAGED,
      },
      resultLifetime: {
        kind: "caller-owned-result-buffer",
        value: WASM_RESULT_LIFETIME_CALLER_BUFFER,
      },
      layouts: {
        lexResult: {
          i32Count: WASM_LEX_RESULT_I32_COUNT,
          bytes: WASM_LEX_RESULT_I32_COUNT * WASM_I32_BYTES,
          fields: ["specIndex", "end"],
        },
        tokenRecord: {
          i32Count: WASM_TOKEN_RECORD_I32_COUNT,
          bytes: WASM_TOKEN_RECORD_I32_COUNT * WASM_I32_BYTES,
          fields: ["specIndex", "start", "end", "acceptingState"],
        },
        incrementalTokenRecord: {
          i32Count: WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT,
          bytes: WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT * WASM_I32_BYTES,
          fields: [
            "specIndex",
            "start",
            "end",
            "acceptingState",
            "dependencyEnd",
          ],
        },
        islandResult: {
          i32Count: WASM_ISLAND_RESULT_I32_COUNT,
          bytes: WASM_ISLAND_RESULT_I32_COUNT * WASM_I32_BYTES,
          fields: [
            "tokenCount",
            "ruleCount",
            "childCount",
            "fieldCount",
            "valueCount",
            "rootRef",
            "errorRecord",
            "errorState",
            "structuralTokenCount",
            "regionCount",
          ],
        },
        cursorRuleRecord: {
          i32Count: WASM_CURSOR_RULE_RECORD_I32_COUNT,
          bytes: WASM_CURSOR_RULE_RECORD_I32_COUNT * WASM_I32_BYTES,
        },
        cursorChildRecord: {
          i32Count: WASM_CURSOR_CHILD_RECORD_I32_COUNT,
          bytes: WASM_CURSOR_CHILD_RECORD_I32_COUNT * WASM_I32_BYTES,
        },
        cursorFieldRecord: {
          i32Count: WASM_CURSOR_FIELD_RECORD_I32_COUNT,
          bytes: WASM_CURSOR_FIELD_RECORD_I32_COUNT * WASM_I32_BYTES,
        },
        cursorValueRecord: {
          i32Count: WASM_CURSOR_VALUE_RECORD_I32_COUNT,
          bytes: WASM_CURSOR_VALUE_RECORD_I32_COUNT * WASM_I32_BYTES,
        },
      },
      islandStatuses: {
        unexpected: WASM_ISLAND_STATUS_UNEXPECTED,
        ok: WASM_ISLAND_STATUS_OK,
        invalid: WASM_ISLAND_STATUS_INVALID,
        lexical: WASM_ISLAND_STATUS_LEXICAL,
        traceLimit: WASM_ISLAND_STATUS_TRACE_LIMIT,
        capacity: WASM_ISLAND_STATUS_CAPACITY,
        trailing: WASM_ISLAND_STATUS_TRAILING,
      },
      exports: [
        {
          name: "memory",
          kind: "memory",
        },
        {
          name: "lex_one",
          params: ["sourcePtr", "sourceLength", "offset", "resultPtr"],
          result: "matchedFlag",
        },
        {
          name: "lex_all",
          params: [
            "sourcePtr",
            "sourceLength",
            "mode",
            "tokenPtr",
            "tokenCapacity",
            "memoPtr",
            "memoCapacity",
          ],
          result: "tokenRecordCountOrMinusOneTokenCapacityMinusTwoMemoRequired",
        },
        {
          name: "lex_incremental",
          params: [
            "sourcePtr",
            "sourceLength",
            "start",
            "minimumEnd",
            "tokenPtr",
            "tokenCapacity",
            "memoPtr",
            "memoCapacity",
          ],
          result: "tokenRecordCountOrMinusOneTokenCapacityMinusTwoMemoRequired",
        },
        {
          name: "lex_memo_i32_per_position",
          params: [],
          result: "memoI32CountPerSourcePosition",
        },
        {
          name: "analyze_island_records",
          params: [
            "tokenPtr",
            "rawTokenCount",
            "maxParserActions",
            "resultPtr",
          ],
          result: "islandStatus",
        },
        {
          name: "materialize_island_records",
          params: [
            "sourceLength",
            "tokenPtr",
            "rawTokenCount",
            "preserveTrivia",
            "rulePtr",
            "ruleCapacity",
            "childPtr",
            "childCapacity",
            "fieldPtr",
            "fieldCapacity",
            "valuePtr",
            "valueCapacity",
            "resultPtr",
          ],
          result: "islandStatus",
        },
        {
          name: "load_plan",
          params: ["planPtr", "planLength"],
          result: "loadedFlag",
        },
        {
          name: "abi_version",
          params: [],
          result: "i32",
        },
        {
          name: "plan_version",
          params: [],
          result: "i32",
        },
        {
          name: "semantics_version",
          params: [],
          result: "i32",
        },
        {
          name: "reset",
          params: [],
          result: "void",
        },
        {
          name: "plan_buffer_base",
          params: [],
          result: "i32",
        },
        {
          name: "input_base",
          params: [],
          result: "i32",
        },
        {
          name: "max_pages",
          params: [],
          result: "i32",
        },
        {
          name: "source_encoding",
          params: [],
          result: "i32",
        },
        {
          name: "span_unit",
          params: [],
          result: "i32",
        },
        {
          name: "lex_result_i32_count",
          params: [],
          result: "i32",
        },
        {
          name: "token_record_i32_count",
          params: [],
          result: "i32",
        },
        {
          name: "incremental_token_record_i32_count",
          params: [],
          result: "i32",
        },
        {
          name: "island_result_i32_count",
          params: [],
          result: "i32",
        },
        {
          name: "host_ownership_model",
          params: [],
          result: "i32",
        },
        {
          name: "result_lifetime_model",
          params: [],
          result: "i32",
        },
      ],
    },
    adapter: {
      language: "typescript",
      handleCapability: {
        kind: "javascript-epoch-checked-object",
        value: WASM_ADAPTER_HANDLE_CAPABILITY_EPOCH,
      },
      sourceBuffer: {
        type: "WasmSourceBuffer",
        staleAfter: ["reset", "writeSource(different source)"],
      },
    },
    parserDiagnosticCodes: {
      parseLexicalError: PARSER_DIAGNOSTIC_CODES.parseLexicalError,
      parseUnexpectedToken: PARSER_DIAGNOSTIC_CODES.parseUnexpectedToken,
      parseTrailingInput: PARSER_DIAGNOSTIC_CODES.parseTrailingInput,
      internalError: PARSER_DIAGNOSTIC_CODES.internalError,
      traceLimit: PARSER_DIAGNOSTIC_CODES.traceLimit,
      ambiguousParse: PARSER_DIAGNOSTIC_CODES.ambiguousParse,
      inputTooLarge: PARSER_DIAGNOSTIC_CODES.inputTooLarge,
    },
    parserDiagnostics: {
      detailKinds: PARSER_DIAGNOSTIC_DETAIL_KINDS,
      schemas: PARSER_DIAGNOSTIC_SCHEMAS.filter((schema) => {
        return schema.name !== "parseInvalidTokenStream" &&
          schema.name !== "branchLimit";
      }),
    },
  };
}

function wasmModSource(): string {
  if (cachedWasmModSource !== undefined) {
    return cachedWasmModSource;
  }
  cachedWasmModSource = `${
    generatedSourceBanner({
      parserPlanVersion: PARSER_PLAN_VERSION,
      parserPlanSemantics: PARSER_PLAN_SEMANTICS,
    })
  }
import type { CursorParseResult, LexOptions, LexTapeResult, ParseOptions, RootCursor, ValidateParseResult } from "./syntax.ts";
import {
  createParser as createSharedParser,
  createParserAsync as createSharedParserAsync,
} from "@mewhhaha/baba/runtime/generated-wasm";
import type {
  AsyncParserInstanceOptions as SharedAsyncParserInstanceOptions,
  IncrementalLexResult,
  IncrementalLexDocument as SharedIncrementalLexDocument,
  IncrementalLexUpdate,
  IncrementalLexWork,
  IncrementalParseDocument as SharedIncrementalParseDocument,
  IncrementalParseResult as SharedIncrementalParseResult,
  IncrementalParseUpdate,
  IncrementalParserWork,
  IncrementalValidateDocument as SharedIncrementalValidateDocument,
  IncrementalValidateResult,
  IncrementalValidateUpdate,
  LexDocumentOptions,
  ParseDocumentOptions,
  ParserInstanceOptions as SharedParserInstanceOptions,
  SourceChange,
  SourceSnapshot,
  TextEdit,
  ValidateDocumentOptions,
} from "@mewhhaha/baba/runtime/generated-wasm";

export * from "./syntax.ts";
export {
  parserDiagnosticCodeAmbiguousParse,
  parserDiagnosticCodeInternalError,
  parserDiagnosticCodeParseLexicalError,
  parserDiagnosticCodeParseTrailingInput,
  parserDiagnosticCodeParseUnexpectedToken,
  parserDiagnosticCodeTraceLimit,
  parserDiagnosticDetailKindNone,
  parserDiagnosticDetailKindParserState,
  parserPlanFormat,
  parserPlanRuntimeMetadataVersion,
  parserPlanSemantics,
  parserPlanVersion,
  runtimeImplementationFormat,
  runtimeImplementationHash,
  runtimeImplementationSemantics,
  runtimeImplementationVersion,
  wasmAbiVersion,
  wasmHostOwnershipModel,
  wasmLexResultI32Count,
  wasmMaxPages,
  wasmResultLifetimeModel,
  wasmSemanticsVersion,
  wasmSourceEncoding,
  wasmSpanUnit,
  wasmTargetKind,
  wasmTokenRecordI32Count,
} from "@mewhhaha/baba/runtime/generated-wasm";

export type ParserInstanceOptions = SharedParserInstanceOptions;
export type AsyncParserInstanceOptions = SharedAsyncParserInstanceOptions;
export type IncrementalLexDocument = SharedIncrementalLexDocument;
export type IncrementalValidateDocument = SharedIncrementalValidateDocument;
export type IncrementalParseDocument = SharedIncrementalParseDocument<RootCursor>;
export type IncrementalParseResult = SharedIncrementalParseResult<RootCursor>;
export type {
  IncrementalLexResult,
  IncrementalLexUpdate,
  IncrementalLexWork,
  IncrementalParseUpdate,
  IncrementalParserWork,
  IncrementalValidateResult,
  IncrementalValidateUpdate,
  LexDocumentOptions,
  ParseDocumentOptions,
  SourceChange,
  SourceSnapshot,
  TextEdit,
  ValidateDocumentOptions,
};

export interface ParserInstance {
  lex(source: string, options?: LexOptions): LexTapeResult;
  parse(source: string, options?: ParseOptions): CursorParseResult<RootCursor>;
  parseRecords(
    source: string,
    records: Int32Array,
    options?: ParseOptions,
  ): CursorParseResult<RootCursor>;
  validate(source: string, options?: ParseOptions): ValidateParseResult;
  createDocument(
    source: string,
    options: LexDocumentOptions,
  ): IncrementalLexDocument;
  createDocument(
    source: string,
    options: ValidateDocumentOptions,
  ): IncrementalValidateDocument;
  createDocument(
    source: string,
    options: ParseDocumentOptions,
  ): IncrementalParseDocument;
  reset(): void;
  dispose(): void;
}

export function createParser(options: ParserInstanceOptions): ParserInstance {
  return createSharedParser(options) as unknown as ParserInstance;
}

export async function createParserAsync(
  options: AsyncParserInstanceOptions,
): Promise<ParserInstance> {
  return await createSharedParserAsync(options) as unknown as ParserInstance;
}
`;
  return cachedWasmModSource;
}

function createWasmRuntimeMetadata(
  analyzed: AnalyzedGrammar,
  runtime: RuntimeLexerPlan,
  preserveTrivia: boolean,
  gpuFrontend: GpuFrontendPlan | undefined,
): WasmRuntimeMetadata {
  const namedTokens: WasmRuntimeNamedToken[] = [];
  const lexerSpecs: WasmRuntimeLexerSpec[] = [];
  for (const token of analyzed.tokens) {
    if (
      token.kind !== "skip" && !analyzed.reachableTokens.has(token.id)
    ) {
      continue;
    }
    namedTokens.push({
      id: token.id,
      name: token.name,
      trivia: token.kind === "skip",
    });
    lexerSpecs.push({ type: "named", tokenId: token.id });
  }
  const literalTokens: WasmRuntimeLiteralToken[] = [];
  for (const literal of analyzed.literals) {
    if (!analyzed.reachableLiterals.has(literal.id)) {
      continue;
    }
    literalTokens.push({ id: literal.id, value: literal.value });
    lexerSpecs.push({ type: "literal", literalId: literal.id });
  }
  const terminals: WasmRuntimeTerminal[] = [];
  for (const terminal of runtime.bnf.terminals) {
    if (terminal.kind === "eof") {
      terminals.push({
        id: terminal.id,
        type: "eof",
        display: terminal.display,
      });
      continue;
    }
    if (terminal.kind === "named") {
      if (terminal.tokenId === undefined) {
        throw new Error(
          `Wasm terminal ${terminal.id} is missing its named token id.`,
        );
      }
      terminals.push({
        id: terminal.id,
        type: "named",
        display: terminal.display,
        tokenId: terminal.tokenId,
      });
      continue;
    }
    if (terminal.literalId === undefined) {
      throw new Error(
        `Wasm terminal ${terminal.id} is missing its literal id.`,
      );
    }
    terminals.push({
      id: terminal.id,
      type: "literal",
      display: terminal.display,
      literalId: terminal.literalId,
    });
  }
  const acceptCandidates = runtime.lexer.states.map((state) => {
    return [...state.accepts].sort((left, right) => {
      const leftSpec = runtime.lexer.specifications[left];
      const rightSpec = runtime.lexer.specifications[right];
      if (leftSpec === undefined || rightSpec === undefined) {
        return left - right;
      }
      let literalOrder = 0;
      let contextualOrder = 0;
      if (leftSpec.contextual !== rightSpec.contextual) {
        if (leftSpec.contextual) {
          contextualOrder = 1;
        } else {
          contextualOrder = -1;
        }
      }
      if (leftSpec.literal !== rightSpec.literal) {
        if (leftSpec.literal) {
          literalOrder = -1;
        } else {
          literalOrder = 1;
        }
      }
      return contextualOrder ||
        rightSpec.priority - leftSpec.priority ||
        literalOrder ||
        leftSpec.order - rightSpec.order ||
        left - right;
    });
  });
  const fieldNames = runtime.fields.map((field, index) => {
    if (field.id !== index) {
      throw new Error(
        `Wasm field '${field.name}' has id ${field.id}, expected ${index}.`,
      );
    }
    return field.name;
  });
  return {
    runtimeImplementation: RUNTIME_IMPLEMENTATION_METADATA,
    defaultPreserveTrivia: preserveTrivia,
    ruleNames: analyzed.rules.map((rule) => rule.name),
    namedTokens,
    literalTokens,
    lexerSpecs,
    acceptCandidates,
    terminals,
    fieldNames,
    fields: collectRuleFieldSchemas(analyzed),
    gpuFrontend,
  };
}

function compactWasmRuntimeMetadata(
  metadata: WasmRuntimeMetadata,
): unknown {
  const fieldIds = new Map(
    metadata.fieldNames.map((fieldName, fieldId) => [fieldName, fieldId]),
  );
  return {
    m: [
      parserPlanRuntimeMetadataVersion,
      PARSER_PLAN_FORMAT,
      PARSER_PLAN_VERSION,
      PARSER_PLAN_SEMANTICS,
      metadata.runtimeImplementation.format,
      metadata.runtimeImplementation.version,
      metadata.runtimeImplementation.semantics,
      metadata.runtimeImplementation.hash,
    ],
    p: [
      metadata.defaultPreserveTrivia,
    ],
    r: metadata.ruleNames,
    n: metadata.namedTokens.map((token) => [
      token.id,
      token.name,
      token.trivia,
    ]),
    i: metadata.literalTokens.map((literal) => [
      literal.id,
      literal.value,
    ]),
    l: [
      metadata.lexerSpecs.map((spec) => {
        if (spec.type === "named") {
          return [0, spec.tokenId];
        }
        return [1, spec.literalId];
      }),
      metadata.acceptCandidates,
    ],
    d: metadata.terminals.map((terminal) => {
      if (terminal.type === "eof") {
        return [terminal.id, 0, terminal.display, -1];
      }
      if (terminal.type === "named") {
        return [terminal.id, 1, terminal.display, terminal.tokenId];
      }
      return [terminal.id, 2, terminal.display, terminal.literalId];
    }),
    f: [
      metadata.fieldNames,
      metadata.fields.map((schema) => [
        schema.ruleId,
        schema.fields.map((field) => {
          const fieldId = fieldIds.get(field.name);
          if (fieldId === undefined) {
            throw new Error(
              `Wasm field '${field.name}' is missing its runtime field id.`,
            );
          }
          return [
            fieldId,
            field.array,
            field.nullable,
            field.type.startsWith("ReadonlyArray<"),
          ];
        }),
      ]),
    ],
    g: metadata.gpuFrontend,
  };
}

function wasmCoreRuntimeMetadata(
  runtime: RuntimeLexerPlan,
  gpuFrontend: GpuFrontendPlan | undefined,
  acceptCandidates: readonly (readonly number[])[],
): {
  readonly acceptCandidates: readonly (readonly number[])[];
  readonly specs: readonly {
    readonly contextual: boolean;
    readonly followedBy: Dfa | undefined;
    readonly followedByEof: boolean;
    readonly notFollowedBy: Dfa | undefined;
    readonly excludedWords: readonly string[];
  }[];
  readonly island: WasmCoreIslandPlan | undefined;
} {
  return {
    acceptCandidates,
    specs: runtime.lexer.specifications.map((spec) => {
      const trailingContext = spec.trailingContext;
      if (trailingContext === undefined) {
        return {
          contextual: spec.contextual,
          followedBy: undefined,
          followedByEof: false,
          notFollowedBy: undefined,
          excludedWords: [],
        };
      }
      return {
        contextual: spec.contextual,
        followedBy: trailingContext.followedBy,
        followedByEof: trailingContext.followedByEof,
        notFollowedBy: trailingContext.notFollowedBy,
        excludedWords: trailingContext.excludedWords,
      };
    }),
    island: strictWasmCoreIslandPlan(runtime, gpuFrontend),
  };
}

function strictWasmCoreIslandPlan(
  runtime: RuntimeLexerPlan,
  gpuFrontend: GpuFrontendPlan | undefined,
): WasmCoreIslandPlan | undefined {
  if (gpuFrontend === undefined || gpuFrontend.throughput !== "strict") {
    return undefined;
  }
  const rootLoop = gpuFrontend.execution.rootLoop;
  if (rootLoop === null) {
    throw new Error(
      "Strict Wasm island planning requires a compiler-proven root loop.",
    );
  }
  const root = gpuFrontend.islands[gpuFrontend.rootIsland];
  if (root === undefined) {
    throw new Error(
      `Strict Wasm island planning cannot find root island ${gpuFrontend.rootIsland}.`,
    );
  }
  const region = gpuFrontend.islands[rootLoop.island];
  if (region === undefined) {
    throw new Error(
      `Strict Wasm island planning cannot find region island ${rootLoop.island}.`,
    );
  }
  const boundary = gpuFrontend.boundaries[region.id];
  if (boundary === undefined || boundary.kind !== "terminated") {
    throw new Error(
      `Strict Wasm island ${region.id} has no terminated boundary.`,
    );
  }
  const rootState = root.states[rootLoop.state];
  if (rootState === undefined) {
    throw new Error(
      `Strict Wasm root island ${root.id} has no loop state ${rootLoop.state}.`,
    );
  }
  const rootTransition = rootState.transitions.find((transition) => {
    return transition.inputKind === "island" &&
      transition.input === region.id;
  });
  if (
    rootTransition === undefined || rootTransition.emit.kind !== "placeholder"
  ) {
    throw new Error(
      `Strict Wasm root loop state ${rootLoop.state} has no placeholder transition for island ${region.id}.`,
    );
  }
  let rootField = rootTransition.emit.field;
  for (const state of root.states) {
    for (const transition of state.transitions) {
      if (
        transition.inputKind !== "island" ||
        transition.input !== region.id ||
        transition.emit.kind !== "placeholder" ||
        transition.emit.field < 0
      ) {
        continue;
      }
      if (rootField >= 0 && rootField !== transition.emit.field) {
        throw new Error(
          `Strict Wasm root island ${root.id} emits region ${region.id} into fields ${rootField} and ${transition.emit.field}.`,
        );
      }
      rootField = transition.emit.field;
    }
  }
  const rootStartState = root.states[root.startState];
  if (rootStartState === undefined) {
    throw new Error(
      `Strict Wasm root island ${root.id} has no start state ${root.startState}.`,
    );
  }
  const stateCount = region.states.length;
  const terminalCount = gpuFrontend.execution.denseTransitions.terminalSymbols;
  const transitions = new Array<number>(stateCount * terminalCount).fill(
    stateCount,
  );
  const transitionFields = new Array<number>(
    stateCount * terminalCount,
  ).fill(-1);
  let acceptingMask = 0;
  for (
    let specIndex = 0;
    specIndex < gpuFrontend.terminalClassification.length;
    specIndex += 1
  ) {
    const terminal = gpuFrontend.terminalClassification[specIndex];
    const spec = runtime.lexer.specifications[specIndex];
    if (terminal === undefined || spec === undefined) {
      throw new Error(
        `Strict Wasm island plan has no lexer specification ${specIndex}.`,
      );
    }
    if (terminal < 0 && spec.channel !== "trivia") {
      throw new Error(
        `Strict Wasm island plan cannot classify main-channel lexer spec ${specIndex}.`,
      );
    }
    if (terminal >= 0 && spec.channel === "trivia") {
      throw new Error(
        `Strict Wasm island plan classifies trivia lexer spec ${specIndex} as terminal ${terminal}.`,
      );
    }
  }
  for (let stateIndex = 0; stateIndex < stateCount; stateIndex += 1) {
    const state = region.states[stateIndex];
    if (state === undefined || state.id !== stateIndex) {
      throw new Error(
        `Strict Wasm island ${region.id} has no dense state ${stateIndex}.`,
      );
    }
    if (state.accepting) {
      acceptingMask |= 1 << stateIndex;
    }
    for (const transition of state.transitions) {
      if (transition.inputKind !== "terminal") {
        throw new Error(
          `Strict Wasm island ${region.id} state ${state.id} contains an island transition.`,
        );
      }
      const transitionIndex = transition.input * stateCount + state.id;
      transitions[transitionIndex] = transition.target;
      transitionFields[transitionIndex] = transition.emit.field;
    }
  }
  return {
    stateCount,
    terminalCount,
    startState: region.startState,
    acceptingMask,
    boundaryTerminal: boundary.terminal,
    rootRuleId: root.ruleId,
    regionRuleId: region.ruleId,
    rootField,
    rootAcceptsEmpty: rootStartState.accepting,
    terminalBySpec: gpuFrontend.terminalClassification,
    transitions,
    transitionFields,
  };
}

function runtimePlanningOptions(
  options: WasmTargetOptions,
): RuntimeLexerPlanningOptions {
  return {
    lexerStateLimit: options.lexerStateLimit,
    regexSourceLengthLimit: options.regexSourceLengthLimit,
    regexNestingLimit: options.regexNestingLimit,
    regexAstNodeLimit: options.regexAstNodeLimit,
    regexBoundedRepeatLimit: options.regexBoundedRepeatLimit,
    regexNfaStateLimit: options.regexNfaStateLimit,
    regexDfaStateLimit: options.regexDfaStateLimit,
    regexOverlapStateLimit: options.regexOverlapStateLimit,
    regexOverlapPairLimit: options.regexOverlapPairLimit,
    grammarExpressionDepthLimit: options.grammarExpressionDepthLimit,
    diagnosticLimit: options.diagnosticLimit,
  };
}

export { runtimePlanningOptions as wasmRuntimePlanningOptions };

function wasmOptionsDiagnostics(options: WasmTargetOptions): Diagnostic[] {
  const directory = wasmOutputDirectory(options);
  const diagnostics: Diagnostic[] = [];
  if (!isSafeRelativeDirectory(directory)) {
    diagnostics.push({
      code: "WASM_INVALID_OUTPUT_DIRECTORY",
      severity: "error",
      backend: "wasm",
      message:
        `Invalid Wasm output directory '${directory}'. Use a relative directory without '.', '..', empty components, absolute paths, drive prefixes, or backslashes.`,
    });
  }
  if (
    options.generatedByteLimit !== undefined &&
    (!Number.isInteger(options.generatedByteLimit) ||
      options.generatedByteLimit < 1)
  ) {
    diagnostics.push({
      code: "WASM_GENERATED_BYTE_LIMIT",
      severity: "error",
      backend: "wasm",
      message: "generatedByteLimit must be a positive integer.",
    });
  }
  return diagnostics;
}

interface WasmGeneratedByteLengths {
  readonly total: number;
  readonly source: number;
  readonly coreBinary: number;
  readonly planBinary: number;
}

function wasmGeneratedByteLengths(
  syntaxSource: string,
  wasm: WasmModuleImage,
  parserPlanBytes: Uint8Array,
): WasmGeneratedByteLengths {
  if (cachedStaticWasmSourceBytes === undefined) {
    cachedStaticWasmSourceBytes = byteLength(wasmAbiDescriptorSource()) +
      byteLength(wasmRuntimeManifestSource()) +
      byteLength(wasmModSource());
  }
  const source = cachedStaticWasmSourceBytes + byteLength(syntaxSource);
  return {
    total: source + wasm.bytes.length + parserPlanBytes.length,
    source,
    coreBinary: wasm.bytes.length,
    planBinary: parserPlanBytes.length,
  };
}

function wasmStatsDiagnostic(
  analyzed: AnalyzedGrammar,
  runtimePlan: RuntimeLexerPlan,
  gpuFrontend: GpuFrontendPlan | undefined,
  generatedBytes: WasmGeneratedByteLengths,
): Diagnostic {
  let lexerAcceptCandidates = 0;
  let lexerMaxAcceptCandidates = 0;
  let lexerAmbiguousAcceptStates = 0;
  for (const state of runtimePlan.lexer.states) {
    lexerAcceptCandidates += state.accepts.length;
    lexerMaxAcceptCandidates = Math.max(
      lexerMaxAcceptCandidates,
      state.accepts.length,
    );
    if (state.accepts.length > 1) lexerAmbiguousAcceptStates++;
  }
  let islandStates = 0;
  let islandTransitions = 0;
  if (gpuFrontend !== undefined) {
    islandStates = gpuFrontend.statistics.islandStates;
    islandTransitions = gpuFrontend.statistics.islandTransitions;
  }
  let averageAcceptCandidates = 0;
  if (runtimePlan.lexer.states.length > 0) {
    averageAcceptCandidates = lexerAcceptCandidates /
      runtimePlan.lexer.states.length;
  }
  return {
    code: "WASM_PLAN_STATS",
    severity: "information",
    backend: "wasm",
    message: [
      "Wasm lexer/island planning statistics:",
      `rules: ${analyzed.reachableRules.size}`,
      `lexer states: ${runtimePlan.lexer.states.length}`,
      `lexer accept candidates: ${lexerAcceptCandidates}`,
      `lexer average accept candidates/state: ${
        averageAcceptCandidates.toFixed(2)
      }`,
      `lexer max accept candidates/state: ${lexerMaxAcceptCandidates}`,
      `lexer ambiguous accept states: ${lexerAmbiguousAcceptStates}`,
      `island states: ${islandStates}`,
      `island transitions: ${islandTransitions}`,
      `regex AST nodes: ${runtimePlan.analysisStats.regexAstNodes}`,
      `regex NFA states: ${runtimePlan.analysisStats.regexNfaStates}`,
      `regex DFA states: ${runtimePlan.analysisStats.regexDfaStates}`,
      `regex DFA transitions: ${runtimePlan.analysisStats.regexDfaTransitions}`,
      `overlap token pairs compared: ${runtimePlan.analysisStats.tokenOverlapPairsCompared}`,
      `overlap literal pairs compared: ${runtimePlan.analysisStats.literalOverlapPairsCompared}`,
      `shadowing analyses: ${runtimePlan.analysisStats.shadowingAnalyses}`,
      `grammar SCCs: ${runtimePlan.analysisStats.grammar.stronglyConnectedComponents}`,
      `nullable iterations: ${runtimePlan.analysisStats.grammar.nullableIterations}`,
      `productive iterations: ${runtimePlan.analysisStats.grammar.productiveIterations}`,
      `diagnostics emitted: ${runtimePlan.analysisStats.diagnosticsEmitted}`,
      `diagnostics suppressed: ${runtimePlan.analysisStats.diagnosticsSuppressed}`,
      `generated bytes: ${generatedBytes.total}`,
      `adapter/source bytes: ${generatedBytes.source}`,
      `core Wasm binary bytes: ${generatedBytes.coreBinary}`,
      `external plan binary bytes: ${generatedBytes.planBinary}`,
    ].join("\n"),
  };
}

function byteLength(source: string): number {
  const length = source.length;
  let bytes = 0;
  for (let index = 0; index < length; index += 1) {
    const code = source.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < length
    ) {
      const next = source.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function wasmOutputDirectory(options: WasmTargetOptions): string {
  if (options.directory !== undefined) return options.directory;
  return "wasm";
}

function isSafeRelativeDirectory(directory: string): boolean {
  if (
    directory.length === 0 ||
    directory.includes("\0") ||
    directory.includes("\\") ||
    directory.startsWith("/") ||
    /^[A-Za-z]:/.test(directory)
  ) {
    return false;
  }
  return directory.split("/").every((component) =>
    component !== "" && component !== "." && component !== ".."
  );
}

function isRuntimePlan(
  value: RuntimeLexerPlan | { diagnostics: readonly Diagnostic[] },
): value is RuntimeLexerPlan {
  return "lexer" in value;
}

function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((diagnostic) =>
    (diagnostic.severity ?? "error") === "error"
  );
}
