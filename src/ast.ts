/** A half-open range in UTF-16 code units with one-based lines and columns. */
export interface SourceSpan {
  /** Zero-based inclusive source offset. */
  start: number;
  /** Zero-based exclusive source offset. */
  end: number;
  /** One-based source line. */
  line: number;
  /** One-based source column. */
  column: number;
}

/** Optional metadata for generation and query emission. */
export interface BabaMetadata {
  /** Metadata schema version. Defaults to 2. */
  version?: 2;
  /** Extra tokens or rules accepted between Tree-sitter tokens. */
  extras?: TreeSitterExtra[];
  /** Token used by Tree-sitter for keyword extraction. */
  word?: string;
  /** Rule names emitted as Tree-sitter supertypes. */
  supertypes?: string[];
  /** Tree-sitter conflict rule groups. */
  conflicts?: string[][];
  /** Rule names emitted in Tree-sitter's inline list. */
  inline?: string[];
  /** Query generation metadata. */
  queries?: TreeSitterQueriesMetadata;
  /** Per-rule Tree-sitter shaping metadata. */
  rules?: Record<string, TreeSitterRuleMetadata>;
  /** Opt-in deterministic island frontend compiled into parser.plan. */
  gpuFrontend?: GpuFrontendMetadata;
}

/** Versioned metadata for the island-regular GPU frontend runtime section. */
export interface GpuFrontendMetadata {
  /** GPU frontend runtime-section version. */
  version: 3;
  /** Selects additional compiler proofs for the root-segment fast path. */
  throughput?: "strict";
  /** Root island rule. Must match the generated parser root rule. */
  root: string;
  /** Rules compiled as independently executable syntax islands. */
  islands: GpuFrontendIslandMetadata[];
  /** Shared semantic recipes interpreted by both CPU and GPU backends. */
  semantics: GpuFrontendSemanticMetadata;
  /** Optional compiler and runtime-plan limits. */
  limits?: GpuFrontendLimitMetadata;
}

/** An independently parsed region of the input. */
export interface GpuFrontendIslandMetadata {
  /** Name of the rule that parses this region. */
  rule: string;
  /** How to locate the region in the token stream. */
  boundary: GpuFrontendBoundaryMetadata;
}

/** Delimiter names or literals identifying an island in the token stream. */
export type GpuFrontendBoundaryMetadata =
  | { kind: "root" }
  | { kind: "paired"; open: string; close: string }
  | { kind: "terminated"; terminal: string }
  | {
    kind: "separated";
    open: string;
    close: string;
    separator: string;
  };

/** Semantic roles recorded in the frontend plan. */
export interface GpuFrontendSemanticMetadata {
  /** Recipes by grammar rule name. */
  rules: Record<string, GpuFrontendRuleSemanticMetadata>;
  /** Primitive names mapped to operations. */
  primitives?: Record<string, string>;
  /** Operator spellings mapped to operations. */
  operators?: Record<string, string>;
  /** Rules that introduce scopes. */
  scopes?: string[];
  /** Names of distinct binding namespaces. */
  namespaces?: string[];
  /** Rules that introduce names. */
  binders?: string[];
  /** Rules that reference names. */
  references?: string[];
  /** Rules that match patterns. */
  patterns?: string[];
  /** Rules that introduce type information. */
  typeEntries?: string[];
}

/** How to interpret one matched rule. */
export interface GpuFrontendRuleSemanticMetadata {
  /** Operation to emit for the rule. */
  opcode: string;
  /** Semantic roles keyed by grammar field name. */
  fields?: Record<string, string>;
}

