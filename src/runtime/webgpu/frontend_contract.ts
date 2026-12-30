export const GPU_FRONTEND_FORMAT = "baba-gpu-frontend" as const;
export const GPU_FRONTEND_PLAN_VERSION = 3 as const;
export const GPU_FRONTEND_SEMANTICS = "baba-gpu-frontend-v3" as const;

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

export interface GpuFrontendDiagnosticRecord {
  readonly code: number;
  readonly start: number;
  readonly end: number;
  readonly subjectId: number;
  readonly parameter0: number;
  readonly parameter1: number;
}

export interface GpuFrontendPlan {
  readonly format: typeof GPU_FRONTEND_FORMAT;
  readonly version: typeof GPU_FRONTEND_PLAN_VERSION;
  readonly semantics: typeof GPU_FRONTEND_SEMANTICS;
  readonly throughput: "general" | "strict";
  readonly rootIsland: number;
  readonly terminalClassification: readonly number[];
  readonly boundaries: readonly GpuFrontendBoundaryPlan[];
  readonly execution: GpuFrontendExecutionPlan;
  readonly islands: readonly GpuIslandTransducerPlan[];
  readonly semanticRecipes: readonly GpuSemanticRecipePlan[];
  readonly primitives: readonly GpuSemanticMappingPlan[];
  readonly operators: readonly GpuSemanticMappingPlan[];
  readonly scopes: readonly number[];
  readonly namespaces: readonly string[];
  readonly binders: readonly number[];
  readonly references: readonly number[];
  readonly patterns: readonly number[];
  readonly typeEntries: readonly number[];
  readonly capacity: GpuFrontendCapacityPlan;
  readonly statistics: GpuFrontendStatistics;
}

export type GpuFrontendBoundaryPlan =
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
  };

export interface GpuIslandTransducerPlan {
  readonly id: number;
  readonly ruleId: number;
  readonly ruleName: string;
  readonly startState: number;
  readonly states: readonly GpuIslandStatePlan[];
}

export interface GpuIslandStatePlan {
  readonly id: number;
  readonly accepting: boolean;
  readonly transitions: readonly GpuIslandTransitionPlan[];
}

export interface GpuIslandTransitionPlan {
  readonly inputKind: "terminal" | "island";
  readonly input: number;
  readonly target: number;
  readonly emit: GpuIslandEmitPlan;
}

export interface GpuIslandEmitPlan {
  readonly kind: "token" | "placeholder";
  readonly field: number;
}

export interface GpuFrontendExecutionPlan {
  readonly locators: readonly GpuFrontendLocatorPlan[];
  readonly rootAnchors: readonly GpuFrontendRootAnchorPlan[];
  readonly rootLoop: GpuFrontendRootLoopPlan | null;
  readonly longRegions: readonly GpuFrontendLongRegionPlan[];
  readonly denseTransitions: GpuFrontendDenseTransitionPlan;
  readonly contractions: readonly GpuFrontendContractionPlan[];
  readonly bounds: GpuFrontendExecutionBoundsPlan;
}

export interface GpuFrontendRootLoopPlan {
  readonly island: number;
  readonly state: number;
}

export interface GpuFrontendLongRegionPlan {
  readonly island: number;
  readonly stateCount: number;
}

export interface GpuFrontendLocatorPlan {
  readonly island: number;
  readonly startTerminals: readonly number[];
  readonly boundary: GpuFrontendBoundaryPlan;
}

export interface GpuFrontendRootAnchorPlan {
  readonly island: number;
  readonly startTerminals: readonly number[];
  readonly priority: number;
}

export interface GpuFrontendDenseTransitionPlan {
  readonly terminalSymbols: number;
  readonly symbols: number;
  readonly rows: number;
  readonly targets: readonly number[];
  readonly fields: readonly number[];
  readonly kinds: readonly number[];
}

export interface GpuFrontendContractionPlan {
  readonly island: number;
  readonly placeholderPriority: readonly number[];
}

export interface GpuFrontendExecutionBoundsPlan {
  readonly regionsPerToken: number;
  readonly candidatesPerToken: number;
  readonly summariesPerCandidate: number;
  readonly nodesPerToken: number;
  readonly edgesPerToken: number;
  readonly diagnosticsPerToken: number;
}

export interface GpuSemanticRecipePlan {
  readonly ruleId: number;
  readonly opcode: string;
  readonly fields: readonly GpuSemanticFieldPlan[];
}

export interface GpuSemanticFieldPlan extends GpuSemanticMappingPlan {
  readonly field: number;
}

export interface GpuSemanticMappingPlan {
  readonly source: string;
  readonly target: string;
}

export interface GpuFrontendCapacityPlan {
  readonly nodesPerToken: number;
  readonly edgesPerToken: number;
  readonly constraintsPerNode: number;
}

export interface GpuFrontendStatistics {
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
}
