export const GPU_FRONTEND_FORMAT: GpuFrontendPlan["format"] =
  "baba-gpu-frontend";
export const GPU_FRONTEND_PLAN_VERSION: GpuFrontendPlan["version"] = 3;
export const GPU_FRONTEND_SEMANTICS: GpuFrontendPlan["semantics"] =
  "baba-gpu-frontend-v3";

export const MAX_CONTRACTION_ROUNDS = 33;
// Two 256-chunk summary tables, entry states, and scan storage fit the
// WebGPU-guaranteed 16 KiB workgroup-storage limit at seven states.
export const MAX_PARALLEL_CHUNK_STATES = 7;

export const GPU_FRONTEND_HEADER_WORDS = 40;
export const GPU_FRONTEND_TOKEN_WORDS = 4;
export const GPU_FRONTEND_NODE_WORDS = 8;
export const GPU_FRONTEND_EDGE_WORDS = 4;
export const GPU_FRONTEND_CANDIDATE_WORDS = 16;
export const GPU_FRONTEND_DIAGNOSTIC_WORDS = 8;

export const GPU_FRONTEND_STATUS_SUCCESS = 0;
export const GPU_FRONTEND_DIAGNOSTIC_LEXICAL = 1;
export const GPU_FRONTEND_DIAGNOSTIC_DELIMITER = 2;
export const GPU_FRONTEND_DIAGNOSTIC_SYNTAX = 3;
export const GPU_FRONTEND_DIAGNOSTIC_TOKEN_CAPACITY = 4;
export const GPU_FRONTEND_DIAGNOSTIC_NODE_CAPACITY = 5;
export const GPU_FRONTEND_DIAGNOSTIC_EDGE_CAPACITY = 6;
export const GPU_FRONTEND_DIAGNOSTIC_DUPLICATE_BINDING = 7;
export const GPU_FRONTEND_DIAGNOSTIC_UNKNOWN_REFERENCE = 8;
export const GPU_FRONTEND_DIAGNOSTIC_REFERENCE_CYCLE = 9;
export const GPU_FRONTEND_DIAGNOSTIC_INTEGER_BOUNDS = 10;
export const GPU_FRONTEND_DIAGNOSTIC_REPEAT_LIMIT = 11;
export const GPU_FRONTEND_DIAGNOSTIC_DEPTH_CAPACITY = 12;
export const GPU_FRONTEND_DIAGNOSTIC_HISTORY_CAPACITY = 13;

export interface GpuFrontendDiagnosticRecord {
  readonly code: number;
  readonly start: number;
  readonly end: number;
  readonly subjectId: number;
  readonly parameter0: number;
  readonly parameter1: number;
}

// The device and CPU mark rejected tokens in their unused spec word.
// Preserve the public token index, which excludes unmatched code points.
export function tokenDiagnostics(
  tokens: Int32Array,
  source: string | Uint16Array,
): GpuFrontendDiagnosticRecord[] {
  const diagnostics: GpuFrontendDiagnosticRecord[] = [];
  let skipped = 0;
  for (let i = 0; i < tokens.length; i += GPU_FRONTEND_TOKEN_WORDS) {
    const spec = tokens[i + 3];
    if (spec >= 0) continue;
    const start = tokens[i + 1];
    const end = tokens[i + 2];
    if (spec === -1) {
      let unit: number;
      if (typeof source === "string") unit = source.charCodeAt(start);
      else unit = source[start];
      diagnostics.push({
        code: GPU_FRONTEND_DIAGNOSTIC_LEXICAL,
        start,
        end,
        subjectId: start,
        parameter0: unit,
        parameter1: 0,
      });
      skipped++;
    } else {
      // Even magnitudes denote a closer. Odd ones denote a missing closer.
      let actual = tokens[i];
      if ((spec & 1) !== 0) actual = -1;
      diagnostics.push({
        code: GPU_FRONTEND_DIAGNOSTIC_DELIMITER,
        start,
        end,
        subjectId: i / GPU_FRONTEND_TOKEN_WORDS - skipped,
        parameter0: (-spec >>> 1) - 2,
        parameter1: actual,
      });
    }
    if (diagnostics.length === 1024) break;
  }
  return diagnostics;
}