/** Optional bounds for frontend compilation. Use positive safe integers. */
export interface GpuFrontendLimitMetadata {
  /** Lexer DFA states. */
  maxLexerStates?: number;
  /** Maximum expression visits per island, including each inlined helper. */
  maxIslandExpressions?: number;
  /** Total states across all islands. */
  maxIslandStates?: number;
  /** Total transitions across all islands. */
  maxIslandTransitions?: number;
  /** Number of rule recipes. */
  maxSemanticOpcodes?: number;
  /** UTF-8 bytes in the serialized frontend plan. */
  maxPlanBytes?: number;
  /** Maximum device contraction passes available to nested island chains. */
  maxContractionRounds?: number;
  /** Output nodes per input token. */
  maxNodesPerToken?: number;
  /** Output edges per input token. */
  maxEdgesPerToken?: number;
  /** Semantic constraints per output node. */
  maxConstraintsPerNode?: number;
}

/** A structured baba diagnostic. */
export interface Diagnostic {
  /** Stable machine-readable diagnostic code. */
  code: string;
  /** Human-readable diagnostic message. */
  message: string;
  /** Diagnostic severity. Defaults to error for thrown diagnostics. */
  severity?: "error" | "warning" | "information";
  /** Backend that produced the diagnostic, when backend-specific. */
  backend?: "tree-sitter" | string;
  /** Optional grammar source span. */
  span?: SourceSpan;
  /** Optional metadata object path. */
  path?: string;
  /** Optional source line for span diagnostics. */
  sourceLine?: string;
  /** Related source locations that help explain the diagnostic. */
  related?: readonly {
    message: string;
    span: SourceSpan;
  }[];
}

/** Result returned by the grammar parser. */
export interface GrammarParseResult {
  /** Parsed grammar when enough structure was present to build one. */
  grammar?: GrammarDocument;
  /** Structured syntax diagnostics collected without semantic analysis. */
  diagnostics: Diagnostic[];
}

/** A parsed grammar source document. */
export interface GrammarDocument {
  /** Optional `grammar Name` header. */
  name?: string;
  /** Top-level declarations in source order. */
  declarations: GrammarDeclaration[];
  /** Source span covering the complete grammar source. */
  span: SourceSpan;
}

/** Top-level grammar declaration. */
export type GrammarDeclaration =
  | GrammarTokenDeclaration
  | GrammarModeDeclaration
  | GrammarLayoutDeclaration
  | GrammarExportDeclaration
  | GrammarImportDeclaration
  | GrammarModuleDeclaration
  | GrammarExtensionDeclaration
  | GrammarRule;

/** Common source location and discriminant for grammar syntax nodes. */
export interface GrammarNode<Kind extends string = string> {
  /** Tag used to narrow a syntax union. */
  kind: Kind;
  /** Range in the original grammar source. */
  span: SourceSpan;
}

/** Token, skip, or contextual keyword declaration. */
export interface GrammarTokenDeclaration
  extends GrammarNode<"token" | "skip" | "contextual"> {
  /** Terminal name used in rules. */
  name: string;
  /** Literal or regular expression to match. */
  pattern: GrammarTerminalPattern;
  /** Higher values win ties at the same match length. */
  priority?: number;
  /** Declared output channel. */
  channel?: string;
  /** Lexer mode in which the token is active. */
  mode?: string;
  /** Mode change after a match. */
  transition?: GrammarModeTransition;
}

/** Lexer-mode transition attached to a terminal declaration. */
export type GrammarModeTransition =
  | { kind: "push"; mode: string; span: SourceSpan }
  | { kind: "mode"; mode: string; span: SourceSpan }
  | { kind: "pop"; span: SourceSpan };

/** Lexer mode declaration. */
export interface GrammarModeDeclaration extends GrammarNode<"mode"> {
  /** Mode name used by transitions. */
  name: string;
  /** Tokens in this mode, in source order. */
  declarations: GrammarTokenDeclaration[];
}

/** Optional layout rule declaration. */
export interface GrammarLayoutDeclaration extends GrammarNode<"layout"> {
  /** Layout name. */
  name: string;
  /** Pattern defining the layout. */
  expression: GrammarExpression;
}

/** A literal or regex terminal pattern. */
export type GrammarTerminalPattern =
  | { kind: "regex"; pattern: string; span: SourceSpan }
  | { kind: "literal"; value: string; span: SourceSpan };

