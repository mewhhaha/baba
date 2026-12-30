/**
 * Generated Wasm parser loader used by Baba generated bundles.
 *
 * @module
 */

import {
  parserPlanRuntimeMetadataVersion,
  validateCombinedWasmParserPlan,
  type ValidatedWasmParserPlan,
} from "./wasm_plan.ts";
import {
  decodeCompactPlanBinary,
  decodeCompactPlanBinaryExcludingKey,
  decodeCompactPlanBinarySelectingKey,
} from "./compact_plan_binary.ts";
import {
  PARSER_PLAN_FORMAT,
  PARSER_PLAN_SEMANTICS,
  PARSER_PLAN_VERSION,
} from "../targets/runtime/parser_plan_contract.ts";
import {
  PARSER_DIAGNOSTIC_CODE_AMBIGUOUS_PARSE as parserDiagnosticCodeAmbiguousParse,
  PARSER_DIAGNOSTIC_CODE_INPUT_TOO_LARGE as parserDiagnosticCodeInputTooLarge,
  PARSER_DIAGNOSTIC_CODE_INTERNAL_ERROR as parserDiagnosticCodeInternalError,
  PARSER_DIAGNOSTIC_CODE_PARSE_LEXICAL_ERROR
    as parserDiagnosticCodeParseLexicalError,
  PARSER_DIAGNOSTIC_CODE_PARSE_TRAILING_INPUT
    as parserDiagnosticCodeParseTrailingInput,
  PARSER_DIAGNOSTIC_CODE_PARSE_UNEXPECTED_TOKEN
    as parserDiagnosticCodeParseUnexpectedToken,
  PARSER_DIAGNOSTIC_CODE_TRACE_LIMIT as parserDiagnosticCodeTraceLimit,
  PARSER_DIAGNOSTIC_DETAIL_NONE as parserDiagnosticDetailKindNone,
  PARSER_DIAGNOSTIC_DETAIL_PARSER_STATE
    as parserDiagnosticDetailKindParserState,
} from "../targets/runtime/diagnostic_codes.ts";
import {
  runtimeImplementationFormat,
  runtimeImplementationHash,
  runtimeImplementationSemantics,
  runtimeImplementationVersion,
} from "../targets/runtime/implementation.ts";
import {
  compileStrictIslandParserProgramFromFrontendPlan,
  type StrictIslandParserProgram,
} from "./island_plan.ts";
import { decodeGpuFrontendPlanMetadata } from "./webgpu/frontend_plan.ts";
import {
  WASM_ABI_VERSION,
  WASM_CURSOR_CHILD_RECORD_I32_COUNT,
  WASM_CURSOR_FIELD_RECORD_I32_COUNT,
  WASM_CURSOR_RULE_RECORD_I32_COUNT,
  WASM_CURSOR_VALUE_RECORD_I32_COUNT,
  WASM_HOST_OWNERSHIP_CALLER_MANAGED,
  WASM_I32_BYTES,
  WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT,
  WASM_ISLAND_RESULT_CHILD_COUNT,
  WASM_ISLAND_RESULT_ERROR_RECORD,
  WASM_ISLAND_RESULT_ERROR_STATE,
  WASM_ISLAND_RESULT_FIELD_COUNT,
  WASM_ISLAND_RESULT_I32_COUNT,
  WASM_ISLAND_RESULT_REGION_COUNT,
  WASM_ISLAND_RESULT_ROOT_REF,
  WASM_ISLAND_RESULT_RULE_COUNT,
  WASM_ISLAND_RESULT_STRUCTURAL_COUNT,
  WASM_ISLAND_RESULT_TOKEN_COUNT,
  WASM_ISLAND_RESULT_VALUE_COUNT,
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
} from "../targets/runtime/wasm_abi.ts";

/** Supply Wasm bytes or an already compiled module. */
export type LocalWasmSource =
  | {
    readonly bytes: Uint8Array;
    readonly module?: never;
    readonly url?: never;
  }
  | {
    readonly bytes?: never;
    readonly module: WebAssembly.Module;
    readonly url?: never;
  };

/** Bytes of the matching `parser.plan` file. */
export type LocalPlanSource = {
  readonly plan: Uint8Array;
  readonly planUrl?: never;
};

/** Local engine and plan for `createParser`. */
export type ParserInstanceOptions = LocalWasmSource & LocalPlanSource;

/** Choose one engine and one plan, each local or by URL. */
export type AsyncParserInstanceOptions =
  & (LocalWasmSource | {
    readonly bytes?: never;
    readonly module?: never;
    readonly url: URL;
  })
  & (LocalPlanSource | { readonly plan?: never; readonly planUrl: URL });

/**
 * Reusable Wasm session. Only strict island plans support syntax checks and
 * cursors. Use a separate instance for concurrent calls.
 */
export interface ParserInstance<Root extends RuleCursor = RuleCursor> {
  /** Scan once and read tokens lazily. */
  lex(source: string, options?: LexOptions): LexTapeResult;
  /** Return a lazy root cursor or parse diagnostics. */
  parse(source: string, options?: ParseOptions): CursorParseResult<Root>;
  /**
   * Parse raw `lex_all` records in groups of four i32s (spec, start, end,
   * accepting state). Cover the full source including trivia and omit EOF.
   */
  parseRecords(
    source: string,
    records: Int32Array,
    options?: ParseOptions,
  ): CursorParseResult<Root>;
  /** Check syntax without building a cursor. */
  validate(source: string, options?: ParseOptions): ValidateParseResult;
  /** Track tokens across edits. */
  createDocument(
    source: string,
    options: LexDocumentOptions,
  ): IncrementalLexDocument;
  /** Maintain syntax diagnostics across edits. */
  createDocument(
    source: string,
    options: ValidateDocumentOptions,
  ): IncrementalValidateDocument;
  /** Maintain a cursor across edits. */
  createDocument(
    source: string,
    options: ParseDocumentOptions,
  ): IncrementalParseDocument<Root>;
  /** Clear lexer state and retain the plan. */
  reset(): void;
  /** Close the session and its documents. Returned results stay usable. */
  dispose(): void;
}

/**
 * One UTF-16 replacement in the pre-edit snapshot. Sort each batch by start.
 * Edits cannot overlap or share an insertion point.
 */
export interface TextEdit {
  /** First offset to replace. */
  readonly start: number;
  /** Exclusive end. Set equal to `start` to insert. */
  readonly oldEnd: number;
  /** Replacement text. Use `""` to delete. */
  readonly newText: string;
}

/** Immutable text retained across later edits. */
export interface SourceSnapshot {
  /** Document revision, starting at zero. */
  readonly version: number;
  /** Number of UTF-16 code units. */
  readonly length: number;
  /** Read `[start, end)`. Both offsets must be in bounds. */
  slice(start?: number, end?: number): string;
  /** Materialize the full source. */
  text(): string;
}

/** Track lexical changes only. */
export interface LexDocumentOptions {
  /** Keep tokens and lexer diagnostics. */
  readonly goal: "lex";
  /** Override the plan default for skipped tokens. */
  readonly trivia?: "preserve" | "discard";
}

/** Check syntax after each edit batch. */
export interface ValidateDocumentOptions {
  /** Track validity without cursors. */
  readonly goal: "validate";
  /** Override the plan default for skipped tokens. */
  readonly trivia?: "preserve" | "discard";
  /** Positive action budget, default 1,000,000. */
  readonly maxParserActions?: number;
}

/** Maintain syntax cursors across edits. */
export interface ParseDocumentOptions {
  /** Track syntax and cursor state. */
  readonly goal: "parse";
  /** Override the plan default for skipped tokens. */
  readonly trivia?: "preserve" | "discard";
  /** Positive action budget, default 1,000,000. */
  readonly maxParserActions?: number;
}

/** One edit in the old and new UTF-16 coordinates. */
export interface SourceChange {
  /** Replaced span before the batch. */
  readonly oldRange: Span;
  /** Inserted span after the batch. */
  readonly newRange: Span;
}

/** Raw lexer work, including trivia. */
export interface IncrementalLexWork {
  /** Rescanned source including lookahead. */
  readonly relexedRange: Span;
  /** Width of the rescanned range. */
  readonly scannedCodeUnits: number;
  /** New raw token records. */
  readonly createdTokens: number;
  /** Records kept from the prior revision. */
  readonly reusedTokens: number;
}

/** Parser work for one edit batch. */
export interface IncrementalParserWork {
  /** New source ranges analyzed, empty on reuse. */
  readonly reparsedRanges: readonly Span[];
  /**
   * Raw token records submitted to fresh analysis, excluding cursor
   * rebuilding.
   */
  readonly parserActions: number;
  /** Structural reuse attempts. */
  readonly reuseChecks: number;
  /** Always zero for strict islands. */
  readonly reusedCheckpoints: number;
  /** Always zero for strict islands. */
  readonly createdCheckpoints: number;
}

/** Lexer work and ranges for one edit batch. */
export interface IncrementalLexUpdate {
  /** Tokens only. */
  readonly goal: "lex";
  /** Revision after the batch. */
  readonly version: number;
  /** One range pair per edit. */
  readonly changes: readonly SourceChange[];
  /** Lexer work for this batch. */
  readonly lexer: IncrementalLexWork;
}

/** Validation work and ranges for one edit batch. */
export interface IncrementalValidateUpdate {
  /** Syntax checks only. */
  readonly goal: "validate";
  /** Revision after the batch. */
  readonly version: number;
  /** One range pair per edit. */
  readonly changes: readonly SourceChange[];
  /** Lexer work for this batch. */
  readonly lexer: IncrementalLexWork;
  /** Syntax analysis counters. */
  readonly parser: IncrementalParserWork;
}

/** Cursor analysis and ranges for one edit batch. */
export interface IncrementalParseUpdate {
  /** Syntax checks and cursors. */
  readonly goal: "parse";
  /** Revision after the batch. */
  readonly version: number;
  /** One range pair per edit. */
  readonly changes: readonly SourceChange[];
  /** Lexer work for this batch. */
  readonly lexer: IncrementalLexWork;
  /** Syntax analysis counters. */
  readonly parser: IncrementalParserWork;
}

/** Lexer output tied to a single revision. */
export interface IncrementalLexResult {
  /** Revision scanned. */
  readonly version: number;
  /** Source for all reported spans. */
  readonly snapshot: SourceSnapshot;
  /** Lazy tokens including EOF. */
  readonly tokenTape: TokenTape;
  /** Lexer errors in source order. */
  readonly diagnostics: readonly LexDiagnostic[];
}

/** Snapshot and validation status for one revision. */
export type IncrementalValidateResult =
  | {
    readonly ok: true;
    readonly version: number;
    readonly snapshot: SourceSnapshot;
    readonly diagnostics: readonly [];
  }
  | {
    readonly ok: false;
    readonly version: number;
    readonly snapshot: SourceSnapshot;
    readonly diagnostics: readonly ParseDiagnostic[];
  };

/** Snapshot and root cursor, or diagnostics if parsing failed. */
export type IncrementalParseResult<Root extends RuleCursor = RuleCursor> =
  | {
    readonly ok: true;
    readonly version: number;
    readonly snapshot: SourceSnapshot;
    readonly cursor: Root;
    readonly diagnostics: readonly [];
  }
  | {
    readonly ok: false;
    readonly version: number;
    readonly snapshot: SourceSnapshot;
    readonly cursor: null;
    readonly diagnostics: readonly ParseDiagnostic[];
  };

/** Editable token stream. */
export interface IncrementalLexDocument {
  /** Lexing only. */
  readonly goal: "lex";
  /** Current revision, initially zero. */
  readonly version: number;
  /** Current immutable source. */
  readonly snapshot: SourceSnapshot;
  /** Read the current token tape. */
  lex(): IncrementalLexResult;
  /** Apply sorted, disjoint edits to this revision. */
  applyEdits(edits: readonly TextEdit[]): IncrementalLexUpdate;
  /** Close the document. Prior results remain usable. */
  dispose(): void;
}

/** Editable input with syntax checks. */
export interface IncrementalValidateDocument {
  /** Syntax validation. */
  readonly goal: "validate";
  /** Current revision, initially zero. */
  readonly version: number;
  /** Current immutable source. */
  readonly snapshot: SourceSnapshot;
  /** Read the current token tape. */
  lex(): IncrementalLexResult;
  /** Read the current syntax check. */
  validate(): IncrementalValidateResult;
  /** Apply sorted, disjoint edits to this revision. */
  applyEdits(edits: readonly TextEdit[]): IncrementalValidateUpdate;
  /** Close the document. Prior results remain usable. */
  dispose(): void;
}

/** Editable input with cursor access. */
export interface IncrementalParseDocument<
  Root extends RuleCursor = RuleCursor,
> {
  /** Cursor parsing. */
  readonly goal: "parse";
  /** Current revision, initially zero. */
  readonly version: number;
  /** Current immutable source. */
  readonly snapshot: SourceSnapshot;
  /** Read the current token tape. */
  lex(): IncrementalLexResult;
  /** Read the current syntax check. */
  validate(): IncrementalValidateResult;
  /** Read the current cursor result. */
  parse(): IncrementalParseResult<Root>;
  /** Apply sorted, disjoint edits to this revision. */
  applyEdits(edits: readonly TextEdit[]): IncrementalParseUpdate;
  /** Close the document. Prior results remain usable. */
  dispose(): void;
}

/** Token visibility controls. */
export interface LexOptions {
  /** Keep trivia. Defaults to the plan policy. */
  readonly preserveTrivia?: boolean;
}

/** Cursor and validation limits. */
export interface ParseOptions extends LexOptions {
  /**
   * Positive integer action budget. Defaults to 1,000,000 and caps at
   * 2,147,483,647.
   */
  readonly maxParserActions?: number;
}

/** Half-open range in UTF-16 units or token indices. */
export interface Span {
  /** Inclusive start. */
  readonly start: number;
  /** Exclusive end. */
  readonly end: number;
}

/** Named terminal used by the parser. */
export interface MainNamedToken {
  /** Use `kind` to identify the terminal. */
  readonly type: "named";
  /** Grammar token name. */
  readonly kind: string;
  /** Matched source text. */
  readonly text: string;
  /** UTF-16 source range. */
  readonly span: Span;
  /** Visible to the parser. */
  readonly channel: "main";
}

/** Skipped text retained on request. */
export interface TriviaToken {
  /** Use `kind` to identify the skipped token. */
  readonly type: "named";
  /** Grammar token name. */
  readonly kind: string;
  /** Matched source text. */
  readonly text: string;
  /** UTF-16 source range. */
  readonly span: Span;
  /** Ignored by the parser. */
  readonly channel: "trivia";
}

/** A fixed string from the grammar. */
export interface LiteralToken {
  /** A terminal identified by its text. */
  readonly type: "literal";
  /** Literal value without grammar quotes. */
  readonly literal: string;
  /** Matched source text. */
  readonly text: string;
  /** UTF-16 source range. */
  readonly span: Span;
  /** Visible to the parser. */
  readonly channel: "main";
}

/** Source the lexer could not match. */
export interface ErrorToken {
  /** Failed match. */
  readonly type: "error";
  /** Unmatched text. */
  readonly text: string;
  /** UTF-16 source range. */
  readonly span: Span;
  /** Kept even when trivia is discarded. */
  readonly channel: "error";
}

/** Synthetic end marker. */
export interface EofToken {
  /** Marks the end of the token tape. */
  readonly type: "eof";
  /** Always empty. */
  readonly text: "";
  /** Zero-width range at source end. */
  readonly span: Span;
  /** Always present on the main channel. */
  readonly channel: "main";
}

/** One token on the visible tape. */
export type Token =
  | MainNamedToken
  | TriviaToken
  | LiteralToken
  | ErrorToken
  | EofToken;

/** Lexing or input capacity failure. */
export interface LexDiagnostic {
  /** Machine-readable failure kind. */
  readonly code: "LEX_UNEXPECTED_CHARACTER" | "PARSER_INPUT_TOO_LARGE";
  /** Human-readable explanation. */
  readonly message: string;
  /** Affected UTF-16 range. */
  readonly span: Span;
}

/** A failed parse or syntax check. */
export interface ParseDiagnostic {
  /** Machine-readable failure kind. */
  readonly code:
    | "PARSE_LEXICAL_ERROR"
    | "PARSE_UNEXPECTED_TOKEN"
    | "PARSE_TRAILING_INPUT"
    | "PARSER_TRACE_LIMIT"
    | "PARSER_AMBIGUOUS_PARSE"
    | "PARSER_INTERNAL_ERROR"
    | "PARSER_INPUT_TOO_LARGE";
  /** Human-readable explanation. */
  readonly message: string;
  /** Affected UTF-16 range. */
  readonly span: Span;
  /** Numeric code in abi.json. */
  readonly runtimeCode: number;
  /** Payload interpreted by runtimeDetailKind. */
  readonly runtimeDetail: number;
  /** Payload interpretation. */
  readonly runtimeDetailKind: "none" | "parser-state";
  /** ABI identifier for the payload kind. */
  readonly runtimeDetailKindId: number;
  /** Acceptable terminals, when known. */
  readonly expected?: readonly string[];
  /** Observed token or EOF, when known. */
  readonly found?: string;
}

/** A terminal in the syntax tree. */
export interface TokenCursor {
  /** Leaf cursor. */
  readonly type: "token";
  /** Named token or fixed literal. */
  readonly tokenType: "named" | "literal";
  /** Token name or literal spelling. */
  readonly kind: string;
  /** Matched source text. */
  readonly text: string;
  /** UTF-16 source range. */
  readonly span: Span;
  /** Index after applying the trivia policy. */
  readonly tokenIndex: number;
}

/** A field can contain cursors, repeated values or an absent item. */
export type CursorFieldValue =
  | RuleCursor
  | TokenCursor
  | readonly CursorFieldValue[]
  | null;