/** Decoded GPU frontend section of a parser plan. */
export interface GpuFrontendPlan {
  /** Section identifier. */
  readonly format: "baba-gpu-frontend";
  /** Wire format revision. */
  readonly version: 3;
  /** Execution contract. */
  readonly semantics: "baba-gpu-frontend-v3";
  /** Throughput profile selected at compile time. */
  readonly throughput: "general" | "strict";
  /** Entry in the island array. */
  readonly rootIsland: number;
  /** Terminal ID by lexer spec, or -1 for trivia. */
  readonly terminalClassification: readonly number[];
  /** Region delimiters by island. */
  readonly boundaries: readonly (
    | { readonly kind: "root" }
    | {
      readonly kind: "paired";
      readonly openTerminal: number;
      readonly closeTerminal: number;
    }
    | { readonly kind: "terminated"; readonly terminal: number }
    | {
      readonly kind: "separated";
      readonly openTerminal: number;
      readonly closeTerminal: number;
      readonly separatorTerminal: number;
    }
  )[];
  /** Region discovery, state tables and scratch allocation factors. */
  readonly execution: {
    readonly locators: readonly {
      readonly island: number;
      readonly startTerminals: readonly number[];
      readonly boundary: GpuFrontendPlan["boundaries"][number];
    }[];
    readonly rootAnchors: readonly {
      readonly island: number;
      readonly startTerminals: readonly number[];
      readonly priority: number;
    }[];
    readonly rootLoop:
      | { readonly island: number; readonly state: number }
      | null;
    readonly longRegions: readonly {
      readonly island: number;
      readonly stateCount: number;
    }[];
    /** Rows by island state, columns by terminal then island. */
    readonly denseTransitions: {
      readonly terminalSymbols: number;
      readonly symbols: number;
      readonly rows: number;
      readonly targets: readonly number[];
      readonly fields: readonly number[];
      readonly kinds: readonly number[];
    };
    readonly contractions: readonly {
      readonly island: number;
      readonly placeholderPriority: readonly number[];
    }[];
    readonly bounds: {
      readonly regionsPerToken: number;
      readonly candidatesPerToken: number;
      readonly summariesPerCandidate: number;
      readonly nodesPerToken: number;
      readonly edgesPerToken: number;
      readonly diagnosticsPerToken: number;
    };
  };
  /** Transducers over terminals and contracted child islands. */
  readonly islands: readonly {
    readonly id: number;
    readonly ruleId: number;
    readonly ruleName: string;
    readonly startState: number;
    readonly states: readonly {
      readonly id: number;
      readonly accepting: boolean;
      readonly transitions: readonly {
        readonly inputKind: "terminal" | "island";
        readonly input: number;
        readonly target: number;
        readonly emit: {
          readonly kind: "token" | "placeholder";
          readonly field: number;
        };
      }[];
    }[];
  }[];
  /** Host operations with resolved rule and field IDs. */
  readonly semanticRecipes: readonly {
    readonly ruleId: number;
    readonly opcode: string;
    readonly fields: readonly (GpuFrontendPlan["primitives"][number] & {
      readonly field: number;
    })[];
  }[];
  /** Primitive name mappings. */
  readonly primitives: readonly {
    readonly source: string;
    readonly target: string;
  }[];
  /** Operator name mappings. */
  readonly operators: GpuFrontendPlan["primitives"];
  /** Rules introducing scopes. */
  readonly scopes: readonly number[];
  /** Declared symbol namespaces. */
  readonly namespaces: readonly string[];
  /** Rules defining names. */
  readonly binders: readonly number[];
  /** Rules referring to names. */
  readonly references: readonly number[];
  /** Pattern rule IDs. */
  readonly patterns: readonly number[];
  /** Type entry rule IDs. */
  readonly typeEntries: readonly number[];
  /** Output allocation factors. */
  readonly capacity: {
    readonly nodesPerToken: number;
    readonly edgesPerToken: number;
    readonly constraintsPerNode: number;
  };
  /** Compiler totals and worst-case allocation bounds. */
  readonly statistics: {
    readonly lexerStates: number;
    readonly islandStates: number;
    readonly islandTransitions: number;
    readonly semanticOpcodes: number;
    readonly maxNodesPerToken: number;
    readonly maxEdgesPerToken: number;
    readonly maxConstraintsPerNode: number;
    readonly locatorCount: number;
    readonly denseTransitionBytes: number;
    readonly maxCandidateMultiplicity: number;
    readonly contractionRounds: number;
    readonly regionScratchPerToken: number;
    readonly candidateScratchPerToken: number;
    readonly summaryScratchPerToken: number;
    readonly nodeScratchPerToken: number;
    readonly edgeScratchPerToken: number;
    readonly diagnosticScratchPerToken: number;
    readonly packedBytes: number;
  };
}

// Internal compiler names for parts of the public schema.
export type GpuFrontendBoundaryPlan = GpuFrontendPlan["boundaries"][number];
export type GpuFrontendCapacityPlan = GpuFrontendPlan["capacity"];
export type GpuFrontendExecutionPlan = GpuFrontendPlan["execution"];
export type GpuFrontendContractionPlan =
  GpuFrontendExecutionPlan["contractions"][number];
export type GpuFrontendLocatorPlan =
  GpuFrontendExecutionPlan["locators"][number];
export type GpuFrontendLongRegionPlan =
  GpuFrontendExecutionPlan["longRegions"][number];
export type GpuFrontendRootLoopPlan = NonNullable<
  GpuFrontendExecutionPlan["rootLoop"]
>;
export type GpuIslandTransducerPlan = GpuFrontendPlan["islands"][number];
export type GpuIslandStatePlan = GpuIslandTransducerPlan["states"][number];
export type GpuIslandTransitionPlan = GpuIslandStatePlan["transitions"][number];
export type GpuIslandEmitPlan = GpuIslandTransitionPlan["emit"];
export type GpuSemanticMappingPlan = GpuFrontendPlan["primitives"][number];
export type GpuSemanticRecipePlan = GpuFrontendPlan["semanticRecipes"][number];
export type GpuSemanticFieldPlan = GpuSemanticRecipePlan["fields"][number];
export type GpuFrontendRootAnchorPlan =
  GpuFrontendExecutionPlan["rootAnchors"][number];
export type GpuFrontendDenseTransitionPlan =
  GpuFrontendExecutionPlan["denseTransitions"];
export type GpuFrontendExecutionBoundsPlan = GpuFrontendExecutionPlan["bounds"];
export type GpuFrontendStatistics = GpuFrontendPlan["statistics"];