/** Exported grammar symbol declaration. */
export interface GrammarExportDeclaration extends GrammarNode<"export"> {
  /** Symbol to export. */
  name: string;
}

/** Imported grammar module declaration. */
export interface GrammarImportDeclaration extends GrammarNode<"import"> {
  /** Imported module specifier. */
  source: string;
}

/** Named grammar module declaration. */
export interface GrammarModuleDeclaration extends GrammarNode<"module"> {
  /** Declared module name. */
  name: string;
}

/** Extension declaration for grammar extension points. */
export interface GrammarExtensionDeclaration extends GrammarNode<"extend"> {
  /** Name of the extension point. */
  target: string;
  /** Expression supplied by the extension. */
  expression: GrammarExpression;
}

/** Parser rule declaration. */
export interface GrammarRule extends GrammarNode<"rule"> {
  /** Rule name used by references. */
  name: string;
  /** Annotations in source order. */
  annotations: GrammarRuleAnnotation[];
  /** Rule body. */
  expression: GrammarExpression;
}

/** Rule-level syntax annotation. */
export interface GrammarRuleAnnotation extends GrammarNode<"sync"> {
  /** Synchronization pattern. */
  expression: GrammarExpression;
}

/** Grammar expression node. */
export type GrammarExpression =
  | {
    kind: "field";
    name: string;
    expression: GrammarExpression;
    span: SourceSpan;
  }
  | { kind: "ref"; name: string; span: SourceSpan }
  | { kind: "literal"; value: string; span: SourceSpan }
  | { kind: "sequence"; items: GrammarExpression[]; span: SourceSpan }
  | { kind: "choice"; options: GrammarExpression[]; span: SourceSpan }
  | { kind: "optional"; expression: GrammarExpression; span: SourceSpan }
  | { kind: "repeat"; expression: GrammarExpression; span: SourceSpan }
  | { kind: "repeat1"; expression: GrammarExpression; span: SourceSpan }
  | {
    kind: "separated";
    item: GrammarExpression;
    separator: GrammarExpression;
    span: SourceSpan;
  }
  | {
    kind: "constructor";
    expression: GrammarExpression;
    name: string;
    arguments: string[];
    span: SourceSpan;
  }
  | {
    kind: "expressionIsland";
    atom: GrammarExpression;
    operators: GrammarExpressionOperator[];
    span: SourceSpan;
  };

/** Expression-island operator declaration. */
export interface GrammarExpressionOperator
  extends GrammarNode<"infix" | "prefix" | "postfix"> {
  /** Grouping for operators of equal precedence. */
  associativity?: "left" | "right" | "none";
  /** Binding strength. */
  precedence: number;
  /** Operator spelling or pattern. */
  token: GrammarTerminalPattern;
}

/** Output target selected for a generation run. */
export type GenerateTarget = "wasm" | "tree-sitter";

/** Planning options for the standalone Wasm runtime. */
export interface WasmRuntimePlanningOptions {
  /** Preserve skip-token matches as trivia tokens. Defaults to true. */
  preserveTrivia?: boolean;
  /** Maximum generated lexer DFA state count. Defaults to 50,000. */
  lexerStateLimit?: number;
  /** Maximum regex source length in UTF-16 code units per token pattern. Defaults to unlimited. */
  regexSourceLengthLimit?: number;
  /** Maximum nested regex group depth per token pattern. Defaults to 256. */
  regexNestingLimit?: number;
  /** Maximum regex AST node count per token pattern. Defaults to 100,000. */
  regexAstNodeLimit?: number;
  /** Maximum regex bounded-repeat expansion count. Defaults to 10,000. */
  regexBoundedRepeatLimit?: number;
  /** Maximum regex NFA state count per planning operation. Defaults to 100,000. */
  regexNfaStateLimit?: number;
  /** Maximum regex DFA state count per planning operation. Defaults to 50,000. */
  regexDfaStateLimit?: number;
  /** Maximum DFA product states explored during overlap analysis. Defaults to 250,000. */
  regexOverlapStateLimit?: number;
  /** Maximum token/literal pairs compared during overlap analysis. Defaults to unlimited. */
  regexOverlapPairLimit?: number;
  /** Maximum nested grammar expression depth during grammar analysis. Defaults to 1,024. */
  grammarExpressionDepthLimit?: number;
  /** Maximum runtime-planning diagnostics returned before a summary is appended. Defaults to unlimited. */
  diagnosticLimit?: number;
}