/** A lazy view of one grammar rule. */
export interface RuleCursor {
  /** Nonterminal cursor. */
  readonly type: "rule";
  /** Grammar rule name. */
  readonly name: string;
  /** UTF-16 source range. */
  readonly span: Span;
  /** Half-open range of token indices. */
  readonly tokenRange: Span;
  /** Number of direct children. */
  readonly childCount: number;
  /** Read one child by zero-based index. */
  child(index: number): SyntaxCursor | undefined;
  /** Read all direct children in source order. */
  children(): readonly SyntaxCursor[];
  /** Read a binding. Unknown fields return `undefined`. */
  field(name: string): CursorFieldValue | undefined;
  /** Wrap single values and return `[]` for absent fields. */
  fieldArray(name: string): readonly CursorFieldValue[];
}

/** One rule or token in a parsed tree. */
export type SyntaxCursor = RuleCursor | TokenCursor;

/**
 * A root cursor on success or diagnostics on failure. Standalone parses retain
 * the input string. The document parser uses snapshots.
 */
export type CursorParseResult<
  Root extends RuleCursor = RuleCursor,
  Source extends string | SourceSnapshot = string,
> =
  | {
    readonly ok: true;
    readonly cursor: Root;
    readonly source: Source;
    readonly diagnostics: readonly [];
  }
  | {
    readonly ok: false;
    readonly cursor: null;
    readonly source: Source;
    readonly diagnostics: readonly ParseDiagnostic[];
  };

/** Syntax check with the original input. */
export type ValidateParseResult =
  | {
    readonly ok: true;
    readonly source: string;
    readonly diagnostics: readonly [];
  }
  | {
    readonly ok: false;
    readonly source: string;
    readonly diagnostics: readonly ParseDiagnostic[];
  };

/** Indexed tokens materialized on demand. */
export interface TokenTape {
  /** Token count including EOF. */
  readonly length: number;
  /** Read by zero-based index or get `undefined` outside the tape. */
  token(index: number): Token | undefined;
}

/** Lexer output over one input string. */
export interface LexTapeResult {
  /** Original input. */
  readonly source: string;
  /** Tokens under the chosen trivia policy. */
  readonly tokenTape: TokenTape;
  /** Lexical and capacity errors. */
  readonly diagnostics: readonly LexDiagnostic[];
}

interface ExternalParserWasmExports {
  memory: WebAssembly.Memory;
  lex_incremental(
    sourcePtr: number,
    sourceLength: number,
    start: number,
    minimumEnd: number,
    tokenPtr: number,
    tokenCapacity: number,
    memoPtr: number,
    memoCapacity: number,
  ): number;
  lex_all(
    sourcePtr: number,
    sourceLength: number,
    mode: number,
    tokenPtr: number,
    tokenCapacity: number,
    memoPtr: number,
    memoCapacity: number,
  ): number;
  lex_memo_i32_per_position(): number;
  analyze_island_records(
    tokenPtr: number,
    rawTokenCount: number,
    maxParserActions: number,
    resultPtr: number,
  ): number;
  materialize_island_records(
    sourceLength: number,
    tokenPtr: number,
    rawTokenCount: number,
    preserveTrivia: number,
    rulePtr: number,
    ruleCapacity: number,
    childPtr: number,
    childCapacity: number,
    fieldPtr: number,
    fieldCapacity: number,
    valuePtr: number,
    valueCapacity: number,
    resultPtr: number,
  ): number;
  island_result_i32_count(): number;
  incremental_token_record_i32_count(): number;
  load_plan(planPtr: number, planLength: number): number;
  abi_version(): number;
  plan_version(): number;
  semantics_version(): number;
  reset(): void;
  plan_buffer_base(): number;
  input_base(): number;
  max_pages(): number;
  source_encoding(): number;
  span_unit(): number;
  lex_result_i32_count(): number;
  token_record_i32_count(): number;
  host_ownership_model(): number;
  result_lifetime_model(): number;
}

// Documents share the parser's lifetime without keeping a registry of every
// document. Dropping the exports releases the arena and invalidates all users.
interface ExternalWasmSession {
  wasm: ExternalParserWasmExports | undefined;
  source: string | ExternalSourceSnapshot | undefined;
}

export {
  PARSER_PLAN_FORMAT as parserPlanFormat,
  PARSER_PLAN_SEMANTICS as parserPlanSemantics,
  PARSER_PLAN_VERSION as parserPlanVersion,
  parserDiagnosticCodeAmbiguousParse,
  parserDiagnosticCodeInternalError,
  parserDiagnosticCodeParseLexicalError,
  parserDiagnosticCodeParseTrailingInput,
  parserDiagnosticCodeParseUnexpectedToken,
  parserDiagnosticCodeTraceLimit,
  parserDiagnosticDetailKindNone,
  parserDiagnosticDetailKindParserState,
  parserPlanRuntimeMetadataVersion,
  runtimeImplementationFormat,
  runtimeImplementationHash,
  runtimeImplementationSemantics,
  runtimeImplementationVersion,
  runtimeImplementationVersion as wasmSemanticsVersion,
  WASM_ABI_VERSION as wasmAbiVersion,
  WASM_HOST_OWNERSHIP_CALLER_MANAGED as wasmHostOwnershipModel,
  WASM_LEX_RESULT_I32_COUNT as wasmLexResultI32Count,
  WASM_MAX_PAGES as wasmMaxPages,
  WASM_RESULT_LIFETIME_CALLER_BUFFER as wasmResultLifetimeModel,
  WASM_SOURCE_ENCODING_UTF16 as wasmSourceEncoding,
  WASM_SPAN_UNIT_UTF16 as wasmSpanUnit,
  WASM_TARGET_KIND as wasmTargetKind,
  WASM_TOKEN_RECORD_I32_COUNT as wasmTokenRecordI32Count,
};

/** Load a local engine and its matching `parser.plan`. */
export function createParser<Root extends RuleCursor = RuleCursor>(
  options: ParserInstanceOptions,
): ParserInstance<Root> {
  if (options === undefined || options === null) {
    throw new Error("Wasm parser creation requires an options object.");
  }
  const { bytes, module, plan } = options;
  if (plan === undefined) {
    throw new Error("Wasm parser creation requires parser plan bytes.");
  }
  const hasBytes = bytes !== undefined;
  const hasModule = module !== undefined;
  if (hasBytes === hasModule) {
    throw new Error(
      `Wasm parser creation requires exactly one of bytes or module; received bytes=${hasBytes}, module=${hasModule}.`,
    );
  }
  const planBytes = new Uint8Array(plan);
  const validated = validateCombinedWasmParserPlan(planBytes);
  let compiled: WebAssembly.Module;
  if (module !== undefined) {
    compiled = module;
  } else {
    // WebAssembly.Module copies its input. Only shared memory needs staging.
    if (bytes.buffer instanceof ArrayBuffer) {
      compiled = new WebAssembly.Module(
        new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      );
    } else {
      compiled = new WebAssembly.Module(new Uint8Array(bytes));
    }
  }
  const instance = new WebAssembly.Instance(compiled, {});
  const wasm = instance.exports as unknown as ExternalParserWasmExports;
  validateStaticExternalWasmAbi(wasm);
  const planPtr = loadExternalWasmPlan(
    wasm,
    planBytes,
    validated.coreByteLength,
  );
  const inputBase = validateLoadedExternalWasmAbi(
    wasm,
    validated.parserPlanVersion,
    planPtr,
    validated.coreByteLength,
  );
  return new ExternalWasmParserInstance(
    planBytes,
    validated,
    wasm,
    inputBase,
  );
}

/** Load a parser, fetching any URL assets in parallel. */
export async function createParserAsync<Root extends RuleCursor = RuleCursor>(
  options: AsyncParserInstanceOptions,
): Promise<ParserInstance<Root>> {
  if (options === undefined || options === null) {
    throw new Error("Wasm parser async creation requires an options object.");
  }
  const { bytes, module, url, plan, planUrl } = options;
  const hasBytes = bytes !== undefined;
  const hasModule = module !== undefined;
  const hasUrl = url !== undefined;
  const wasmSourceCount = Number(hasBytes) + Number(hasModule) + Number(hasUrl);
  if (wasmSourceCount !== 1) {
    throw new Error(
      `Wasm parser async creation requires exactly one of bytes, module, or url; received bytes=${hasBytes}, module=${hasModule}, url=${hasUrl}.`,
    );
  }
  const hasPlan = plan !== undefined;
  const hasPlanUrl = planUrl !== undefined;
  if (hasPlan === hasPlanUrl) {
    throw new Error(
      `Wasm parser async creation requires exactly one of plan or planUrl; received plan=${hasPlan}, planUrl=${hasPlanUrl}.`,
    );
  }
  if (url !== undefined && planUrl !== undefined) {
    const controller = new AbortController();
    try {
      const [bytes, plan] = await Promise.all([
        fetchParserAsset(url, "module", controller.signal),
        fetchParserAsset(planUrl, "plan", controller.signal),
      ]);
      return createParser<Root>({ bytes, plan });
    } catch (error) {
      controller.abort();
      throw error;
    }
  }
  let loadedPlan = plan;
  if (planUrl !== undefined) {
    loadedPlan = await fetchParserAsset(planUrl, "plan");
  }
  if (loadedPlan === undefined) {
    throw new Error("Wasm parser async plan source disappeared.");
  }
  if (module !== undefined) {
    return createParser<Root>({ module, plan: loadedPlan });
  }
  if (bytes !== undefined) {
    return createParser<Root>({ bytes, plan: loadedPlan });
  }
  return createParser<Root>({
    bytes: await fetchParserAsset(url, "module"),
    plan: loadedPlan,
  });
}

async function fetchParserAsset(
  url: URL,
  asset: "module" | "plan",
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `Failed to load Wasm parser ${asset} from ${url.href}: HTTP ${response.status}.`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

function assertExternalSource(
  source: unknown,
  owner = "Wasm parser",
): asserts source is string {
  if (typeof source !== "string") {
    throw new TypeError(
      `${owner} source must be a string, got '${typeof source}'.`,
    );
  }
}

class ExternalWasmParserInstance<Root extends RuleCursor = RuleCursor>
  implements ParserInstance<Root> {
  #metadata: ExternalRuntimeMetadata | undefined;
  readonly #session: ExternalWasmSession;
  #islandLoaded = false;
  #islandProgram: StrictIslandParserProgram | undefined;
  #islandUnavailableReason: string | undefined;

  readonly parse: ParserInstance<Root>["parse"];

  constructor(
    private readonly planBytes: Uint8Array,
    private readonly validatedPlan: ValidatedWasmParserPlan,
    wasm: ExternalParserWasmExports,
    private readonly inputBase: number,
  ) {
    this.#session = { wasm, source: undefined };
    this.parse = ((source: string, options?: ParseOptions) => {
      const wasm = this.#requireWasm();
      assertExternalSource(source);
      const { metadata, islandProgram } = this.#loadMetadataAndIsland();
      return parseExternalIsland<Root>(
        metadata,
        islandProgram,
        wasm,
        this.inputBase,
        this.#session,
        source,
        options,
      );
    }) as ParserInstance<Root>["parse"];
  }

  lex(source: string, options?: LexOptions): LexTapeResult {
    const wasm = this.#requireWasm();
    assertExternalSource(source);
    return lexExternalWasmTape(
      this.#loadMetadata(),
      wasm,
      this.inputBase,
      this.#session,
      source,
      options,
    );
  }

  validate(source: string, options?: ParseOptions): ValidateParseResult {
    const wasm = this.#requireWasm();
    assertExternalSource(source);
    const { metadata, islandProgram } = this.#loadMetadataAndIsland();
    return validateExternalIsland(
      metadata,
      islandProgram,
      wasm,
      this.inputBase,
      this.#session,
      source,
      options,
    );
  }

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
  ): IncrementalParseDocument<Root>;
  createDocument(
    source: string,
    options:
      | LexDocumentOptions
      | ValidateDocumentOptions
      | ParseDocumentOptions,
  ):
    | IncrementalLexDocument
    | IncrementalValidateDocument
    | IncrementalParseDocument<Root> {
    const wasm = this.#requireWasm();
    const document = new ExternalIncrementalDocument<Root>(
      this.#loadMetadata(),
      () => this.#loadIslandProgram(),
      wasm,
      this.inputBase,
      this.#session,
      source,
      options,
    );
    if (document.goal === "lex") {
      return document as unknown as IncrementalLexDocument;
    }
    if (document.goal === "validate") {
      return document as unknown as IncrementalValidateDocument;
    }
    return document as unknown as IncrementalParseDocument<Root>;
  }

  parseRecords(
    source: string,
    records: Int32Array,
    options?: ParseOptions,
  ): CursorParseResult<Root> {
    const wasm = this.#requireWasm();
    assertExternalSource(source);
    const metadata = this.#loadMetadata();
    if (!(records instanceof Int32Array)) {
      throw new TypeError(
        "Wasm parser external lexer records must be an Int32Array.",
      );
    }
    if (records.length % WASM_TOKEN_RECORD_I32_COUNT !== 0) {
      throw new Error(
        `Wasm parser external lexer record length ${records.length} is not divisible by ${WASM_TOKEN_RECORD_I32_COUNT}.`,
      );
    }

    let expectedStart = 0;
    const recordCount = records.length / WASM_TOKEN_RECORD_I32_COUNT;
    for (let index = 0; index < recordCount; index++) {
      const base = index * WASM_TOKEN_RECORD_I32_COUNT;
      const specIndex = records[base];
      const start = records[base + 1];
      const end = records[base + 2];
      const acceptingState = records[base + 3];
      if (
        specIndex === undefined || start === undefined || end === undefined ||
        acceptingState === undefined
      ) {
        throw new Error(
          `Wasm parser external lexer record ${index} is incomplete.`,
        );
      }
      if (start !== expectedStart) {
        throw new Error(
          `Wasm parser external lexer record ${index} starts at ${start}, expected ${expectedStart}.`,
        );
      }
      if (end <= start || end > source.length) {
        throw new Error(
          `Wasm parser external lexer record ${index} has span [${start}, ${end}) outside source length ${source.length}.`,
        );
      }
      if (specIndex < -1 || specIndex >= metadata.specs.length) {
        throw new Error(
          `Wasm parser external lexer record ${index} has unknown spec ${specIndex}.`,
        );
      }
      if (specIndex < 0) {
        if (acceptingState !== -1) {
          throw new Error(
            `Wasm parser external lexer error record ${index} has accepting state ${acceptingState}, expected -1.`,
          );
        }
      } else {
        const candidates = metadata.acceptCandidatesByState[acceptingState];
        if (candidates === undefined) {
          throw new Error(
            `Wasm parser external lexer record ${index} has unknown accepting state ${acceptingState}.`,
          );
        }
        if (!candidates.includes(specIndex)) {
          throw new Error(
            `Wasm parser external lexer record ${index} spec ${specIndex} is not accepted by state ${acceptingState}.`,
          );
        }
      }
      expectedStart = end;
    }
    if (expectedStart !== source.length) {
      throw new Error(
        `Wasm parser external lexer records end at ${expectedStart}, expected source length ${source.length}.`,
      );
    }
    let ownedRecords = records;
    if (records.buffer === wasm.memory.buffer) {
      // Source writes can overlap the caller's records, and memory growth can
      // detach them before upload. Other host-owned buffers need no staging.
      ownedRecords = records.slice();
    }
    return parseExternalIsland<Root>(
      metadata,
      this.#requireIslandProgram(),
      wasm,
      this.inputBase,
      this.#session,
      source,
      options,
      ownedRecords,
    );
  }

  reset(): void {
    const wasm = this.#requireWasm();
    this.#session.source = undefined;
    wasm.reset();
  }

  dispose(): void {
    this.#session.wasm = undefined;
    this.#session.source = undefined;
    this.#metadata = undefined;
    this.#islandProgram = undefined;
  }

  // The benchmark needs the page count, without exposing mutable Wasm exports.
  get memoryPages(): number {
    return this.#requireWasm().memory.buffer.byteLength / WASM_PAGE_BYTES;
  }

  #requireWasm(): ExternalParserWasmExports {
    const wasm = this.#session.wasm;
    if (wasm === undefined) {
      throw new Error("Wasm parser instance is disposed.");
    }
    return wasm;
  }

  #loadMetadataAndIsland(): {
    readonly metadata: ExternalRuntimeMetadata;
    readonly islandProgram: StrictIslandParserProgram;
  } {
    if (this.#metadata === undefined && !this.#islandLoaded) {
      const compact = decodeCompactPlanBinary(
        this.planBytes.subarray(
          this.validatedPlan.runtimeMetadataOffset,
          this.validatedPlan.runtimeMetadataOffset +
            this.validatedPlan.runtimeMetadataLength,
        ),
      );
      const metadata = decodeExternalRuntimeMetadata(
        compact,
        this.validatedPlan,
      );
      this.#metadata = metadata;
      this.#initIslandFromCompact(compact);
    }
    return {
      metadata: this.#loadMetadata(),
      islandProgram: this.#requireIslandProgram(),
    };
  }

  #initIslandFromCompact(compact: unknown): void {
    this.#islandLoaded = true;
    try {
      this.#islandProgram = compileStrictIslandParserProgramFromFrontendPlan(
        this.planBytes,
        decodeGpuFrontendPlanMetadata(compact),
      );
    } catch (error) {
      if (error instanceof Error) {
        this.#islandUnavailableReason = error.message;
      } else {
        this.#islandUnavailableReason = String(error);
      }
    }
  }

  #loadIslandProgram(): StrictIslandParserProgram | undefined {
    if (this.#islandLoaded) {
      return this.#islandProgram;
    }
    const compact = decodeCompactPlanBinarySelectingKey(
      this.planBytes.subarray(
        this.validatedPlan.runtimeMetadataOffset,
        this.validatedPlan.runtimeMetadataOffset +
          this.validatedPlan.runtimeMetadataLength,
      ),
      "g",
    );
    this.#initIslandFromCompact(compact);
    return this.#islandProgram;
  }

  #requireIslandProgram(): StrictIslandParserProgram {
    const program = this.#loadIslandProgram();
    if (program !== undefined) {
      return program;
    }
    let reason = "the plan has no strict GPU frontend metadata";
    if (this.#islandUnavailableReason !== undefined) {
      reason = this.#islandUnavailableReason;
    }
    throw new Error(`Wasm parsing is unavailable: ${reason}`);
  }

  #loadMetadata(): ExternalRuntimeMetadata {
    if (this.#metadata !== undefined) {
      return this.#metadata;
    }
    const decoded = decodeCompactPlanBinaryExcludingKey(
      this.planBytes.subarray(
        this.validatedPlan.runtimeMetadataOffset,
        this.validatedPlan.runtimeMetadataOffset +
          this.validatedPlan.runtimeMetadataLength,
      ),
      "g",
    );
    const metadata = decodeExternalRuntimeMetadata(
      decoded,
      this.validatedPlan,
    );
    this.#metadata = metadata;
    return metadata;
  }
}