/** Options for the standalone Wasm lexer/parser target. */
export interface WasmTargetOptions extends WasmRuntimePlanningOptions {
  /** Relative directory inside the generated bundle. Defaults to `wasm`. */
  directory?: string;
  /** Maximum generated Wasm adapter/source bytes. Defaults to unlimited. */
  generatedByteLimit?: number;
  /** Emit informational Wasm planning statistics. */
  reportStats?: boolean;
}

/** Options for the stable high-level `generate` API. */
export interface GenerateOptions {
  /** Language/grammar name. */
  name?: string;
  /** Root grammar rule. Defaults to the first rule. */
  rootRule?: string;
  /** Optional generation metadata. */
  metadata?: BabaMetadata;
  /** Output targets. Defaults to ["wasm"]. */
  targets?: readonly GenerateTarget[];
  /** Standalone Wasm target options. */
  wasm?: WasmTargetOptions;
}

/** Options for the nonthrowing compiler API. */
export interface CompileOptions extends GenerateOptions {}

/** Nonthrowing compiler result. */
export interface CompileResult {
  /** All diagnostics collected while analyzing and planning targets. */
  diagnostics: readonly Diagnostic[];
  /** Present only when no error diagnostics were produced. */
  bundle?: GeneratedBundle;
}

/** Options for grammar and target validation without output generation. */
export interface ValidateOptions {
  /** Root grammar rule. Defaults to the first rule. */
  rootRule?: string;
  /** Optional generation metadata. */
  metadata?: BabaMetadata;
  /** Output targets to validate. Defaults to ["wasm"]. */
  targets?: readonly GenerateTarget[];
  /** Standalone Wasm target options. */
  wasm?: WasmTargetOptions;
}

/** One generated file. */
export type GeneratedFile =
  | {
    /** POSIX-style relative output path. */
    readonly path: string;
    /** File category. */
    readonly kind: "source" | "query" | "config" | "test" | "docs";
    /** Text encoding. */
    readonly encoding: "utf-8";
    /** File contents. */
    readonly content: string;
  }
  | {
    /** POSIX-style relative output path. */
    readonly path: string;
    /** File category. */
    readonly kind: "binary";
    /** Binary encoding. */
    readonly encoding: "binary";
    /** File contents. */
    readonly content: Uint8Array;
  };

/** Generated file bundle. */
export interface GeneratedBundle {
  /** Deterministically sorted generated files. */
  files: GeneratedFile[];
  /** Relative paths the writer should remove when absent from this bundle. */
  cleanupPaths?: string[];
  /** Non-fatal diagnostics produced while generating the bundle. */
  diagnostics?: Diagnostic[];
}

/** Query generation metadata. */
export interface TreeSitterQueriesMetadata {
  /** Highlight capture query entries. */
  highlights?: TreeSitterCaptureQueryMetadata;
  /** Locals capture query entries. */
  locals?: TreeSitterCaptureQueryEntry[];
  /** Fold capture query entries. */
  folds?: TreeSitterCaptureQueryEntry[];
  /** Indentation capture query entries. */
  indents?: TreeSitterCaptureQueryEntry[];
  /** Tag capture query entries. */
  tags?: TreeSitterCaptureQueryEntry[];
  /** Textobject capture query entries. */
  textobjects?: TreeSitterCaptureQueryEntry[];
  /** Rainbow bracket query settings. */
  rainbows?: TreeSitterRainbowsMetadata;
  /** Injection query settings. */
  injections?: TreeSitterInjectionQueryEntry[];
}

/** One named capture or a complete query pattern. */
export type TreeSitterCaptureQueryEntry =
  | TreeSitterCaptureMetadata
  | TreeSitterRawQueryMetadata;

/** Highlight captures and automatic inference settings. */
export interface TreeSitterCaptureQueryMetadata {
  /** Explicit entries in emission order. */
  entries: TreeSitterCaptureQueryEntry[];
  /** Control which highlights Baba infers. */
  defaults?: {
    /** Use rich inference by default. */
    mode?: "rich" | "minimal";
    /** Skip matching inferred captures. */
    suppress?: TreeSitterCaptureSelectorMetadata[];
    /** Mark gaps in highlight coverage as intentional. */
    ignore?: (TreeSitterCaptureSelectorMetadata & { parent: string })[];
  };
}

/** A complete Tree-sitter query. */
export interface TreeSitterRawQueryMetadata {
  /** Pattern emitted verbatim. */
  pattern: string;
}

/** Match a node or a literal, optionally within a parent. */
export interface TreeSitterCaptureSelectorMetadata {
  /** Parent syntax node that must contain the selected child. */
  parent?: string;
  /** Parent field name that must contain the selected child. Requires `parent`. */
  field?: string;
  /** Node name to select. Mutually exclusive with `literal`. */
  node?: string;
  /** Literal terminal to select. Mutually exclusive with `node`. */
  literal?: string;
}

/** A metadata-driven tree-sitter query capture. */
export interface TreeSitterCaptureMetadata
  extends TreeSitterCaptureSelectorMetadata {
  /** Capture name without the leading `@`. */
  capture: string;
}

/** Rainbow bracket query settings. */
export interface TreeSitterRainbowsMetadata {
  /** Node names that should receive the rainbow scope capture. */
  scopes?: string[];
  /** Literal bracket tokens that should receive the rainbow bracket capture. */
  brackets?: string[];
  /** Raw tree-sitter query patterns emitted before generated rainbows. */
  patterns?: string[];
}

/** A language injection or a complete query pattern. */
export type TreeSitterInjectionQueryEntry =
  | TreeSitterInjectionMetadata
  | TreeSitterRawQueryMetadata;

/** Injection query settings for one embedded-language node. */
export interface TreeSitterInjectionMetadata {
  /** Node name captured as injection content. */
  node: string;
  /** Tree-sitter injection language name. */
  language: string;
}

/** A Tree-sitter extra token or rule. */
export type TreeSitterExtra =
  | { kind: "regex"; value: string }
  | { kind: "rule"; name: string };

/** Per-rule Tree-sitter shaping metadata. */
export interface TreeSitterRuleMetadata {
  /** Token wrapper for the rendered rule. */
  token?: TreeSitterRuleToken;
  /** Precedence wrapper for the rendered rule. */
  wrap?: TreeSitterRuleWrap;
  /** Root or named-field path rewrites. */
  paths?: Record<string, TreeSitterPathMetadata>;
}

/** Tree-sitter token wrapper metadata. */
export type TreeSitterRuleToken =
  | { kind: "token" }
  | { kind: "token.immediate" };

/** Tree-sitter precedence wrapper metadata. */
export type TreeSitterRuleWrap =
  | { kind: "prec"; value: number }
  | { kind: "prec.left"; value?: number }
  | { kind: "prec.right"; value?: number };

/** Tree-sitter metadata applied to an expression path. */
export interface TreeSitterPathMetadata {
  /** Field name to apply at this path. */
  field?: string;
  /** Precedence wrapper to apply at this path. */
  wrap?: TreeSitterRuleWrap;
  /** Alias this path as a reference to an existing rule. */
  alias_ref?: string;
  /** Alias this path as a new named node. */
  alias_node?: string;
  /** Render this path inline rather than as a node reference. */
  inline_path?: boolean;
  /** Hide the node produced at this path. */
  hidden_path?: boolean;
}