interface ExternalRuntimeMetadata {
  readonly defaultPreserveTrivia: boolean;
  readonly specs: readonly ExternalLexerSpec[];
  /** 1 when the lexer spec at that index produces a trivia-channel token. */
  readonly specIsTrivia: Uint8Array;
  readonly hasTrivia: boolean;
  readonly acceptCandidatesByState: readonly (readonly number[])[];
  readonly terminalDisplays: readonly string[];
  readonly ruleNames: readonly string[];
  readonly fieldSchemas:
    readonly (Readonly<Record<string, ExternalFieldConfig>> | undefined)[];
}

type ExternalLexerSpec = ExternalNamedToken | ExternalLiteralToken;

interface ExternalNamedToken {
  readonly type: "named";
  readonly name: string;
  readonly channel: "main" | "trivia";
}

interface ExternalLiteralToken {
  readonly type: "literal";
  readonly value: string;
}

interface ExternalFieldConfig {
  readonly id: number;
  readonly array: boolean;
  readonly nullable: boolean;
  readonly valueArray: boolean;
}

function decodeExternalRuntimeMetadata(
  decoded: unknown,
  validated: ValidatedWasmParserPlan,
): ExternalRuntimeMetadata {
  const compact = expectRecord(decoded, "compact runtime metadata");
  const identity = expectArray(compact.m, "runtime identity metadata");
  const metadataVersion = expectNumber(
    identity[0],
    "runtime metadata version",
  );
  if (metadataVersion !== parserPlanRuntimeMetadataVersion) {
    throw new Error(
      `Unsupported Wasm parser plan runtime metadata version ${metadataVersion}. Regenerate the parser plan with the current Baba release.`,
    );
  }
  const parserPlanFormat = expectString(identity[1], "parser plan format");
  const parserPlanVersion = expectNumber(identity[2], "parser plan version");
  const parserPlanSemantics = expectString(
    identity[3],
    "parser plan semantics",
  );
  if (
    parserPlanFormat !== PARSER_PLAN_FORMAT ||
    parserPlanVersion !== validated.parserPlanVersion ||
    parserPlanSemantics !== PARSER_PLAN_SEMANTICS
  ) {
    throw new Error(
      `Wasm parser plan identity ${parserPlanFormat}/${parserPlanVersion}/${parserPlanSemantics} does not match ${PARSER_PLAN_FORMAT}/${validated.parserPlanVersion}/${PARSER_PLAN_SEMANTICS}.`,
    );
  }
  const runtimeFormat = expectString(
    identity[4],
    "runtime implementation format",
  );
  const runtimeVersion = expectNumber(
    identity[5],
    "runtime implementation version",
  );
  const runtimeSemantics = expectString(
    identity[6],
    "runtime implementation semantics",
  );
  const runtimeHash = expectString(identity[7], "runtime implementation hash");
  if (
    runtimeFormat !== runtimeImplementationFormat ||
    runtimeVersion !== runtimeImplementationVersion ||
    runtimeSemantics !== runtimeImplementationSemantics ||
    runtimeHash !== runtimeImplementationHash
  ) {
    throw new Error(
      `Wasm parser plan runtime identity ${runtimeFormat}/${runtimeVersion}/${runtimeSemantics}/${runtimeHash} does not match loader identity ${runtimeImplementationFormat}/${runtimeImplementationVersion}/${runtimeImplementationSemantics}/${runtimeImplementationHash}.`,
    );
  }

  const policy = expectArray(compact.p, "runtime policy metadata");
  const defaultPreserveTrivia = expectBoolean(
    policy[0],
    "default preserve-trivia policy",
  );
  const ruleNames = expectArray(compact.r, "rule-name metadata").map(
    (value, index) => expectString(value, `rule name ${index}`),
  );
  const namedById = new Map<number, ExternalNamedToken>();
  for (const value of expectArray(compact.n, "named-token metadata")) {
    const row = expectArray(value, "named-token metadata row");
    const id = expectNumber(row[0], "named token id");
    const name = expectString(row[1], `named token ${id} name`);
    const trivia = expectBoolean(row[2], `named token ${id} trivia flag`);
    let channel: ExternalNamedToken["channel"] = "main";
    if (trivia) {
      channel = "trivia";
    }
    namedById.set(id, { type: "named", name, channel });
  }
  const literalById = new Map<number, ExternalLiteralToken>();
  for (const value of expectArray(compact.i, "literal-token metadata")) {
    const row = expectArray(value, "literal-token metadata row");
    const id = expectNumber(row[0], "literal token id");
    const literal = expectString(row[1], `literal token ${id} value`);
    literalById.set(id, { type: "literal", value: literal });
  }

  const lexer = expectArray(compact.l, "lexer metadata");
  const specs: ExternalLexerSpec[] = [];
  for (const value of expectArray(lexer[0], "lexer specifications")) {
    const row = expectArray(value, "lexer specification row");
    const kind = expectNumber(row[0], "lexer specification kind");
    const id = expectNumber(row[1], "lexer specification id");
    if (kind === 0) {
      const named = namedById.get(id);
      if (named === undefined) {
        throw new Error(`Lexer specification references named token ${id}.`);
      }
      specs.push(named);
      continue;
    }
    if (kind === 1) {
      const literal = literalById.get(id);
      if (literal === undefined) {
        throw new Error(`Lexer specification references literal token ${id}.`);
      }
      specs.push(literal);
      continue;
    }
    throw new Error(`Unsupported lexer specification kind ${kind}.`);
  }
  const specIsTrivia = new Uint8Array(specs.length);
  for (let specIndex = 0; specIndex < specs.length; specIndex++) {
    const spec = specs[specIndex];
    if (spec === undefined) {
      throw new Error(`Lexer specification ${specIndex} is missing.`);
    }
    if (spec.type !== "named") {
      continue;
    }
    if (spec.channel === "trivia") {
      specIsTrivia[specIndex] = 1;
    }
  }
  const acceptCandidatesByState = expectArray(
    lexer[1],
    "lexer accept candidates",
  ).map((value, state) => {
    return expectArray(value, `lexer accept candidates for state ${state}`).map(
      (candidate, index) => {
        return expectNumber(
          candidate,
          `lexer accept candidate ${index} for state ${state}`,
        );
      },
    );
  });

  const terminalDisplays: string[] = [];
  let eofTerminal = -1;
  for (const value of expectArray(compact.d, "terminal metadata")) {
    const row = expectArray(value, "terminal metadata row");
    const terminal = expectNumber(row[0], "terminal id");
    const kind = expectNumber(row[1], `terminal ${terminal} kind`);
    const display = expectString(row[2], `terminal ${terminal} display`);
    expectNumber(
      row[3],
      `terminal ${terminal} referenced id`,
    );
    terminalDisplays[terminal] = display;
    if (kind === 0) {
      eofTerminal = terminal;
      continue;
    }
    if (kind === 1 || kind === 2) continue;
    throw new Error(
      `Unsupported terminal kind ${kind} for terminal ${terminal}.`,
    );
  }
  if (eofTerminal < 0) {
    throw new Error(
      "Wasm parser runtime metadata is missing the EOF terminal.",
    );
  }

  const fields = expectArray(compact.f, "cursor field metadata");
  const fieldNames = expectArray(fields[0], "cursor field names").map(
    (value, index) => expectString(value, `cursor field name ${index}`),
  );
  const fieldSchemas: (Record<string, ExternalFieldConfig> | undefined)[] = [];
  for (const value of expectArray(fields[1], "cursor rule fields")) {
    const row = expectArray(value, "cursor rule field row");
    const ruleId = expectNumber(row[0], "cursor field rule id");
    const byName = Object.create(null) as Record<string, ExternalFieldConfig>;
    for (const fieldValue of expectArray(row[1], `rule ${ruleId} fields`)) {
      const field = expectArray(fieldValue, `rule ${ruleId} field`);
      const fieldId = expectNumber(field[0], `rule ${ruleId} field id`);
      const name = fieldNames[fieldId];
      if (name === undefined) {
        throw new Error(
          `Rule ${ruleId} references unknown cursor field id ${fieldId}.`,
        );
      }
      const config = {
        id: fieldId,
        array: expectBoolean(field[1], `cursor field '${name}' array flag`),
        nullable: expectBoolean(
          field[2],
          `cursor field '${name}' nullable flag`,
        ),
        valueArray: expectBoolean(
          field[3],
          `cursor field '${name}' value-array flag`,
        ),
      };
      byName[name] = config;
    }
    fieldSchemas[ruleId] = byName;
  }

  return {
    defaultPreserveTrivia,
    specs,
    specIsTrivia,
    hasTrivia: specIsTrivia.includes(1),
    acceptCandidatesByState,
    terminalDisplays,
    ruleNames,
    fieldSchemas,
  };
}

function expectRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function expectArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array.`);
  }
  return value;
}

function expectNumber(value: unknown, label: string): number {
  if (!Number.isInteger(value)) {
    throw new Error(`${label} must be an integer.`);
  }
  return value as number;
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  return value;
}

function expectBoolean(value: unknown, label: string): boolean {
  if (value !== true && value !== false) {
    throw new Error(`${label} must be a boolean.`);
  }
  return value;
}

interface ExternalTokenRecord {
  readonly specIndex: number;
  readonly start: number;
  readonly end: number;
}

interface ExternalLexDiagnostic {
  readonly code: "LEX_UNEXPECTED_CHARACTER" | "PARSER_INPUT_TOO_LARGE";
  readonly message: string;
  readonly span: { readonly start: number; readonly end: number };
}

type ExternalParseDiagnostic = {
  readonly code:
    | "PARSE_LEXICAL_ERROR"
    | "PARSE_UNEXPECTED_TOKEN"
    | "PARSE_TRAILING_INPUT"
    | "PARSER_TRACE_LIMIT"
    | "PARSER_AMBIGUOUS_PARSE"
    | "PARSER_INTERNAL_ERROR"
    | "PARSER_INPUT_TOO_LARGE";
  readonly message: string;
  readonly span: { readonly start: number; readonly end: number };
  readonly runtimeCode: number;
  readonly runtimeDetail: number;
  readonly runtimeDetailKind: "none" | "parser-state";
  readonly runtimeDetailKindId: number;
  readonly expected?: readonly string[];
  readonly found?: string;
};

const externalCursorValueRef = 1;
const hostLittleEndian = detectHostLittleEndian();

interface SourcePiece {
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

class ExternalSourceSnapshot implements SourceSnapshot {
  private materialized: string | undefined;
  private pieceStarts: Int32Array | undefined;
  private pieceIndex = 0;
  private piece: SourcePiece | undefined;
  private pieceStart = 0;
  private pieceEnd = 0;

  constructor(
    readonly version: number,
    private readonly pieces: readonly SourcePiece[],
    readonly length: number,
  ) {
    this.piece = pieces[0];
    if (this.piece !== undefined) {
      this.pieceEnd = this.piece.end - this.piece.start;
    }
  }

  static initial(
    source: string,
    sourceCache: ExternalWasmSession,
  ): ExternalSourceSnapshot {
    const pieces: SourcePiece[] = [];
    if (source.length > 0) {
      pieces.push({ source, start: 0, end: source.length });
    }
    const snapshot = new ExternalSourceSnapshot(0, pieces, source.length);
    snapshot.materialized = source;
    const resident = sourceCache.source;
    if (
      resident === source ||
      (resident instanceof ExternalSourceSnapshot &&
        resident.materialized === source)
    ) {
      sourceCache.source = snapshot;
    }
    return snapshot;
  }

  slice(start = 0, end = this.length): string {
    const selectedStart = externalSnapshotOffset(start, this.length, "start");
    const selectedEnd = externalSnapshotOffset(end, this.length, "end");
    return this.sliceUnchecked(selectedStart, selectedEnd);
  }

  sliceUnchecked(selectedStart: number, selectedEnd: number): string {
    if (selectedEnd <= selectedStart) {
      return "";
    }
    const materialized = this.materialized;
    if (materialized !== undefined) {
      return materialized.slice(selectedStart, selectedEnd);
    }
    const piece = this.piece;
    const pieceStart = this.pieceStart;
    if (
      piece !== undefined && selectedStart >= pieceStart &&
      selectedEnd <= this.pieceEnd
    ) {
      const localBase = piece.start - pieceStart;
      return piece.source.slice(
        localBase + selectedStart,
        localBase + selectedEnd,
      );
    }
    return this.slicePieces(selectedStart, selectedEnd);
  }

  private slicePieces(selectedStart: number, selectedEnd: number): string {
    let piece = this.piece;
    if (piece === undefined) {
      throw new Error("Nonempty source snapshot has no selected piece.");
    }
    let offset = this.pieceStart;
    let pieceEnd = this.pieceEnd;
    if (selectedStart < offset || selectedStart >= pieceEnd) {
      const nextIndex = this.pieceIndex + 1;
      const nextPiece = this.pieces[nextIndex];
      if (
        nextPiece !== undefined &&
        selectedStart >= pieceEnd &&
        selectedStart < pieceEnd + (nextPiece.end - nextPiece.start)
      ) {
        offset = pieceEnd;
        piece = nextPiece;
        pieceEnd = offset + (piece.end - piece.start);
        this.pieceIndex = nextIndex;
        this.piece = piece;
        this.pieceStart = offset;
        this.pieceEnd = pieceEnd;
      } else {
        let starts = this.pieceStarts;
        if (starts === undefined) {
          const pieceCount = this.pieces.length;
          const indexed = new Int32Array(pieceCount);
          let pieceOffset = 0;
          for (let i = 0; i < pieceCount; i++) {
            indexed[i] = pieceOffset;
            const part = this.pieces[i];
            pieceOffset += part.end - part.start;
          }
          starts = indexed;
          this.pieceStarts = indexed;
        }
        let lower = 0;
        let upper = starts.length;
        while (lower + 1 < upper) {
          const middle = (lower + upper) >>> 1;
          if (starts[middle] <= selectedStart) lower = middle;
          else upper = middle;
        }
        piece = this.pieces[lower];
        offset = starts[lower];
        if (piece === undefined || offset === undefined) {
          throw new Error("Source snapshot piece index is incomplete.");
        }
        pieceEnd = offset + (piece.end - piece.start);
        this.pieceIndex = lower;
        this.piece = piece;
        this.pieceStart = offset;
        this.pieceEnd = pieceEnd;
      }
    }
    if (selectedEnd <= pieceEnd) {
      const localBase = piece.start - offset;
      return piece.source.slice(
        localBase + selectedStart,
        localBase + selectedEnd,
      );
    }
    const parts: string[] = [];
    for (
      let index = this.pieceIndex;
      index < this.pieces.length;
      index++
    ) {
      const part = this.pieces[index];
      if (part === undefined) {
        throw new Error("Source snapshot slice has a missing piece.");
      }
      const pieceLength = part.end - part.start;
      const partEnd = offset + pieceLength;
      if (partEnd <= selectedStart) {
        offset = partEnd;
        continue;
      }
      if (offset >= selectedEnd) {
        break;
      }
      const localStart = Math.max(0, selectedStart - offset);
      const localEnd = Math.min(pieceLength, selectedEnd - offset);
      parts.push(
        part.source.slice(part.start + localStart, part.start + localEnd),
      );
      offset = partEnd;
    }
    return parts.join("");
  }

  text(): string {
    if (this.materialized !== undefined) {
      return this.materialized;
    }
    this.materialized = this.slice(0, this.length);
    return this.materialized;
  }

  static writeResidentSource(
    memory: WebAssembly.Memory,
    sourcePtr: number,
    cache: ExternalWasmSession,
    source: string | ExternalSourceSnapshot,
    start = 0,
    end = source.length,
  ): DataView {
    const view = new DataView(memory.buffer);
    const resident = cache.source;
    if (
      resident === source ||
      (typeof source === "string" &&
        resident instanceof ExternalSourceSnapshot &&
        resident.materialized === source)
    ) {
      cache.source = source;
      return view;
    }
    cache.source = undefined;
    if (typeof source === "string") {
      writeExternalWasmSourceRange(view, sourcePtr, source, start, end);
    } else {
      source.writeToWasm(view, sourcePtr, start, end);
    }
    if (start === 0 && end === source.length) cache.source = source;
    return view;
  }

  writeToWasm(
    view: DataView,
    sourcePtr: number,
    start: number,
    end: number,
  ): void {
    if (this.materialized !== undefined) {
      writeExternalWasmSourceRange(
        view,
        sourcePtr,
        this.materialized,
        start,
        end,
      );
      return;
    }
    let offset = 0;
    for (const piece of this.pieces) {
      const pieceLength = piece.end - piece.start;
      const pieceEnd = offset + pieceLength;
      if (pieceEnd <= start) {
        offset = pieceEnd;
        continue;
      }
      if (offset >= end) break;
      const localStart = Math.max(0, start - offset);
      const localEnd = Math.min(pieceLength, end - offset);
      writeExternalWasmSourceRange(
        view,
        sourcePtr,
        piece.source,
        piece.start + localStart,
        piece.start + localEnd,
        offset + localStart,
      );
      offset = pieceEnd;
    }
  }

  apply(
    edits: readonly TextEdit[],
  ): {
    readonly snapshot: ExternalSourceSnapshot;
    readonly changes: SourceChange[];
  } {
    const pieces: SourcePiece[] = [];
    const changes: SourceChange[] = [];
    // Edits are sorted. Walk the old pieces once and share every intact piece.
    const input = this.pieces;
    let pieceIndex = 0;
    let offset = 0;
    function appendRange(start: number, end: number): void {
      if (start >= end) return;
      while (offset < end) {
        const piece = input[pieceIndex];
        if (piece === undefined) {
          throw new Error("Source snapshot edit has a missing piece.");
        }
        const pieceEnd = offset + piece.end - piece.start;
        if (start < pieceEnd) {
          let fragment = piece;
          if (start > offset || end < pieceEnd) {
            fragment = {
              source: piece.source,
              start: piece.start + Math.max(0, start - offset),
              end: piece.end - Math.max(0, pieceEnd - end),
            };
          }
          const last = pieces[pieces.length - 1];
          if (
            last !== undefined && last.end === fragment.start &&
            last.source === fragment.source
          ) {
            pieces[pieces.length - 1] = {
              source: last.source,
              start: last.start,
              end: fragment.end,
            };
          } else {
            pieces.push(fragment);
          }
        }
        if (pieceEnd > end) break;
        offset = pieceEnd;
        pieceIndex++;
      }
    }

    let oldOffset = 0;
    let lengthDelta = 0;
    for (const edit of edits) {
      appendRange(oldOffset, edit.start);
      if (edit.newText.length > 0) {
        pieces.push({
          source: edit.newText,
          start: 0,
          end: edit.newText.length,
        });
      }
      const newStart = edit.start + lengthDelta;
      const newEnd = newStart + edit.newText.length;
      changes.push({
        oldRange: { start: edit.start, end: edit.oldEnd },
        newRange: { start: newStart, end: newEnd },
      });
      lengthDelta += edit.newText.length - (edit.oldEnd - edit.start);
      oldOffset = edit.oldEnd;
    }
    appendRange(oldOffset, this.length);
    return {
      snapshot: new ExternalSourceSnapshot(
        this.version + 1,
        pieces,
        this.length + lengthDelta,
      ),
      changes,
    };
  }
}

function externalSnapshotOffset(
  value: number,
  length: number,
  name: string,
): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > length) {
    throw new RangeError(
      `Source snapshot ${name} offset ${
        String(value)
      } is outside [0, ${length}].`,
    );
  }
  return value;
}

function externalParseTextEdits(
  edits: readonly TextEdit[],
  sourceLength: number,
): readonly TextEdit[] {
  const parsed: TextEdit[] = [];
  let previousStart = -1;
  let previousEnd = -1;
  const editCount = edits.length;
  for (let index = 0; index < editCount; index++) {
    const edit = edits[index];
    if (edit === undefined || typeof edit !== "object" || edit === null) {
      throw new TypeError(`Text edit ${index} must be an object.`);
    }
    const start = edit.start;
    const oldEnd = edit.oldEnd;
    const newText = edit.newText;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(oldEnd) ||
      start < 0 ||
      oldEnd < start ||
      oldEnd > sourceLength
    ) {
      throw new RangeError(
        `Text edit ${index} range [${String(start)}, ${
          String(oldEnd)
        }) is outside source length ${sourceLength}.`,
      );
    }
    if (typeof newText !== "string") {
      throw new TypeError(
        `Text edit ${index} newText must be a string, got '${typeof newText}'.`,
      );
    }
    if (
      start < previousEnd ||
      (previousStart === previousEnd && start === previousEnd)
    ) {
      throw new RangeError(
        `Text edit ${index} starts at ${start}, which overlaps the previous edit or shares its insertion point.`,
      );
    }
    parsed.push({ start, oldEnd, newText });
    previousStart = start;
    previousEnd = oldEnd;
  }
  return parsed;
}

const MAX_INCREMENTAL_CHUNK_TOKENS = 4096;

class ExternalIncrementalLexChunk {
  readonly tokenEnd: number;

  constructor(
    readonly records: Int32Array,
    readonly tokenStart: number,
    readonly offsetDelta: number,
    public dependencyEnd?: number,
  ) {
    this.tokenEnd = tokenStart +
      records.length / WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
  }

  get maxDependencyEnd(): number {
    let end = this.dependencyEnd;
    if (end === undefined) {
      end = 0;
      const records = this.records;
      for (
        let base = 0;
        base < records.length;
        base += WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
      ) {
        end = Math.max(end, records[base + 4]);
      }
      this.dependencyEnd = end;
    }
    return end;
  }
}

class ExternalIncrementalLexState {
  private selectedChunk: ExternalIncrementalLexChunk | undefined;

  private constructor(
    readonly chunks: readonly ExternalIncrementalLexChunk[],
    readonly count: number,
  ) {}

  static fromWasmRecords(
    view: DataView,
    tokenPtr: number,
    count: number,
  ): ExternalIncrementalLexState {
    const chunks: ExternalIncrementalLexChunk[] = [];
    // Own each chunk from the start. A small edit can now retain any part
    // of this tape without copying or pinning a full document-sized buffer.
    const width = WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
    for (let start = 0; start < count; start += MAX_INCREMENTAL_CHUNK_TOKENS) {
      const length = Math.min(MAX_INCREMENTAL_CHUNK_TOKENS, count - start);
      const records = wasmI32View(
        view,
        tokenPtr + start * width * WASM_I32_BYTES,
        length * width,
      ).slice();
      chunks.push(new ExternalIncrementalLexChunk(records, start, 0));
    }
    return new ExternalIncrementalLexState(chunks, count);
  }

  chunkForToken(index: number): ExternalIncrementalLexChunk {
    if (index < 0 || index >= this.count) {
      throw new Error(`Incremental token record ${index} is missing.`);
    }
    const selected = this.selectedChunk;
    if (
      selected !== undefined && index >= selected.tokenStart &&
      index < selected.tokenEnd
    ) {
      return selected;
    }
    const chunk = this.chunks[this.chunkIndex(index)];
    if (chunk === undefined) {
      throw new Error(`Incremental token record ${index} has no chunk.`);
    }
    this.selectedChunk = chunk;
    return chunk;
  }

  chunkIndex(index: number): number {
    let lower = 0;
    let upper = this.chunks.length;
    while (lower + 1 < upper) {
      const middle = (lower + upper) >>> 1;
      const chunk = this.chunks[middle];
      if (chunk === undefined) {
        throw new Error("Incremental lexer chunk is missing.");
      }
      if (chunk.tokenStart <= index) {
        lower = middle;
      } else {
        upper = middle;
      }
    }
    return lower;
  }

  splice(
    prefixCount: number,
    suffixStart: number,
    created: readonly ExternalIncrementalLexState[],
    offsetDelta: number,
  ): ExternalIncrementalLexState {
    if (
      prefixCount === 0 && suffixStart === this.count && created.length === 1
    ) {
      const replacement = created[0];
      if (replacement === undefined) {
        throw new Error("Incremental lexer replacement is missing.");
      }
      return replacement;
    }
    const width = WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
    // A rename often produces identical records. Compare the dependency
    // ends too: a changed guard may affect a later edit even with equal spans.
    if (
      offsetDelta === 0 && created.length === 1 &&
      created[0].count === suffixStart - prefixCount &&
      created[0].count <= MAX_INCREMENTAL_REUSE_RECORDS
    ) {
      const records = created[0].chunks[0].records;
      let base = 0;
      for (; base < records.length; base += width) {
        const index = prefixCount + base / width;
        const old = this.chunkForToken(index);
        const previous = old.records;
        const at = (index - old.tokenStart) * width;
        if (
          previous[at] !== records[base] ||
          previous[at + 1] + old.offsetDelta !== records[base + 1] ||
          previous[at + 2] + old.offsetDelta !== records[base + 2] ||
          previous[at + 3] !== records[base + 3] ||
          previous[at + 4] + old.offsetDelta !== records[base + 4]
        ) break;
      }
      if (base === records.length) return this;
    }

    let index = this.chunkIndex(prefixCount);
    const chunks = this.chunks.slice(0, index);
    const first = this.chunks[index];
    if (first !== undefined && first.tokenStart < prefixCount) {
      chunks.push(
        new ExternalIncrementalLexChunk(
          first.records.subarray(0, (prefixCount - first.tokenStart) * width),
          first.tokenStart,
          first.offsetDelta,
        ),
      );
    }
    let count = prefixCount;
    for (const part of created) {
      for (const chunk of part.chunks) {
        chunks.push(
          new ExternalIncrementalLexChunk(
            chunk.records,
            count,
            chunk.offsetDelta,
            chunk.dependencyEnd,
          ),
        );
        count += chunk.records.length / width;
      }
    }
    for (; index < this.chunks.length; index++) {
      const chunk = this.chunks[index];
      if (chunk.tokenEnd <= suffixStart) continue;
      if (chunk.tokenStart < suffixStart) {
        chunks.push(
          new ExternalIncrementalLexChunk(
            chunk.records.subarray((suffixStart - chunk.tokenStart) * width),
            count,
            chunk.offsetDelta + offsetDelta,
          ),
        );
        count += chunk.tokenEnd - suffixStart;
        continue;
      }
      if (chunk.tokenStart === count && offsetDelta === 0) {
        chunks.push(chunk);
      } else {
        chunks.push(
          new ExternalIncrementalLexChunk(
            chunk.records,
            count,
            chunk.offsetDelta + offsetDelta,
            chunk.dependencyEnd,
          ),
        );
      }
      count += chunk.records.length / width;
    }
    // Join small adjacent chunks after edits at many sites. Compact only those
    // chunks, rather than copying a whole document at the fragmentation limit.
    if (chunks.length > Math.ceil(count / MAX_INCREMENTAL_CHUNK_TOKENS) + 64) {
      const compacted: ExternalIncrementalLexChunk[] = [];
      for (const chunk of chunks) {
        const last = compacted[compacted.length - 1];
        if (
          last === undefined ||
          last.records.length + chunk.records.length >
            MAX_INCREMENTAL_CHUNK_TOKENS *
              WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
        ) {
          compacted.push(chunk);
          continue;
        }
        const records = new Int32Array(
          last.records.length + chunk.records.length,
        );
        let output = 0;
        for (const part of [last, chunk]) {
          for (
            let base = 0;
            base < part.records.length;
            base += WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
          ) {
            records[output] = part.records[base];
            records[output + 1] = part.records[base + 1] + part.offsetDelta;
            records[output + 2] = part.records[base + 2] + part.offsetDelta;
            records[output + 3] = part.records[base + 3];
            records[output + 4] = part.records[base + 4] + part.offsetDelta;
            output += WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
          }
        }
        compacted[compacted.length - 1] = new ExternalIncrementalLexChunk(
          records,
          last.tokenStart,
          0,
          Math.max(
            last.maxDependencyEnd + last.offsetDelta,
            chunk.maxDependencyEnd + chunk.offsetDelta,
          ),
        );
      }
      return new ExternalIncrementalLexState(compacted, count);
    }
    return new ExternalIncrementalLexState(chunks, count);
  }

  writeParserRecords(target: Int32Array): void {
    let targetBase = 0;
    for (const { records, offsetDelta } of this.chunks) {
      for (
        let sourceBase = 0;
        sourceBase < records.length;
        sourceBase += WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
      ) {
        target[targetBase] = records[sourceBase];
        target[targetBase + 1] = records[sourceBase + 1] + offsetDelta;
        target[targetBase + 2] = records[sourceBase + 2] + offsetDelta;
        target[targetBase + 3] = records[sourceBase + 3];
        targetBase += WASM_TOKEN_RECORD_I32_COUNT;
      }
    }
    if (targetBase !== target.length) {
      throw new Error("Incremental parser token records are incomplete.");
    }
  }
}

class ExternalTokenTape implements TokenTape {
  private cache: (Token | undefined)[] | undefined;

  constructor(
    private readonly metadata: ExternalRuntimeMetadata,
    private readonly source: string | ExternalSourceSnapshot,
    private readonly state: Int32Array | ExternalIncrementalLexState,
    private readonly keptRecordIndices: Int32Array | null,
    private readonly keptCount: number,
  ) {}

  get length(): number {
    return this.keptCount + 1;
  }

  token(index: number): Token | undefined {
    if (
      typeof index !== "number" || (index | 0) !== index || index < 0 ||
      index > this.keptCount
    ) {
      return undefined;
    }
    // Keep sparse reads on large documents cheap. A full lex is commonly
    // scanned from the start, so reserve that cache on its first read.
    let cache = this.cache;
    if (cache === undefined) {
      if (
        this.keptCount < 65536 ||
        (index === 0 && this.state instanceof Int32Array)
      ) {
        cache = new Array(this.keptCount + 1);
      } else {
        cache = [];
      }
      this.cache = cache;
    }
    const cached = cache[index];
    if (cached !== undefined) return cached;
    const token = this.materialize(index);
    cache[index] = token;
    return token;
  }

  private materialize(index: number): Token {
    if (index === this.keptCount) {
      return externalEofToken(this.source.length);
    }
    const { state, source, metadata } = this;
    let record = index;
    if (this.keptRecordIndices !== null) record = this.keptRecordIndices[index];
    let specIndex: number, start: number, end: number;
    if (state instanceof Int32Array) {
      const base = record * 2;
      start = state[base];
      specIndex = state[base + 1];
      end = state[base + 2];
    } else {
      const chunk = state.chunkForToken(record);
      const base = (record - chunk.tokenStart) *
        WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
      specIndex = chunk.records[base];
      start = chunk.records[base + 1] + chunk.offsetDelta;
      end = chunk.records[base + 2] + chunk.offsetDelta;
    }
    if (specIndex < 0) return externalErrorToken(source, start, end);
    const spec = metadata.specs[specIndex];
    if (spec === undefined) {
      throw new Error("Wasm lexer emitted an unknown token spec.");
    }
    if (spec.type === "literal") {
      return {
        type: "literal",
        literal: spec.value,
        text: spec.value,
        span: { start, end },
        channel: "main",
      };
    }
    let text: string;
    if (typeof source === "string") text = source.slice(start, end);
    else text = source.sliceUnchecked(start, end);
    return {
      type: "named",
      kind: spec.name,
      text,
      span: { start, end },
      channel: spec.channel,
    };
  }
}

interface ExternalIncrementalRelexResult {
  readonly state: ExternalIncrementalLexState;
  readonly work: IncrementalLexWork;
  readonly oldPrefixTokenCount: number;
  readonly oldSuffixTokenStart: number;
  readonly newSuffixTokenStart: number;
}

const MAX_INCREMENTAL_REUSE_RECORDS = 64;

function externalIncrementalTerminalsMatch(
  program: StrictIslandParserProgram,
  previous: ExternalIncrementalLexState,
  relexed: ExternalIncrementalRelexResult,
  preserveCoordinates: boolean,
): "none" | "terminals" | "positions" | "coordinates" {
  if (previous === relexed.state) return "coordinates";
  const terminals: number[] = [];
  let positionsMatch = previous.count === relexed.state.count;
  let coordinatesMatch = positionsMatch && preserveCoordinates;
  for (
    let index = relexed.oldPrefixTokenCount;
    index < relexed.oldSuffixTokenStart;
    index++
  ) {
    const chunk = previous.chunkForToken(index);
    const spec = chunk.records[
      (index - chunk.tokenStart) * WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
    ];
    if (spec < 0) {
      return "none";
    }
    const terminal = program.terminalBySpec[spec];
    if (terminal === undefined) {
      throw new Error(`Incremental token ${index} has unknown spec ${spec}.`);
    }
    if (terminal >= 0) {
      terminals.push(terminal);
    }
  }
  let matched = 0;
  for (
    let index = relexed.oldPrefixTokenCount;
    index < relexed.newSuffixTokenStart;
    index++
  ) {
    const chunk = relexed.state.chunkForToken(index);
    const base = (index - chunk.tokenStart) *
      WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
    const spec = chunk.records[base];
    if (spec < 0) {
      return "none";
    }
    const terminal = program.terminalBySpec[spec];
    if (terminal === undefined) {
      throw new Error(`Incremental token ${index} has unknown spec ${spec}.`);
    }
    if (positionsMatch) {
      const previousChunk = previous.chunkForToken(index);
      const previousBase = (index - previousChunk.tokenStart) *
        WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
      const previousSpec = previousChunk.records[previousBase];
      const previousTerminal = program.terminalBySpec[previousSpec];
      if (previousTerminal === undefined) {
        throw new Error(
          `Incremental token ${index} has unknown spec ${previousSpec}.`,
        );
      }
      if (previousTerminal !== terminal) {
        positionsMatch = false;
        coordinatesMatch = false;
      } else if (
        coordinatesMatch &&
        (previousSpec !== spec ||
          previousChunk.records[previousBase + 1] +
                previousChunk.offsetDelta !==
            chunk.records[base + 1] + chunk.offsetDelta ||
          previousChunk.records[previousBase + 2] +
                previousChunk.offsetDelta !==
            chunk.records[base + 2] + chunk.offsetDelta ||
          previousChunk.records[previousBase + 3] !== chunk.records[base + 3])
      ) {
        coordinatesMatch = false;
      }
    }
    if (terminal >= 0) {
      if (terminals[matched] !== terminal) {
        return "none";
      }
      matched++;
    }
  }
  if (matched !== terminals.length) {
    return "none";
  }
  if (coordinatesMatch) {
    return "coordinates";
  }
  if (positionsMatch) {
    return "positions";
  }
  return "terminals";
}

function externalIncrementalRelex(
  wasm: ExternalParserWasmExports,
  planByteLength: number,
  sourceCache: ExternalWasmSession,
  previous: ExternalIncrementalLexState,
  previousSource: ExternalSourceSnapshot,
  source: ExternalSourceSnapshot,
  edits: readonly TextEdit[],
  minimumDependencyEnd: number,
  firstTokenToCheck: number,
): ExternalIncrementalRelexResult {
  const oldSourceLength = previousSource.length;
  let earliestToken = previous.count;
  // Records cover the entire input in order. A token before the first edit
  // cannot depend on a later edit without also reaching the first one.
  const chunks = previous.chunks;
  const startChunkIndex = previous.chunkIndex(firstTokenToCheck);
  for (let c = startChunkIndex; c < chunks.length; c++) {
    const chunk = chunks[c];
    if (chunk.tokenEnd <= firstTokenToCheck) continue;
    // Lookahead dependency ends need not be monotonic. The maximum proves
    // that every token in a chunk is independent of all later edits.
    if (chunk.maxDependencyEnd + chunk.offsetDelta < minimumDependencyEnd) {
      continue;
    }
    let tokenIndex = Math.max(firstTokenToCheck, chunk.tokenStart);
    for (; tokenIndex < chunk.tokenEnd; tokenIndex++) {
      const base = (tokenIndex - chunk.tokenStart) *
        WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
      if (chunk.records[base + 4] + chunk.offsetDelta >= minimumDependencyEnd) {
        earliestToken = tokenIndex;
        break;
      }
    }
    if (earliestToken !== previous.count) break;
  }

  let relexStart = 0;
  if (earliestToken < previous.count) {
    const chunk = previous.chunkForToken(earliestToken);
    const selected = chunk.records[
      (earliestToken - chunk.tokenStart) *
        WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT + 1
    ];
    if (selected === undefined) {
      throw new Error(
        `Incremental token record ${earliestToken} has no start offset.`,
      );
    }
    relexStart = selected + chunk.offsetDelta;
  } else {
    relexStart = oldSourceLength;
  }

  const finalEdit = edits[edits.length - 1];
  if (finalEdit === undefined) {
    throw new Error("Incremental relex requires at least one edit.");
  }
  const lengthDelta = source.length - oldSourceLength;
  const oldSuffixStart = finalEdit.oldEnd;
  const newSuffixStart = oldSuffixStart + lengthDelta;
  const createdParts: ExternalIncrementalLexState[] = [];
  let createdCount = 0;
  let cursor = relexStart;
  let oldSuffixTokenStart = previous.count;
  while (cursor < source.length) {
    let minimumEnd = newSuffixStart;
    if (minimumEnd <= cursor) {
      minimumEnd = cursor + 1;
    }
    if (minimumEnd > source.length) {
      minimumEnd = source.length;
    }
    const lexed = lexExternalIncrementalRecords(
      wasm,
      planByteLength,
      sourceCache,
      source,
      cursor,
      minimumEnd,
    );
    if (lexed.count === 0) {
      cursor = source.length;
    } else {
      createdParts.push(lexed);
      createdCount += lexed.count;
      const last = lexed.chunks[lexed.chunks.length - 1];
      if (last === undefined) {
        throw new Error("Incremental lexer has no final token chunk.");
      }
      const lastBase = last.records.length -
        WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
      const nextCursor = last.records[lastBase + 2] + last.offsetDelta;
      if (nextCursor === undefined || nextCursor <= cursor) {
        throw new Error(
          `Incremental lexer did not advance from source offset ${cursor}.`,
        );
      }
      cursor = nextCursor;
    }
    if (cursor < newSuffixStart) {
      continue;
    }
    const mappedOldOffset = cursor - lengthDelta;
    const suffixToken = externalIncrementalTokenAtStart(
      previous,
      oldSourceLength,
      mappedOldOffset,
      earliestToken + createdCount,
    );
    if (suffixToken !== undefined) {
      oldSuffixTokenStart = suffixToken;
      break;
    }
  }
  if (cursor === source.length) {
    oldSuffixTokenStart = previous.count;
  }

  const reusedSuffixCount = previous.count - oldSuffixTokenStart;
  let dependencyEnd = cursor;
  for (const part of createdParts) {
    for (const chunk of part.chunks) {
      dependencyEnd = Math.max(
        dependencyEnd,
        chunk.maxDependencyEnd + chunk.offsetDelta,
      );
    }
  }
  const state = previous.splice(
    earliestToken,
    oldSuffixTokenStart,
    createdParts,
    lengthDelta,
  );

  return {
    state,
    work: {
      relexedRange: { start: relexStart, end: dependencyEnd },
      scannedCodeUnits: dependencyEnd - relexStart,
      createdTokens: createdCount,
      reusedTokens: earliestToken + reusedSuffixCount,
    },
    oldPrefixTokenCount: earliestToken,
    oldSuffixTokenStart,
    newSuffixTokenStart: earliestToken + createdCount,
  };
}

function externalIncrementalTokenAtStart(
  state: ExternalIncrementalLexState,
  sourceLength: number,
  start: number,
  expected: number,
): number | undefined {
  if (start === sourceLength) return state.count;
  if (expected < state.count) {
    const chunk = state.chunkForToken(expected);
    const base = (expected - chunk.tokenStart) *
      WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
    if (chunk.records[base + 1] + chunk.offsetDelta === start) return expected;
  }
  // Incremental lexer records advance monotonically through the source.
  let lower = 0;
  let upper = state.count;
  while (lower < upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    const chunk = state.chunkForToken(middle);
    const tokenStart = chunk.records[
      (middle - chunk.tokenStart) * WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT + 1
    ] + chunk.offsetDelta;
    if (tokenStart === undefined) {
      throw new Error(`Incremental token record ${middle} has no start.`);
    }
    if (tokenStart < start) {
      lower = middle + 1;
    } else {
      upper = middle;
    }
  }
  if (lower === state.count) {
    return undefined;
  }
  const chunk = state.chunkForToken(lower);
  const tokenStart = chunk.records[
    (lower - chunk.tokenStart) * WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT + 1
  ] + chunk.offsetDelta;
  if (tokenStart === undefined) {
    throw new Error(`Incremental token record ${lower} has no start.`);
  }
  if (tokenStart !== start) {
    return undefined;
  }
  return lower;
}

interface ExternalIncrementalLexResult {
  readonly result: IncrementalLexResult;
  readonly keptRecordIndices: Int32Array | null;
  readonly keptCount: number;
  readonly hasErrors: boolean;
}

function reuseIncrementalLexResult(
  metadata: ExternalRuntimeMetadata,
  snapshot: ExternalSourceSnapshot,
  previousState: ExternalIncrementalLexState,
  previousResult: ExternalIncrementalLexResult,
  relexed: ExternalIncrementalRelexResult,
  preserveTrivia: boolean,
): ExternalIncrementalLexResult | undefined {
  const { state, oldPrefixTokenCount, newSuffixTokenStart } = relexed;
  if (
    previousResult.hasErrors ||
    previousState.count !== state.count ||
    newSuffixTokenStart - oldPrefixTokenCount > MAX_INCREMENTAL_REUSE_RECORDS
  ) return;
  if (state !== previousState) {
    for (
      let index = oldPrefixTokenCount;
      index < newSuffixTokenStart;
      index++
    ) {
      const chunk = state.chunkForToken(index);
      const previousChunk = previousState.chunkForToken(index);
      const spec = chunk
        .records[
          (index - chunk.tokenStart) * WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
        ];
      const oldSpec = previousChunk
        .records[
          (index - previousChunk.tokenStart) *
          WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
        ];
      if (spec < 0) return;
      const trivia = metadata.specIsTrivia[spec];
      const oldTrivia = metadata.specIsTrivia[oldSpec];
      if (trivia === undefined || oldTrivia === undefined) {
        throw new Error(
          `Incremental token record ${index} has an unknown spec.`,
        );
      }
      if (!preserveTrivia && trivia !== oldTrivia) return;
    }
  }
  const { keptRecordIndices, keptCount } = previousResult;
  return {
    result: {
      version: snapshot.version,
      snapshot,
      tokenTape: new ExternalTokenTape(
        metadata,
        snapshot,
        state,
        keptRecordIndices,
        keptCount,
      ),
      diagnostics: [],
    },
    keptRecordIndices,
    keptCount,
    hasErrors: false,
  };
}

function externalIncrementalLexResult(
  metadata: ExternalRuntimeMetadata,
  snapshot: ExternalSourceSnapshot,
  state: ExternalIncrementalLexState,
  preserveTrivia: boolean,
): ExternalIncrementalLexResult {
  const diagnostics: LexDiagnostic[] = [];
  let keptRecordIndices: Int32Array | undefined;
  let keptCount = 0;
  for (const chunk of state.chunks) {
    const records = chunk.records;
    let tokenIndex = chunk.tokenStart;
    for (
      let base = 0;
      base < records.length;
      base += WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT, tokenIndex++
    ) {
      const specIndex = records[base];
      if (specIndex === undefined) {
        throw new Error(
          `Incremental token record ${tokenIndex} is incomplete.`,
        );
      }
      if (specIndex < 0) {
        const rawStart = records[base + 1];
        const rawEnd = records[base + 2];
        if (rawStart === undefined || rawEnd === undefined) {
          throw new Error(
            `Incremental token record ${tokenIndex} is incomplete.`,
          );
        }
        const start = rawStart + chunk.offsetDelta;
        const end = rawEnd + chunk.offsetDelta;
        diagnostics.push(externalUnexpectedCharacterSpan(snapshot, start, end));
        if (keptRecordIndices !== undefined) {
          keptRecordIndices[keptCount] = tokenIndex;
        }
        keptCount++;
        continue;
      }
      const isTrivia = metadata.specIsTrivia[specIndex];
      if (isTrivia === undefined) {
        throw new Error(
          `Incremental token record ${tokenIndex} references unknown spec ${specIndex}.`,
        );
      }
      if (!preserveTrivia && isTrivia === 1) {
        if (keptRecordIndices === undefined) {
          keptRecordIndices = new Int32Array(state.count);
          for (let keptIndex = 0; keptIndex < keptCount; keptIndex++) {
            keptRecordIndices[keptIndex] = keptIndex;
          }
        }
        continue;
      }
      if (keptRecordIndices !== undefined) {
        keptRecordIndices[keptCount] = tokenIndex;
      }
      keptCount++;
    }
  }
  let indices: Int32Array | null = null;
  if (keptRecordIndices !== undefined) {
    indices = keptRecordIndices;
  }
  return {
    result: {
      version: snapshot.version,
      snapshot,
      tokenTape: new ExternalTokenTape(
        metadata,
        snapshot,
        state,
        indices,
        keptCount,
      ),
      diagnostics,
    },
    keptRecordIndices: indices,
    keptCount,
    hasErrors: diagnostics.length !== 0,
  };
}

class ExternalIncrementalDocument<Root extends RuleCursor> {
  #disposed = false;
  #snapshot: ExternalSourceSnapshot;
  #lexState: ExternalIncrementalLexState;
  #lexSearchFloorOffset = 0;
  #lexSearchFloorToken = 0;
  #lexResult: ExternalIncrementalLexResult | undefined;
  #validateResult: IncrementalValidateResult | undefined;
  #parseResult: IncrementalParseResult<Root> | undefined;
  #analysisCounts: ExternalIslandAnalysisCounts | undefined;
  readonly #preserveTrivia: boolean;
  readonly #maxParserActions: number;

  readonly goal: "lex" | "validate" | "parse";
  private readonly islandProgram: StrictIslandParserProgram | undefined;

  constructor(
    private readonly metadata: ExternalRuntimeMetadata,
    loadIslandProgram: () => StrictIslandParserProgram | undefined,
    wasm: ExternalParserWasmExports,
    private readonly planByteLength: number,
    private readonly sourceCache: ExternalWasmSession,
    source: string,
    options:
      | LexDocumentOptions
      | ValidateDocumentOptions
      | ParseDocumentOptions,
  ) {
    assertExternalSource(source, "Incremental document");
    if (options === undefined || options === null) {
      throw new Error(
        "Incremental document creation requires an options object.",
      );
    }
    const goal = (options as { readonly goal?: unknown }).goal;
    if (
      goal !== "lex" && goal !== "validate" &&
      goal !== "parse"
    ) {
      throw new Error(
        `Incremental document goal must be 'lex', 'validate', or 'parse', got '${
          String(goal)
        }'.`,
      );
    }
    this.goal = goal;
    let islandProgram: StrictIslandParserProgram | undefined;
    if (goal !== "lex") {
      islandProgram = loadIslandProgram();
      if (islandProgram === undefined) {
        throw new Error(
          `Incremental document goal '${goal}' requires a strict island parser.`,
        );
      }
    }
    this.islandProgram = islandProgram;
    const trivia = options.trivia;
    let preserveTrivia = metadata.defaultPreserveTrivia;
    if (trivia === "preserve") {
      preserveTrivia = true;
    } else if (trivia === "discard") {
      preserveTrivia = false;
    } else if (trivia !== undefined) {
      throw new TypeError(
        `Incremental document trivia policy must be 'preserve' or 'discard', got '${
          String(trivia)
        }'.`,
      );
    }
    this.#preserveTrivia = preserveTrivia;
    let limit: number | undefined;
    if (goal !== "lex") {
      limit = (options as ValidateDocumentOptions | ParseDocumentOptions)
        .maxParserActions;
    }
    this.#maxParserActions = externalMaxParserActions(limit);
    this.#snapshot = ExternalSourceSnapshot.initial(source, sourceCache);
    this.#lexState = lexExternalIncrementalRecords(
      wasm,
      planByteLength,
      sourceCache,
      this.#snapshot,
      0,
      source.length,
    );
    this.#refreshParserResults(wasm);
  }

  get version(): number {
    this.#assertLive();
    return this.#snapshot.version;
  }

  get snapshot(): SourceSnapshot {
    this.#assertLive();
    return this.#snapshot;
  }

  lex(): IncrementalLexResult {
    this.#assertLive();
    return this.#loadLexResult().result;
  }

  #loadLexResult(): ExternalIncrementalLexResult {
    if (this.#lexResult === undefined) {
      this.#lexResult = externalIncrementalLexResult(
        this.metadata,
        this.#snapshot,
        this.#lexState,
        this.#preserveTrivia,
      );
    }
    return this.#lexResult;
  }

  validate(): IncrementalValidateResult {
    this.#assertLive();
    if (this.goal === "lex" || this.#validateResult === undefined) {
      throw new Error(
        `Incremental document goal '${this.goal}' does not maintain parser validation state.`,
      );
    }
    return this.#validateResult;
  }

  parse(): IncrementalParseResult<Root> {
    this.#assertLive();
    if (this.goal !== "parse" || this.#parseResult === undefined) {
      throw new Error(
        `Incremental document goal '${this.goal}' does not maintain cursor parse state.`,
      );
    }
    return this.#parseResult;
  }

  applyEdits(
    edits: readonly TextEdit[],
  ): IncrementalLexUpdate | IncrementalValidateUpdate | IncrementalParseUpdate {
    const wasm = this.#assertLive();
    if (!Array.isArray(edits)) {
      throw new TypeError("Incremental document edits must be an array.");
    }
    const parsedEdits = externalParseTextEdits(
      edits,
      this.#snapshot.length,
    );
    if (parsedEdits.length === 0) {
      return this.#emptyUpdate();
    }
    const firstEdit = parsedEdits[0];
    if (firstEdit === undefined) {
      throw new Error("Incremental update has no first edit.");
    }
    const previousSnapshot = this.#snapshot;
    const previousLexState = this.#lexState;
    const applied = previousSnapshot.apply(parsedEdits);
    // Inserting at a dependency boundary can extend a token. Replacing or
    // deleting text can also complete an unpaired UTF-16 high surrogate.
    let minimumDependencyEnd = firstEdit.start;
    if (firstEdit.start !== firstEdit.oldEnd) {
      let leading = firstEdit.newText;
      if (leading.length === 0 && firstEdit.start < applied.snapshot.length) {
        leading = applied.snapshot.sliceUnchecked(
          firstEdit.start,
          firstEdit.start + 1,
        );
      }
      const unit = leading.charCodeAt(0);
      if (!(unit >= 0xdc00 && unit <= 0xdfff)) minimumDependencyEnd++;
    }
    let firstToken = 0;
    if (minimumDependencyEnd >= this.#lexSearchFloorOffset) {
      firstToken = this.#lexSearchFloorToken;
    }
    const relexed = externalIncrementalRelex(
      wasm,
      this.planByteLength,
      this.sourceCache,
      previousLexState,
      previousSnapshot,
      applied.snapshot,
      parsedEdits,
      minimumDependencyEnd,
      firstToken,
    );
    this.#snapshot = applied.snapshot;
    this.#lexState = relexed.state;
    this.#lexSearchFloorOffset = minimumDependencyEnd;
    this.#lexSearchFloorToken = relexed.oldPrefixTokenCount;
    // A changed visible mapping or errors need a scan only when a caller
    // asks for the tape or a cursor needs filtered token positions.
    if (this.#lexResult !== undefined) {
      this.#lexResult = reuseIncrementalLexResult(
        this.metadata,
        this.#snapshot,
        previousLexState,
        this.#lexResult,
        relexed,
        this.#preserveTrivia,
      );
    }

    let parserWork: IncrementalParserWork | undefined;
    if (this.goal !== "lex") {
      let reusedCounts: ExternalIslandAnalysisCounts | undefined;
      let reuseCursorStructure = false;
      let reuseCursorCoordinates = false;
      let reuseChecks = 0;
      const changedRecords = relexed.oldSuffixTokenStart +
        relexed.newSuffixTokenStart - 2 * relexed.oldPrefixTokenCount;
      // Bound host comparison work even when an edit replaces most of a file.
      if (
        this.#analysisCounts !== undefined &&
        changedRecords <= MAX_INCREMENTAL_REUSE_RECORDS
      ) {
        const program = this.islandProgram;
        if (program === undefined) {
          throw new Error("Incremental parsing has no strict island parser.");
        }
        reuseChecks = 1;
        const match = externalIncrementalTerminalsMatch(
          program,
          previousLexState,
          relexed,
          this.goal === "parse" &&
            previousSnapshot.length === this.#snapshot.length,
        );
        if (match !== "none") {
          reusedCounts = this.#analysisCounts;
          // A discarded trivia token never changes the structural token indices.
          reuseCursorStructure = !this.#preserveTrivia ||
            match === "positions" ||
            match === "coordinates";
          reuseCursorCoordinates = match === "coordinates";
        }
      }
      this.#refreshParserResults(
        wasm,
        reusedCounts,
        reuseCursorStructure,
        reuseCursorCoordinates,
      );
      const reparsedRanges: Span[] = [];
      let parserActions = 0;
      if (reusedCounts === undefined) {
        reparsedRanges.push({ start: 0, end: this.#snapshot.length });
        parserActions = this.#lexState.count;
      }
      parserWork = {
        reparsedRanges,
        parserActions,
        reuseChecks,
        reusedCheckpoints: 0,
        createdCheckpoints: 0,
      };
    }

    if (this.goal === "lex") {
      return {
        goal: "lex",
        version: this.#snapshot.version,
        changes: applied.changes,
        lexer: relexed.work,
      };
    }
    if (parserWork === undefined) {
      throw new Error("Incremental parser work was not recorded.");
    }
    if (this.goal === "validate") {
      return {
        goal: "validate",
        version: this.#snapshot.version,
        changes: applied.changes,
        lexer: relexed.work,
        parser: parserWork,
      };
    }
    return {
      goal: "parse",
      version: this.#snapshot.version,
      changes: applied.changes,
      lexer: relexed.work,
      parser: parserWork,
    };
  }

  dispose(): void {
    this.#disposed = true;
    if (this.sourceCache.source === this.#snapshot) {
      this.sourceCache.source = undefined;
    }
  }

  #emptyUpdate():
    | IncrementalLexUpdate
    | IncrementalValidateUpdate
    | IncrementalParseUpdate {
    const lexer: IncrementalLexWork = {
      relexedRange: { start: 0, end: 0 },
      scannedCodeUnits: 0,
      createdTokens: 0,
      reusedTokens: this.#lexState.count,
    };
    if (this.goal === "lex") {
      return {
        goal: "lex",
        version: this.#snapshot.version,
        changes: [],
        lexer,
      };
    }
    const parser: IncrementalParserWork = {
      reparsedRanges: [],
      parserActions: 0,
      reuseChecks: 0,
      reusedCheckpoints: 0,
      createdCheckpoints: 0,
    };
    if (this.goal === "validate") {
      return {
        goal: "validate",
        version: this.#snapshot.version,
        changes: [],
        lexer,
        parser,
      };
    }
    return {
      goal: "parse",
      version: this.#snapshot.version,
      changes: [],
      lexer,
      parser,
    };
  }

  #cursorTokens(): ExternalIncrementalCursorTokens {
    const state = this.#lexState;
    if (this.#preserveTrivia) {
      return { state, keptRecordIndices: null, keptCount: state.count };
    }
    const { keptRecordIndices, keptCount } = this.#loadLexResult();
    return { state, keptRecordIndices, keptCount };
  }

  #refreshParserResults(
    wasm: ExternalParserWasmExports,
    reusedCounts?: ExternalIslandAnalysisCounts,
    reuseCursorStructure = false,
    reuseCursorCoordinates = false,
  ): void {
    if (this.goal === "lex") {
      return;
    }
    const islandProgram = this.islandProgram;
    if (islandProgram === undefined) {
      throw new Error("Incremental parsing has no strict island parser.");
    }
    const snapshot = this.#snapshot;
    const { version } = snapshot;
    if (reusedCounts !== undefined) {
      this.#validateResult = {
        ok: true,
        version,
        snapshot,
        diagnostics: [],
      };
      if (this.goal === "validate") {
        return;
      }
      const previous = this.#parseResult;
      if (reuseCursorStructure && previous !== undefined && previous.ok) {
        const tape = externalCursorTapeByRoot.get(previous.cursor);
        if (tape === undefined) {
          throw new Error("Incremental parse result has no owned cursor tape.");
        }
        const cursor = tape.rebindIncrementalTokens(
          snapshot,
          this.#cursorTokens(),
          reuseCursorCoordinates,
        );
        if (cursor !== undefined) {
          this.#parseResult = {
            ok: true,
            version,
            snapshot,
            cursor: cursor as Root,
            diagnostics: [],
          };
          return;
        }
      }
    }
    const analysis = analyzeExternalIslandInRust(
      this.metadata,
      islandProgram,
      wasm,
      this.planByteLength,
      this.sourceCache,
      snapshot,
      this.#maxParserActions,
      this.#lexState,
      reusedCounts,
    );
    if (!analysis.ok) {
      this.#analysisCounts = undefined;
      const { diagnostics } = analysis;
      this.#validateResult = { ok: false, version, snapshot, diagnostics };
      if (this.goal === "parse") {
        this.#parseResult = {
          ok: false,
          version,
          snapshot,
          cursor: null,
          diagnostics,
        };
      }
      return;
    }
    this.#analysisCounts = {
      structuralTokenCount: analysis.structuralTokenCount,
      regionCount: analysis.regionCount,
      transitionFieldCount: analysis.transitionFieldCount,
    };
    this.#validateResult = { ok: true, version, snapshot, diagnostics: [] };
    if (this.goal === "validate") return;

    // Rust needs only the length. Keep piece-backed text lazy even when
    // changing the terminal sequence forces a full cursor rebuild.
    const parsed = parseExternalIslandAnalysis<Root, ExternalSourceSnapshot>(
      this.metadata,
      islandProgram,
      wasm,
      snapshot,
      this.#preserveTrivia,
      analysis,
      this.#cursorTokens(),
    );
    if (parsed.ok) {
      this.#parseResult = {
        ok: true,
        version,
        snapshot,
        cursor: parsed.cursor,
        diagnostics: [],
      };
    } else {
      this.#parseResult = {
        ok: false,
        version,
        snapshot,
        cursor: null,
        diagnostics: parsed.diagnostics,
      };
    }
  }

  #assertLive(): ExternalParserWasmExports {
    const wasm = this.sourceCache.wasm;
    if (this.#disposed || wasm === undefined) {
      throw new Error("Incremental document is disposed.");
    }
    return wasm;
  }
}

function lexExternalWasmTape(
  metadata: ExternalRuntimeMetadata,
  wasm: ExternalParserWasmExports,
  planByteLength: number,
  sourceCache: ExternalWasmSession,
  source: string,
  options: LexOptions | undefined,
): LexTapeResult {
  const preserveTrivia = externalPreserveTrivia(metadata, options);
  const lexed = prepareExternalWasmRecords(
    wasm,
    planByteLength,
    sourceCache,
    source,
  );
  if (!lexed.ok) {
    // The token arena for this source cannot fit in the wasm32 address space.
    // `parse` and `validate` report that as a diagnostic, so `lex` does too
    // rather than throwing a `RangeError` past the caller.
    return {
      source,
      tokenTape: new ExternalTokenTape(
        metadata,
        source,
        new Int32Array(0),
        null,
        0,
      ),
      diagnostics: [
        externalOversizedLexInputDiagnostic(source, lexed.requiredBytes),
      ],
    };
  }
  const { rawTokenCount, tokenPtr } = lexed.records;
  const view = wasmI32View(
    new DataView(wasm.memory.buffer),
    tokenPtr,
    rawTokenCount * WASM_TOKEN_RECORD_I32_COUNT,
  );
  // Raw tokens cover all input, including trivia and errors. The next
  // start is the current end. Own both words before Wasm reuses its arena.
  const records = new Int32Array(rawTokenCount * 2 + 1);
  let kept: Int32Array | null = null;
  let count = rawTokenCount;
  if (!preserveTrivia && metadata.hasTrivia) {
    kept = new Int32Array(rawTokenCount);
    count = 0;
  }
  const specIsTrivia = metadata.specIsTrivia;
  const diagnostics: ExternalLexDiagnostic[] = [];
  for (
    let index = 0, base = 0;
    index < rawTokenCount;
    index++, base += WASM_TOKEN_RECORD_I32_COUNT
  ) {
    const spec = view[base];
    const start = view[base + 1];
    if ((spec >>> 0) >= specIsTrivia.length) {
      if (spec >= 0) {
        throw new Error("Wasm lexer emitted an unknown token spec.");
      }
      diagnostics.push(
        externalUnexpectedCharacterSpan(source, start, view[base + 2]),
      );
    }
    records[index * 2] = start;
    records[index * 2 + 1] = spec;
    if (kept !== null && specIsTrivia[spec] !== 1) kept[count++] = index;
  }
  records[rawTokenCount * 2] = source.length;
  return {
    source,
    tokenTape: new ExternalTokenTape(
      metadata,
      source,
      records,
      kept,
      count,
    ),
    diagnostics,
  };
}

function lexExternalIncrementalRecords(
  wasm: ExternalParserWasmExports,
  planByteLength: number,
  sourceCache: ExternalWasmSession,
  source: ExternalSourceSnapshot,
  start: number,
  minimumEnd: number,
): ExternalIncrementalLexState {
  const sourcePtr = align(planByteLength, 8);
  const tokenPtr = align(
    sourcePtr + source.length * WASM_UTF16_UNIT_BYTES,
    WASM_I32_BYTES,
  );
  const recordBytes = WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT * WASM_I32_BYTES;
  // The lexer only reads forward. Keep absolute offsets, but upload just the
  // changed range and a little lookahead. A token or guard touching this
  // provisional EOF has to be retried, even when its accepted end is earlier.
  let end = Math.min(source.length, minimumEnd + 64);
  let memoCapacity = 0;
  while (true) {
    const maxRecords = Math.max(1, end - start);
    const memoPtr = tokenPtr + maxRecords * recordBytes;
    const requiredBytes = memoPtr + memoCapacity * WASM_I32_BYTES;
    if (!externalWasmCapacityFits(requiredBytes)) {
      throw new RangeError(
        externalOversizedInputMessage(
          source.length,
          requiredBytes,
          externalOversizedSplitRemedy,
        ),
      );
    }
    ensureExternalWasmCapacity(wasm.memory, requiredBytes);
    const view = ExternalSourceSnapshot.writeResidentSource(
      wasm.memory,
      sourcePtr,
      sourceCache,
      source,
      start,
      end,
    );
    const count = wasm.lex_incremental(
      sourcePtr,
      end,
      start,
      minimumEnd,
      tokenPtr,
      maxRecords,
      memoPtr,
      memoCapacity,
    );
    if (count === -2 && memoCapacity === 0) {
      // Memoized failure dependencies cover the rest of the source.
      if (end < source.length) {
        end = source.length;
        continue;
      }
      memoCapacity = externalLexMemoCapacity(wasm, end);
      if (memoCapacity > 0) continue;
    }
    if (count < 0 || count > maxRecords) {
      throw new Error(
        `Wasm incremental lexer returned token count ${count} for capacity ${maxRecords}.`,
      );
    }
    const result = ExternalIncrementalLexState.fromWasmRecords(
      view,
      tokenPtr,
      count,
    );
    if (
      end === source.length ||
      !result.chunks.some((chunk) => chunk.maxDependencyEnd >= end)
    ) return result;
    end = Math.min(source.length, end + (end - start));
  }
}

interface ExternalWasmIslandRecords {
  readonly tokenPtr: number;
  readonly rawTokenCount: number;
  readonly nextPtr: number;
}

type ExternalWasmIslandRecordPreparation =
  | {
    readonly ok: true;
    readonly records: ExternalWasmIslandRecords;
  }
  | {
    readonly ok: false;
    readonly requiredBytes: number;
  };

interface ExternalIslandAnalysisCounts {
  readonly structuralTokenCount: number;
  readonly regionCount: number;
  readonly transitionFieldCount: number;
}

type ExternalRustIslandAnalysis =
  | (ExternalIslandAnalysisCounts & {
    readonly ok: true;
    readonly records: ExternalWasmIslandRecords;
    readonly resultPtr: number;
  })
  | {
    readonly ok: false;
    readonly diagnostics: readonly ExternalParseDiagnostic[];
  };

class ExternalWasmCapacityError extends RangeError {
  constructor(readonly requiredBytes: number) {
    super(`Wasm parser requires ${requiredBytes} bytes.`);
  }
}

function validateExternalIsland(
  metadata: ExternalRuntimeMetadata,
  program: StrictIslandParserProgram,
  wasm: ExternalParserWasmExports,
  planByteLength: number,
  sourceCache: ExternalWasmSession,
  source: string,
  options: ParseOptions | undefined,
): ValidateParseResult {
  externalPreserveTrivia(metadata, options);
  const maxParserActions = externalMaxParserActions(options?.maxParserActions);
  const analysis = analyzeExternalIslandInRust(
    metadata,
    program,
    wasm,
    planByteLength,
    sourceCache,
    source,
    maxParserActions,
  );
  if (!analysis.ok) {
    return { ok: false, source, diagnostics: analysis.diagnostics };
  }
  return { ok: true, source, diagnostics: [] };
}

function parseExternalIsland<Root extends RuleCursor>(
  metadata: ExternalRuntimeMetadata,
  program: StrictIslandParserProgram,
  wasm: ExternalParserWasmExports,
  planByteLength: number,
  sourceCache: ExternalWasmSession,
  source: string,
  options: ParseOptions | undefined,
  records?: Int32Array,
): CursorParseResult<Root> {
  // Read user options before Wasm writes any results to its shared arena.
  const preserveTrivia = externalPreserveTrivia(metadata, options);
  const maxParserActions = externalMaxParserActions(options?.maxParserActions);
  const analysis = analyzeExternalIslandInRust(
    metadata,
    program,
    wasm,
    planByteLength,
    sourceCache,
    source,
    maxParserActions,
    records,
  );
  return parseExternalIslandAnalysis(
    metadata,
    program,
    wasm,
    source,
    preserveTrivia,
    analysis,
  );
}

function parseExternalIslandAnalysis<
  Root extends RuleCursor,
  Source extends string | ExternalSourceSnapshot,
>(
  metadata: ExternalRuntimeMetadata,
  program: StrictIslandParserProgram,
  wasm: ExternalParserWasmExports,
  source: Source,
  preserveTrivia: boolean,
  analysis: ExternalRustIslandAnalysis,
  incremental?: ExternalIncrementalCursorTokens,
): CursorParseResult<Root, Source> {
  if (!analysis.ok) {
    return {
      ok: false,
      source,
      cursor: null,
      diagnostics: analysis.diagnostics,
    };
  }
  try {
    const cursor = materializeExternalIslandCursorInRust(
      metadata,
      program,
      wasm,
      source,
      analysis,
      preserveTrivia,
      incremental,
    );
    return { ok: true, source, cursor: cursor as Root, diagnostics: [] };
  } catch (error) {
    if (error instanceof ExternalWasmCapacityError) {
      return {
        ok: false,
        source,
        cursor: null,
        diagnostics: [externalOversizedInputDiagnostic(
          source,
          error.requiredBytes,
          externalOversizedSplitRemedy,
        )],
      };
    }
    return {
      ok: false,
      source,
      cursor: null,
      diagnostics: [
        externalInternalParserDiagnostic(error, {
          start: source.length,
          end: source.length,
        }),
      ],
    };
  }
}

function analyzeExternalIslandInRust(
  metadata: ExternalRuntimeMetadata,
  program: StrictIslandParserProgram,
  wasm: ExternalParserWasmExports,
  planByteLength: number,
  sourceCache: ExternalWasmSession,
  source: string | ExternalSourceSnapshot,
  maxParserActions: number,
  externalRecords?: Int32Array | ExternalIncrementalLexState,
  reusedCounts?: ExternalIslandAnalysisCounts,
): ExternalRustIslandAnalysis {
  const prepared = prepareExternalWasmRecords(
    wasm,
    planByteLength,
    sourceCache,
    source,
    externalRecords,
  );
  if (!prepared.ok) {
    return {
      ok: false,
      diagnostics: [
        externalOversizedInputDiagnostic(
          source,
          prepared.requiredBytes,
          externalOversizedSplitRemedy,
        ),
      ],
    };
  }
  const records = prepared.records;
  const resultPtr = align(records.nextPtr, WASM_I32_BYTES);
  const requiredBytes = resultPtr +
    WASM_ISLAND_RESULT_I32_COUNT * WASM_I32_BYTES;
  if (!externalWasmCapacityFits(requiredBytes)) {
    return {
      ok: false,
      diagnostics: [externalOversizedInputDiagnostic(
        source,
        requiredBytes,
        externalOversizedSplitRemedy,
      )],
    };
  }
  ensureExternalWasmCapacity(wasm.memory, requiredBytes);
  if (reusedCounts !== undefined) {
    return { ok: true, records, resultPtr, ...reusedCounts };
  }
  const status = wasm.analyze_island_records(
    records.tokenPtr,
    records.rawTokenCount,
    maxParserActions,
    resultPtr,
  );
  const view = new DataView(wasm.memory.buffer);
  const result = wasmI32View(view, resultPtr, WASM_ISLAND_RESULT_I32_COUNT);
  if (status !== WASM_ISLAND_STATUS_OK) {
    return {
      ok: false,
      diagnostics: [externalIslandStatusDiagnostic(
        metadata,
        program,
        source,
        view,
        records,
        result,
        status,
        maxParserActions,
      )],
    };
  }
  const structuralTokenCount = result[WASM_ISLAND_RESULT_STRUCTURAL_COUNT];
  const regionCount = result[WASM_ISLAND_RESULT_REGION_COUNT];
  const transitionFieldCount = result[WASM_ISLAND_RESULT_FIELD_COUNT];
  if (
    structuralTokenCount < 0 ||
    structuralTokenCount > records.rawTokenCount ||
    regionCount < 0 ||
    regionCount > structuralTokenCount ||
    transitionFieldCount < 0 ||
    transitionFieldCount > structuralTokenCount
  ) {
    throw new Error("Rust island parser returned invalid analysis counts.");
  }
  return {
    ok: true,
    records,
    resultPtr,
    structuralTokenCount,
    regionCount,
    transitionFieldCount,
  };
}

function prepareExternalWasmRecords(
  wasm: ExternalParserWasmExports,
  planByteLength: number,
  sourceCache: ExternalWasmSession,
  source: string | ExternalSourceSnapshot,
  externalRecords?: Int32Array | ExternalIncrementalLexState,
): ExternalWasmIslandRecordPreparation {
  const sourcePtr = align(planByteLength, 8);
  const sourceByteLength = source.length * WASM_UTF16_UNIT_BYTES;
  const tokenPtr = align(sourcePtr + sourceByteLength, WASM_I32_BYTES);
  let rawTokenCapacity = source.length;
  if (externalRecords !== undefined) {
    if (externalRecords instanceof Int32Array) {
      rawTokenCapacity = externalRecords.length /
        WASM_TOKEN_RECORD_I32_COUNT;
    } else {
      rawTokenCapacity = externalRecords.count;
    }
  }
  if (rawTokenCapacity < 1) {
    rawTokenCapacity = 1;
  }
  const tokenEnd = tokenPtr + rawTokenCapacity *
      WASM_TOKEN_RECORD_I32_COUNT * WASM_I32_BYTES;
  if (!externalWasmCapacityFits(tokenEnd)) {
    return { ok: false, requiredBytes: tokenEnd };
  }
  ensureExternalWasmCapacity(wasm.memory, tokenEnd);
  if (externalRecords !== undefined) {
    // The parser consumes records and source length only. The record arena
    // can overlap the end of a previously cached, longer source.
    if (sourceCache.source !== source) sourceCache.source = undefined;
    let rawTokenCount: number;
    if (externalRecords instanceof Int32Array) {
      rawTokenCount = externalRecords.length / WASM_TOKEN_RECORD_I32_COUNT;
    } else {
      rawTokenCount = externalRecords.count;
    }
    const target = new Int32Array(
      wasm.memory.buffer,
      tokenPtr,
      rawTokenCount * WASM_TOKEN_RECORD_I32_COUNT,
    );
    if (externalRecords instanceof Int32Array) {
      target.set(externalRecords);
    } else {
      // Dependency ends remain in the document's immutable lexer state. The
      // parser consumes only the four lexer fields, directly in its arena.
      externalRecords.writeParserRecords(target);
    }
    return {
      ok: true,
      records: {
        tokenPtr,
        rawTokenCount,
        nextPtr: tokenPtr + rawTokenCount * WASM_TOKEN_RECORD_I32_COUNT *
            WASM_I32_BYTES,
      },
    };
  }
  ExternalSourceSnapshot.writeResidentSource(
    wasm.memory,
    sourcePtr,
    sourceCache,
    source,
  );
  let memoCapacity = 0;
  const memoPtr = align(tokenEnd, WASM_I32_BYTES);
  let rawTokenCount = wasm.lex_all(
    sourcePtr,
    source.length,
    0,
    tokenPtr,
    rawTokenCapacity,
    memoPtr,
    memoCapacity,
  );
  if (rawTokenCount === -2) {
    memoCapacity = externalLexMemoCapacity(wasm, source.length);
    const memoEnd = memoPtr + memoCapacity * WASM_I32_BYTES;
    if (!externalWasmCapacityFits(memoEnd)) {
      return { ok: false, requiredBytes: memoEnd };
    }
    ensureExternalWasmCapacity(wasm.memory, memoEnd);
    rawTokenCount = wasm.lex_all(
      sourcePtr,
      source.length,
      0,
      tokenPtr,
      rawTokenCapacity,
      memoPtr,
      memoCapacity,
    );
  }
  if (rawTokenCount < 0 || rawTokenCount > rawTokenCapacity) {
    throw new Error(
      `Wasm lexer returned token count ${rawTokenCount} for capacity ${rawTokenCapacity}.`,
    );
  }
  return {
    ok: true,
    records: {
      tokenPtr,
      rawTokenCount,
      nextPtr: tokenPtr + rawTokenCount * WASM_TOKEN_RECORD_I32_COUNT *
          WASM_I32_BYTES,
    },
  };
}

function externalIslandStatusDiagnostic(
  metadata: ExternalRuntimeMetadata,
  program: StrictIslandParserProgram,
  source: string | ExternalSourceSnapshot,
  view: DataView,
  records: ExternalWasmIslandRecords,
  result: Int32Array,
  status: number,
  maxParserActions: number,
): ExternalParseDiagnostic {
  const recordIndex = result[WASM_ISLAND_RESULT_ERROR_RECORD];
  const state = result[WASM_ISLAND_RESULT_ERROR_STATE];
  if (status === WASM_ISLAND_STATUS_LEXICAL) {
    const record = externalWasmTokenRecord(
      view,
      records,
      recordIndex,
    );
    const lexical = externalUnexpectedCharacterSpan(
      source,
      record.start,
      record.end,
    );
    return {
      ...externalParseDiagnostic(
        "PARSE_LEXICAL_ERROR",
        lexical.message,
        lexical.span,
      ),
      found: JSON.stringify(source.slice(record.start, record.end)),
    };
  }
  if (status === WASM_ISLAND_STATUS_TRACE_LIMIT) {
    const record = externalWasmTokenRecord(
      view,
      records,
      recordIndex,
    );
    return externalParseDiagnostic(
      "PARSER_TRACE_LIMIT",
      `Parser exceeded the ${maxParserActions} transition action limit.`,
      { start: record.start, end: record.start },
    );
  }
  if (
    status !== WASM_ISLAND_STATUS_UNEXPECTED &&
    status !== WASM_ISLAND_STATUS_TRAILING
  ) {
    return externalParseDiagnostic(
      "PARSER_INTERNAL_ERROR",
      `Rust island parser failed with status ${status}.`,
      { start: source.length, end: source.length },
    );
  }
  const expected: string[] = [];
  for (
    let terminal = 0;
    terminal < program.validation.terminalCount;
    terminal += 1
  ) {
    const target = program.validation.transitions[terminal * 16 + state];
    if (target !== undefined && target < program.validation.stateCount) {
      const display = metadata.terminalDisplays[terminal];
      if (display === undefined) {
        throw new Error(`Terminal ${terminal} has no display name.`);
      }
      expected.push(display);
    }
  }

  if (recordIndex >= records.rawTokenCount) {
    return {
      ...externalParseDiagnostic(
        "PARSE_UNEXPECTED_TOKEN",
        "Unexpected token EOF.",
        { start: source.length, end: source.length },
        state,
      ),
      expected,
      found: "EOF",
    };
  }
  const record = externalWasmTokenRecord(
    view,
    records,
    recordIndex,
  );
  const spec = metadata.specs[record.specIndex];
  if (spec === undefined) {
    throw new Error("Cursor token references an unknown lexer spec.");
  }
  let found: string;
  if (spec.type === "named") found = spec.name;
  else found = JSON.stringify(spec.value);
  let code: ExternalParseDiagnostic["code"] = "PARSE_UNEXPECTED_TOKEN";
  if (status === WASM_ISLAND_STATUS_TRAILING) {
    code = "PARSE_TRAILING_INPUT";
  }
  return {
    ...externalParseDiagnostic(
      code,
      `Unexpected token ${found}.`,
      { start: record.start, end: record.end },
      state,
    ),
    expected,
    found,
  };
}

function externalWasmTokenRecord(
  view: DataView,
  records: ExternalWasmIslandRecords,
  recordIndex: number,
): ExternalTokenRecord {
  if (recordIndex < 0 || recordIndex >= records.rawTokenCount) {
    throw new Error(
      `Rust island parser references raw token record ${recordIndex} of ${records.rawTokenCount}.`,
    );
  }
  const address = records.tokenPtr + recordIndex *
      WASM_TOKEN_RECORD_I32_COUNT * WASM_I32_BYTES;
  return {
    specIndex: view.getInt32(address, true),
    start: view.getInt32(address + WASM_I32_BYTES, true),
    end: view.getInt32(address + WASM_I32_BYTES * 2, true),
  };
}

function materializeExternalIslandCursorInRust(
  metadata: ExternalRuntimeMetadata,
  program: StrictIslandParserProgram,
  wasm: ExternalParserWasmExports,
  source: string | ExternalSourceSnapshot,
  analysis: Extract<ExternalRustIslandAnalysis, { readonly ok: true }>,
  preserveTrivia: boolean,
  incremental?: ExternalIncrementalCursorTokens,
): RuleCursor {
  let rootFieldCount = 0;
  if (program.rootField >= 0) {
    rootFieldCount = analysis.regionCount;
  }
  let tokenCount = analysis.structuralTokenCount;
  if (preserveTrivia) {
    tokenCount = analysis.records.rawTokenCount;
  }
  const ruleCount = analysis.regionCount + 1;
  const childCount = analysis.structuralTokenCount + analysis.regionCount;
  const fieldCount = analysis.transitionFieldCount + rootFieldCount;
  const valueCount = fieldCount;
  let cursor = align(
    analysis.resultPtr + WASM_ISLAND_RESULT_I32_COUNT * WASM_I32_BYTES,
    WASM_I32_BYTES,
  );
  const rulePtr = cursor;
  cursor += ruleCount * WASM_CURSOR_RULE_RECORD_I32_COUNT * WASM_I32_BYTES;
  const childPtr = align(cursor, WASM_I32_BYTES);
  cursor = childPtr + childCount * WASM_CURSOR_CHILD_RECORD_I32_COUNT *
      WASM_I32_BYTES;
  const fieldPtr = align(cursor, WASM_I32_BYTES);
  cursor = fieldPtr + fieldCount * WASM_CURSOR_FIELD_RECORD_I32_COUNT *
      WASM_I32_BYTES;
  const valuePtr = align(cursor, WASM_I32_BYTES);
  cursor = valuePtr + valueCount * WASM_CURSOR_VALUE_RECORD_I32_COUNT *
      WASM_I32_BYTES;
  if (!externalWasmCapacityFits(cursor)) {
    throw new ExternalWasmCapacityError(cursor);
  }
  ensureExternalWasmCapacity(wasm.memory, cursor);
  let preserveTriviaFlag = 0;
  if (preserveTrivia) {
    preserveTriviaFlag = 1;
  }
  const status = wasm.materialize_island_records(
    source.length,
    analysis.records.tokenPtr,
    analysis.records.rawTokenCount,
    preserveTriviaFlag,
    rulePtr,
    ruleCount,
    childPtr,
    childCount,
    fieldPtr,
    fieldCount,
    valuePtr,
    valueCount,
    analysis.resultPtr,
  );
  if (status !== WASM_ISLAND_STATUS_OK) {
    throw new Error(
      `Rust island materializer failed with status ${status}.`,
    );
  }
  const view = new DataView(wasm.memory.buffer);
  const result = wasmI32View(
    view,
    analysis.resultPtr,
    WASM_ISLAND_RESULT_I32_COUNT,
  );
  if (
    result[WASM_ISLAND_RESULT_TOKEN_COUNT] !== tokenCount ||
    result[WASM_ISLAND_RESULT_RULE_COUNT] !== ruleCount ||
    result[WASM_ISLAND_RESULT_CHILD_COUNT] !== childCount ||
    result[WASM_ISLAND_RESULT_FIELD_COUNT] !== fieldCount ||
    result[WASM_ISLAND_RESULT_VALUE_COUNT] !== valueCount ||
    result[WASM_ISLAND_RESULT_ROOT_REF] !== 0
  ) {
    throw new Error("Rust island materializer returned invalid tape counts.");
  }
  const ruleRecords = wasmI32View(
    view,
    rulePtr,
    ruleCount * WASM_CURSOR_RULE_RECORD_I32_COUNT,
  ).slice();
  // Without trivia, a region's child tokens are exactly its token range.
  // Only preserved trivia requires an explicit mapping to raw token indices.
  let childRefs: Int32Array | undefined;
  if (preserveTrivia) {
    const children = wasmI32View(
      view,
      childPtr,
      childCount * WASM_CURSOR_CHILD_RECORD_I32_COUNT,
    );
    childRefs = new Int32Array(childCount);
    for (let index = 0; index < childCount; index++) {
      childRefs[index] = children[index * WASM_CURSOR_CHILD_RECORD_I32_COUNT];
    }
  }
  // Resolve each field's indirect value in the detached copy.
  const fieldRecords = wasmI32View(
    view,
    fieldPtr,
    fieldCount * WASM_CURSOR_FIELD_RECORD_I32_COUNT,
  ).slice();
  const values = wasmI32View(
    view,
    valuePtr,
    valueCount * WASM_CURSOR_VALUE_RECORD_I32_COUNT,
  );
  for (
    let index = 1;
    index < fieldRecords.length;
    index += WASM_CURSOR_FIELD_RECORD_I32_COUNT
  ) {
    const value = fieldRecords[index] * WASM_CURSOR_VALUE_RECORD_I32_COUNT;
    if (values[value] !== externalCursorValueRef) {
      throw new Error("Rust island field has no cursor reference.");
    }
    fieldRecords[index] = values[value + 1];
  }
  // Documents already own their immutable lexer records. The Rust arena
  // is scratch space, so only ordinary parses need a detached token copy.
  let tokenRecords: Int32Array | ExternalIncrementalCursorTokens;
  if (incremental !== undefined) {
    if (incremental.keptCount !== tokenCount) {
      throw new Error(
        "Incremental cursor token count does not match the parser.",
      );
    }
    tokenRecords = incremental;
  } else {
    tokenRecords = wasmI32View(
      view,
      analysis.records.tokenPtr,
      tokenCount * WASM_TOKEN_RECORD_I32_COUNT,
    ).slice();
  }
  const tape = new ExternalCursorTapeView(
    metadata,
    source,
    tokenRecords,
    ruleRecords,
    childRefs,
    fieldRecords,
  );
  const root = tape.cursorForRuleRef(0);
  if (incremental !== undefined) externalCursorTapeByRoot.set(root, tape);
  return root;
}

// Borrow a little-endian tape for one Wasm call. Anything retained by a
// document, token tape or cursor must own a copy before memory is reused.
function wasmI32View(
  view: DataView,
  ptr: number,
  count: number,
): Int32Array {
  if (hostLittleEndian) {
    return new Int32Array(view.buffer, ptr, count);
  }
  const output = new Int32Array(count);
  for (let index = 0; index < count; index++) {
    output[index] = view.getInt32(ptr + index * WASM_I32_BYTES, true);
  }
  return output;
}

function detectHostLittleEndian(): boolean {
  const bytes = new Uint8Array(4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 1, true);
  const words = new Int32Array(bytes.buffer);
  return words[0] === 1;
}

const externalCursorTapeByRoot = new WeakMap<
  RuleCursor,
  ExternalCursorTapeView
>();

interface ExternalIncrementalCursorTokens {
  readonly state: ExternalIncrementalLexState;
  readonly keptRecordIndices: Int32Array | null;
  readonly keptCount: number;
}

function cursorRecordIndex(
  tokens: ExternalIncrementalCursorTokens,
  tokenIndex: number,
): number {
  if (tokenIndex < 0 || tokenIndex >= tokens.keptCount) {
    throw new Error("Cursor references an unknown incremental token.");
  }
  if (tokens.keptRecordIndices === null) return tokenIndex;
  const raw = tokens.keptRecordIndices[tokenIndex];
  if (raw === undefined) {
    throw new Error("Incremental cursor token mapping is incomplete.");
  }
  return raw;
}

class ExternalRuleCursor implements RuleCursor {
  readonly type = "rule" as const;
  readonly name: string;
  readonly span: Span;
  readonly tokenRange: Span;
  readonly childCount: number;
  readonly #tape: ExternalCursorTapeView;
  readonly #ruleId: number;
  // Only the root has rule children. Regions start at a token or child edge.
  readonly #childStart: number | undefined;
  readonly #fieldStart: number;
  readonly #fieldCount: number;
  #childrenCache: readonly SyntaxCursor[] | undefined;

  constructor(
    tape: ExternalCursorTapeView,
    ruleId: number,
    name: string,
    span: Span,
    tokenRange: Span,
    childStart: number | undefined,
    childCount: number,
    fieldStart: number,
    fieldCount: number,
  ) {
    this.#tape = tape;
    this.#ruleId = ruleId;
    this.name = name;
    this.span = span;
    this.tokenRange = tokenRange;
    this.#childStart = childStart;
    this.childCount = childCount;
    this.#fieldStart = fieldStart;
    this.#fieldCount = fieldCount;
  }

  child(index: number): SyntaxCursor | undefined {
    if (
      typeof index !== "number" || (index | 0) !== index || index < 0 ||
      index >= this.childCount
    ) {
      return undefined;
    }
    return this.#tape.childForRule(this.#childStart, index);
  }

  children(): readonly SyntaxCursor[] {
    if (this.#childrenCache !== undefined) {
      return this.#childrenCache;
    }
    const count = this.childCount;
    const children: SyntaxCursor[] = new Array(count);
    for (let index = 0; index < count; index++) {
      const child = this.#tape.childForRule(this.#childStart, index);
      if (child === undefined) {
        throw new Error("Cursor child edge is missing.");
      }
      children[index] = child;
    }
    this.#childrenCache = children;
    return children;
  }

  field(name: string): CursorFieldValue | undefined {
    return this.#tape.fieldForRule(
      this.#ruleId,
      this.#fieldStart,
      this.#fieldCount,
      name,
    );
  }

  fieldArray(name: string): readonly CursorFieldValue[] {
    const value = this.#tape.fieldForRule(
      this.#ruleId,
      this.#fieldStart,
      this.#fieldCount,
      name,
    );
    if (Array.isArray(value)) return value;
    if (value === undefined || value === null) return [];
    return [value];
  }
}

// The strict-island materializer emits a flat root whose region rules are
// numbered in child order. Each region's token child edges are contiguous.
class ExternalCursorTapeView {
  private readonly ruleCache: (RuleCursor | undefined)[] = [];
  private readonly tokenCache: (TokenCursor | undefined)[] = [];

  constructor(
    private readonly metadata: ExternalRuntimeMetadata,
    private readonly source: string | ExternalSourceSnapshot,
    private readonly tokenRecords: Int32Array | ExternalIncrementalCursorTokens,
    private readonly ruleRecords: Int32Array,
    private readonly childRefs: Int32Array | undefined,
    private readonly fieldRecords: Int32Array,
    private readonly shifted = false,
  ) {}

  cursorForRuleRef(ref: number): RuleCursor {
    if ((ref & 1) === 1) {
      throw new Error("Expected a rule cursor reference.");
    }
    return this.ruleCursor(ref >>> 1);
  }

  rebindIncrementalTokens(
    source: ExternalSourceSnapshot,
    tokens: ExternalIncrementalCursorTokens,
    reuseCoordinates: boolean,
  ): RuleCursor | undefined {
    const previous = this.tokenRecords;
    if (
      previous instanceof Int32Array || previous.keptCount !== tokens.keptCount
    ) return;
    const tape = new ExternalCursorTapeView(
      this.metadata,
      source,
      tokens,
      this.ruleRecords,
      this.childRefs,
      this.fieldRecords,
      this.shifted || !reuseCoordinates,
    );
    const root = tape.cursorForRuleRef(0);
    externalCursorTapeByRoot.set(root, tape);
    return root;
  }

  private incrementalCoordinate(
    pending: ExternalIncrementalCursorTokens,
    tokenIndex: number,
    slot: 1 | 2,
  ): number {
    const recordIndex = cursorRecordIndex(pending, tokenIndex);
    const chunk = pending.state.chunkForToken(recordIndex);
    const base = (recordIndex - chunk.tokenStart) *
      WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
    const value = chunk.records[base + slot];
    if (value === undefined) {
      throw new Error("Incremental cursor token record is incomplete.");
    }
    return value + chunk.offsetDelta;
  }

  private ruleCursor(ruleIndex: number): RuleCursor {
    const cached = this.ruleCache[ruleIndex];
    if (cached !== undefined) return cached;
    const ruleRecords = this.ruleRecords;
    const base = ruleIndex * WASM_CURSOR_RULE_RECORD_I32_COUNT;
    if (
      base < 0 ||
      base + WASM_CURSOR_RULE_RECORD_I32_COUNT > ruleRecords.length
    ) {
      throw new Error("Cursor references an unknown rule node.");
    }
    const ruleId = ruleRecords[base];
    const name = this.metadata.ruleNames[ruleId];
    if (name === undefined) {
      throw new Error("Cursor references an unknown rule id.");
    }
    let spanStart = ruleRecords[base + 1];
    let spanEnd = ruleRecords[base + 2];
    const tokenStart = ruleRecords[base + 3];
    const tokenEnd = ruleRecords[base + 4];
    let childStart: number | undefined;
    if (ruleIndex !== 0) {
      if (this.childRefs === undefined) childStart = tokenStart;
      else childStart = ruleRecords[base + 5];
    }
    const childCount = ruleRecords[base + 6];
    const fieldStart = ruleRecords[base + 7];
    const fieldCount = ruleRecords[base + 8];
    if (this.shifted && !(this.tokenRecords instanceof Int32Array)) {
      if (ruleIndex === 0) {
        spanStart = 0;
        spanEnd = this.source.length;
      } else {
        spanStart = this.incrementalCoordinate(
          this.tokenRecords,
          tokenStart,
          1,
        );
        spanEnd = this.incrementalCoordinate(
          this.tokenRecords,
          tokenEnd - 1,
          2,
        );
      }
    }
    const span = { start: spanStart, end: spanEnd };
    const tokenRange = { start: tokenStart, end: tokenEnd };
    if (
      ruleIndex === 0 &&
      childCount !==
        this.ruleRecords.length / WASM_CURSOR_RULE_RECORD_I32_COUNT - 1
    ) {
      throw new Error("Strict island root has an invalid region count.");
    }
    const cursor = new ExternalRuleCursor(
      this,
      ruleId,
      name,
      span,
      tokenRange,
      childStart,
      childCount,
      fieldStart,
      fieldCount,
    );
    this.ruleCache[ruleIndex] = cursor;
    return cursor;
  }

  childForRule(childStart: number | undefined, index: number): SyntaxCursor {
    if (childStart === undefined) {
      return this.ruleCursor(index + 1);
    }
    if (this.childRefs === undefined) {
      return this.tokenCursor(childStart + index);
    }
    const ref = this.childRefs[childStart + index];
    if (ref === undefined || ref < 0 || (ref & 1) !== 1) {
      throw new Error("Cursor child edge is missing.");
    }
    return this.tokenCursor(ref >>> 1);
  }

  fieldForRule(
    ruleId: number,
    fieldStart: number,
    fieldCount: number,
    name: string,
  ): CursorFieldValue | undefined {
    const schema = this.metadata.fieldSchemas[ruleId];
    if (schema === undefined) return undefined;
    const config = schema[name];
    if (config === undefined) return undefined;
    let values: CursorFieldValue[] | undefined;
    if (config.array || config.valueArray) values = [];
    const records = this.fieldRecords;
    const end = (fieldStart + fieldCount) * WASM_CURSOR_FIELD_RECORD_I32_COUNT;
    for (
      let index = fieldStart * WASM_CURSOR_FIELD_RECORD_I32_COUNT;
      index < end;
      index += WASM_CURSOR_FIELD_RECORD_I32_COUNT
    ) {
      if (records[index] !== config.id) continue;
      const ref = records[index + 1];
      if (ref === undefined || ref < 0) {
        throw new Error("Cursor field value is missing a reference.");
      }
      const value = this.elementForRef(ref);
      if (values === undefined) return value;
      values.push(value);
    }
    if (values !== undefined) return values;
    if (config.nullable) return null;
    return undefined;
  }

  private tokenCursor(tokenIndex: number): TokenCursor {
    const cached = this.tokenCache[tokenIndex];
    if (cached !== undefined) return cached;
    const records = this.tokenRecords;
    let data: Int32Array;
    let base: number;
    let delta = 0;
    if (records instanceof Int32Array) {
      data = records;
      base = tokenIndex * WASM_TOKEN_RECORD_I32_COUNT;
    } else {
      const raw = cursorRecordIndex(records, tokenIndex);
      const chunk = records.state.chunkForToken(raw);
      data = chunk.records;
      delta = chunk.offsetDelta;
      base = (raw - chunk.tokenStart) * WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT;
    }
    const specIndex = data[base];
    const rawStart = data[base + 1];
    const rawEnd = data[base + 2];
    if (
      specIndex === undefined || rawStart === undefined || rawEnd === undefined
    ) throw new Error("Cursor references an unknown token.");
    const start = rawStart + delta;
    const end = rawEnd + delta;
    const spec = this.metadata.specs[specIndex];
    if (spec === undefined) {
      throw new Error("Cursor token references an unknown lexer spec.");
    }
    let text: string;
    let kind: string;
    if (spec.type === "literal") {
      kind = spec.value;
      text = spec.value;
    } else {
      if (spec.channel !== "main") {
        throw new Error("Cursor references an unknown named token.");
      }
      kind = spec.name;
      if (typeof this.source === "string") {
        text = this.source.slice(start, end);
      } else {
        text = this.source.sliceUnchecked(start, end);
      }
    }
    const cursor: TokenCursor = {
      type: "token",
      tokenType: spec.type,
      kind,
      text,
      span: { start, end },
      tokenIndex,
    };
    this.tokenCache[tokenIndex] = cursor;
    return cursor;
  }

  private elementForRef(ref: number): SyntaxCursor {
    if ((ref & 1) === 1) {
      return this.tokenCursor(ref >>> 1);
    }
    return this.ruleCursor(ref >>> 1);
  }
}

const externalOversizedSplitRemedy =
  "Split the input into smaller units and parse them separately.";

function externalOversizedInputMessage(
  sourceLength: number,
  requiredBytes: number,
  remedy: string,
): string {
  const limitBytes = WASM_MAX_PAGES * WASM_PAGE_BYTES;
  return `Parsing ${sourceLength} source units needs ${requiredBytes} bytes ` +
    `of WebAssembly memory, which exceeds the ${limitBytes} byte wasm32 ` +
    `address-space limit (${WASM_MAX_PAGES} pages). ${remedy}`;
}

function externalOversizedInputDiagnostic(
  source: string | ExternalSourceSnapshot,
  requiredBytes: number,
  remedy: string,
): ExternalParseDiagnostic {
  return externalParseDiagnostic(
    "PARSER_INPUT_TOO_LARGE",
    externalOversizedInputMessage(source.length, requiredBytes, remedy),
    { start: source.length, end: source.length },
  );
}

function externalOversizedLexInputDiagnostic(
  source: string,
  requiredBytes: number,
): ExternalLexDiagnostic {
  return {
    code: "PARSER_INPUT_TOO_LARGE",
    message: externalOversizedInputMessage(
      source.length,
      requiredBytes,
      "Split the input into smaller units and lex them separately.",
    ),
    span: { start: source.length, end: source.length },
  };
}

function externalInternalParserDiagnostic(
  error: unknown,
  span: { readonly start: number; readonly end: number },
): ExternalParseDiagnostic {
  let message: string;
  if (error instanceof Error) {
    message = error.message;
  } else {
    message = String(error);
  }
  return externalParseDiagnostic("PARSER_INTERNAL_ERROR", message, span);
}

function externalParseDiagnostic(
  code: ExternalParseDiagnostic["code"],
  message: string,
  span: { readonly start: number; readonly end: number },
  detail = 0,
): ExternalParseDiagnostic {
  const runtimeCode = externalDiagnosticCodeId(code);
  return {
    code,
    message,
    span,
    runtimeCode,
    runtimeDetail: detail,
    runtimeDetailKind: externalDiagnosticDetailKind(runtimeCode),
    runtimeDetailKindId: externalDiagnosticDetailKindId(runtimeCode),
  };
}

function externalDiagnosticCodeId(
  code: ExternalParseDiagnostic["code"],
): number {
  switch (code) {
    case "PARSE_LEXICAL_ERROR":
      return parserDiagnosticCodeParseLexicalError;
    case "PARSE_UNEXPECTED_TOKEN":
      return parserDiagnosticCodeParseUnexpectedToken;
    case "PARSE_TRAILING_INPUT":
      return parserDiagnosticCodeParseTrailingInput;
    case "PARSER_INTERNAL_ERROR":
      return parserDiagnosticCodeInternalError;
    case "PARSER_TRACE_LIMIT":
      return parserDiagnosticCodeTraceLimit;
    case "PARSER_AMBIGUOUS_PARSE":
      return parserDiagnosticCodeAmbiguousParse;
    case "PARSER_INPUT_TOO_LARGE":
      return parserDiagnosticCodeInputTooLarge;
  }
}

function externalDiagnosticDetailKind(
  runtimeCode: number,
): ExternalParseDiagnostic["runtimeDetailKind"] {
  switch (runtimeCode) {
    case parserDiagnosticCodeParseUnexpectedToken:
    case parserDiagnosticCodeParseTrailingInput:
      return "parser-state";
    default:
      return "none";
  }
}

function externalDiagnosticDetailKindId(runtimeCode: number): number {
  switch (runtimeCode) {
    case parserDiagnosticCodeParseUnexpectedToken:
    case parserDiagnosticCodeParseTrailingInput:
      return parserDiagnosticDetailKindParserState;
    default:
      return parserDiagnosticDetailKindNone;
  }
}

function externalUnexpectedCharacterSpan(
  source: string | ExternalSourceSnapshot,
  start: number,
  end: number,
): ExternalLexDiagnostic {
  return {
    code: "LEX_UNEXPECTED_CHARACTER",
    message: `Unexpected character ${
      JSON.stringify(source.slice(start, end))
    }.`,
    span: { start, end },
  };
}

function externalErrorToken(
  source: string | ExternalSourceSnapshot,
  start: number,
  end: number,
): Token {
  return {
    type: "error",
    text: source.slice(start, end),
    span: { start, end },
    channel: "error",
  };
}

function externalEofToken(offset: number): Token {
  return {
    type: "eof",
    text: "",
    span: { start: offset, end: offset },
    channel: "main",
  };
}

function externalPreserveTrivia(
  metadata: ExternalRuntimeMetadata,
  options: LexOptions | undefined,
): boolean {
  const value = options?.preserveTrivia;
  if (value === undefined) return metadata.defaultPreserveTrivia;
  if (typeof value !== "boolean") {
    throw new TypeError(
      `preserveTrivia must be a boolean, got '${String(value)}'.`,
    );
  }
  return value;
}

function externalMaxParserActions(value: number | undefined): number {
  if (value === undefined) return 1_000_000;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(
      `maxParserActions must be a positive safe integer, got '${
        String(value)
      }'.`,
    );
  }
  // An arena cannot hold more than i32::MAX records. Larger JS limits
  // would otherwise wrap to zero, a small positive value or a negative i32.
  return Math.min(value, 0x7fff_ffff);
}

function externalLexMemoCapacity(
  wasm: ExternalParserWasmExports,
  sourceLength: number,
): number {
  const wordsPerPosition = wasm.lex_memo_i32_per_position();
  const capacity = (sourceLength + 1) * wordsPerPosition;
  if (!Number.isSafeInteger(capacity) || capacity < 0) {
    throw new RangeError(
      `Wasm lexer memo capacity is invalid for ${sourceLength} source units and ${wordsPerPosition} words per position.`,
    );
  }
  return capacity;
}

function align(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

function validateStaticExternalWasmAbi(wasm: ExternalParserWasmExports): void {
  if (wasm.abi_version() !== WASM_ABI_VERSION) {
    throw new Error("Wasm ABI version does not match shared adapter.");
  }
  if (typeof wasm.lex_incremental !== "function") {
    throw new Error("Wasm ABI is missing the lex_incremental export.");
  }
  if (typeof wasm.analyze_island_records !== "function") {
    throw new Error("Wasm ABI is missing the analyze_island_records export.");
  }
  if (typeof wasm.materialize_island_records !== "function") {
    throw new Error(
      "Wasm ABI is missing the materialize_island_records export.",
    );
  }
  if (wasm.semantics_version() !== runtimeImplementationVersion) {
    throw new Error(
      "Wasm runtime semantics version does not match shared adapter.",
    );
  }
  if (wasm.max_pages() !== WASM_MAX_PAGES) {
    throw new Error("Wasm max page count does not match shared adapter.");
  }
  if (wasm.source_encoding() !== WASM_SOURCE_ENCODING_UTF16) {
    throw new Error("Wasm source encoding is not UTF-16.");
  }
  if (wasm.span_unit() !== WASM_SPAN_UNIT_UTF16) {
    throw new Error("Wasm span unit is not UTF-16.");
  }
  if (wasm.lex_result_i32_count() !== WASM_LEX_RESULT_I32_COUNT) {
    throw new Error("Wasm lex result width does not match shared adapter.");
  }
  if (wasm.token_record_i32_count() !== WASM_TOKEN_RECORD_I32_COUNT) {
    throw new Error("Wasm token record width does not match shared adapter.");
  }
  if (
    wasm.incremental_token_record_i32_count() !==
      WASM_INCREMENTAL_TOKEN_RECORD_I32_COUNT
  ) {
    throw new Error(
      "Wasm incremental token record width does not match shared adapter.",
    );
  }
  if (wasm.island_result_i32_count() !== WASM_ISLAND_RESULT_I32_COUNT) {
    throw new Error(
      "Wasm island result width does not match shared adapter.",
    );
  }
  if (wasm.host_ownership_model() !== WASM_HOST_OWNERSHIP_CALLER_MANAGED) {
    throw new Error("Wasm host ownership model does not match shared adapter.");
  }
  if (wasm.result_lifetime_model() !== WASM_RESULT_LIFETIME_CALLER_BUFFER) {
    throw new Error(
      "Wasm result lifetime model does not match shared adapter.",
    );
  }
}

function loadExternalWasmPlan(
  wasm: ExternalParserWasmExports,
  planBytes: Uint8Array,
  coreByteLength: number,
): number {
  const planPtr = wasm.plan_buffer_base();
  if (!Number.isSafeInteger(planPtr) || planPtr <= 0) {
    throw new Error("Wasm parser plan buffer base is invalid.");
  }
  if (planPtr % WASM_I32_BYTES !== 0) {
    throw new Error("Wasm parser plan buffer base is not i32-aligned.");
  }
  ensureExternalWasmCapacity(wasm.memory, planPtr + coreByteLength);
  new Uint8Array(wasm.memory.buffer, planPtr, coreByteLength).set(
    planBytes.subarray(0, coreByteLength),
  );
  const loaded = wasm.load_plan(planPtr, coreByteLength);
  if (loaded !== 1) {
    throw new Error("Wasm parser rejected parser plan bytes.");
  }
  return planPtr;
}

function validateLoadedExternalWasmAbi(
  wasm: ExternalParserWasmExports,
  parserPlanVersionToMatch: number,
  planPtr: number,
  coreByteLength: number,
): number {
  if (wasm.plan_version() !== parserPlanVersionToMatch) {
    throw new Error("Wasm parser plan version does not match shared adapter.");
  }
  const inputBase = wasm.input_base();
  if (inputBase < 0) {
    throw new Error("Wasm input base is invalid.");
  }
  if (inputBase < planPtr + coreByteLength) {
    throw new Error("Wasm input base overlaps the loaded core plan.");
  }
  return inputBase;
}

function externalWasmCapacityFits(requiredBytes: number): boolean {
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0) {
    return false;
  }
  return Math.ceil(requiredBytes / WASM_PAGE_BYTES) <= WASM_MAX_PAGES;
}

function ensureExternalWasmCapacity(
  memory: WebAssembly.Memory,
  requiredBytes: number,
): void {
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes < 0) {
    throw new RangeError("requiredBytes must be a non-negative safe integer.");
  }
  if (requiredBytes <= memory.buffer.byteLength) {
    return;
  }
  const requiredPages = Math.ceil(requiredBytes / WASM_PAGE_BYTES);
  if (requiredPages > WASM_MAX_PAGES) {
    throw new RangeError("Wasm parser plan exceeds maximum memory pages.");
  }
  const currentPages = memory.buffer.byteLength / WASM_PAGE_BYTES;
  memory.grow(requiredPages - currentPages);
}

function writeExternalWasmSourceRange(
  view: DataView,
  sourcePtr: number,
  source: string,
  start: number,
  end: number,
  targetStart = start,
): void {
  if (hostLittleEndian) {
    const length = end - start;
    const units = new Uint16Array(
      view.buffer,
      sourcePtr + targetStart * WASM_UTF16_UNIT_BYTES,
      length,
    );
    if (start === 0) {
      for (let index = 0; index < length; index++) {
        units[index] = source.charCodeAt(index);
      }
    } else {
      for (let index = 0; index < length; index++) {
        units[index] = source.charCodeAt(start + index);
      }
    }
    return;
  }
  for (let index = start; index < end; index++) {
    view.setUint16(
      sourcePtr + (targetStart + index - start) * WASM_UTF16_UNIT_BYTES,
      source.charCodeAt(index),
      true,
    );
  }
}
