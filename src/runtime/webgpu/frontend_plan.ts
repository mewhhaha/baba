import { leadingIslandSlots } from "../island_plan.ts";
import { decodeCombinedWasmParserPlan } from "../wasm_plan.ts";
import {
  GPU_FRONTEND_FORMAT,
  GPU_FRONTEND_PLAN_VERSION,
  GPU_FRONTEND_SEMANTICS,
  type GpuFrontendPlan,
  MAX_CONTRACTION_ROUNDS,
  MAX_PARALLEL_CHUNK_STATES,
} from "./frontend_contract.ts";

/** Execution and memory bounds decoded without a GPU. */
export interface GpuFrontendPlanInspection {
  /** Frontend section version. */
  readonly version: GpuFrontendPlan["version"];
  /** Selected throughput profile. */
  readonly throughput: "general" | "strict";
  /** Repeated root child island, if any. */
  readonly rootLoopIsland: number | null;
  /** Islands eligible for parallel chunk scans. */
  readonly parallelLongRegionIslands: number;
  /** Lexer DFA states. */
  readonly lexerStates: number;
  /** Island transducers. */
  readonly islandCount: number;
  /** Total island states. */
  readonly islandStates: number;
  /** Explicit island transitions. */
  readonly islandTransitions: number;
  /** Semantic operations. */
  readonly semanticOpcodes: number;
  /** Node bound per token. */
  readonly maxNodesPerToken: number;
  /** Edge bound per token. */
  readonly maxEdgesPerToken: number;
  /** Constraint bound per node. */
  readonly maxConstraintsPerNode: number;
  /** Boundary locators. */
  readonly locatorCount: number;
  /** Uncompressed bytes in the three dense tables. */
  readonly denseTransitionBytes: number;
  /** Candidate slots per token. */
  readonly maxCandidateMultiplicity: number;
  /** Maximum nested contraction passes. */
  readonly contractionRounds: number;
  /** Scratch allocation multipliers from the plan. */
  readonly scratchExpansionFactors: {
    readonly regions: number;
    readonly candidates: number;
    readonly summaries: number;
    readonly nodes: number;
    readonly edges: number;
    readonly diagnostics: number;
  };
  /** Frontend JSON byte budget consumed. */
  readonly packedBytes: number;
}

/** Decode a required GPU frontend section or throw. */
export function decodeGpuFrontendPlan(planBytes: Uint8Array): GpuFrontendPlan {
  const decoded = decodeCombinedWasmParserPlan(planBytes).compactRuntimePlan;
  return decodeGpuFrontendPlanMetadata(decoded);
}

export function decodeGpuFrontendPlanMetadata(
  decoded: unknown,
): GpuFrontendPlan {
  const compact = expectRecord(decoded, "Wasm runtime metadata");
  const section = compact.g;
  if (section === undefined || section === null) {
    throw new Error(
      "parser.plan has no gpuFrontend v3 runtime section. Add gpuFrontend metadata and regenerate it.",
    );
  }
  const plan = expectRecord(section, "gpuFrontend runtime section");
  const throughput = plan.throughput;
  if (throughput !== "general" && throughput !== "strict") {
    throw new Error(
      `gpuFrontend runtime section has invalid throughput profile '${throughput}'.`,
    );
  }
  if (plan.format !== GPU_FRONTEND_FORMAT) {
    throw new Error(
      `Unsupported GPU frontend format '${String(plan.format)}'.`,
    );
  }
  if (plan.version !== GPU_FRONTEND_PLAN_VERSION) {
    throw new Error(
      `Unsupported GPU frontend plan version ${String(plan.version)}.`,
    );
  }
  if (plan.semantics !== GPU_FRONTEND_SEMANTICS) {
    throw new Error(
      `Unsupported GPU frontend semantics '${String(plan.semantics)}'.`,
    );
  }
  expectArray(plan.terminalClassification, "terminal classification");
  expectArray(plan.boundaries, "island boundaries");
  expectArray(plan.islands, "island transducers");
  const execution = expectRecord(plan.execution, "GPU frontend execution");
  const locators = expectArray(
    execution.locators,
    "GPU frontend boundary locators",
  );
  expectArray(execution.rootAnchors, "GPU frontend root segment anchors");
  if (execution.rootLoop !== null) {
    expectRecord(execution.rootLoop, "GPU frontend root loop");
  }
  expectArray(execution.longRegions, "GPU frontend long regions");
  const denseTransitions = expectRecord(
    execution.denseTransitions,
    "GPU frontend dense transitions",
  );
  const denseTargets = expectArray(
    denseTransitions.targets,
    "GPU frontend dense targets",
  );
  const denseFields = expectArray(
    denseTransitions.fields,
    "GPU frontend dense fields",
  );
  const denseKinds = expectArray(
    denseTransitions.kinds,
    "GPU frontend dense kinds",
  );
  const denseRows = expectPositiveSafeInteger(
    denseTransitions.rows,
    "GPU frontend dense transition rows",
  );
  const denseSymbols = expectPositiveSafeInteger(
    denseTransitions.symbols,
    "GPU frontend dense transition symbols",
  );
  const denseEntries = denseRows * denseSymbols;
  if (
    !Number.isSafeInteger(denseEntries) ||
    denseTargets.length !== denseEntries ||
    denseFields.length !== denseEntries ||
    denseKinds.length !== denseEntries
  ) {
    throw new Error(
      `GPU frontend dense transition table declares ${denseRows} rows and ${denseSymbols} symbols, but its target, field, and kind lengths are ${denseTargets.length}, ${denseFields.length}, and ${denseKinds.length}.`,
    );
  }
  expectArray(execution.contractions, "GPU frontend contractions");
  const bounds = expectRecord(
    execution.bounds,
    "GPU frontend execution bounds",
  );
  for (
    const key of [
      "regionsPerToken",
      "candidatesPerToken",
      "summariesPerCandidate",
      "nodesPerToken",
      "edgesPerToken",
      "diagnosticsPerToken",
    ]
  ) {
    expectPositiveSafeInteger(
      bounds[key],
      `GPU frontend execution bound ${key}`,
    );
  }
  const capacity = expectRecord(plan.capacity, "GPU frontend capacity");
  for (
    const key of [
      "nodesPerToken",
      "edgesPerToken",
      "constraintsPerNode",
    ]
  ) {
    expectPositiveSafeInteger(
      capacity[key],
      `GPU frontend capacity ${key}`,
    );
  }
  const statistics = expectRecord(
    plan.statistics,
    "GPU frontend statistics",
  );
  const rounds = expectPositiveSafeInteger(
    statistics.contractionRounds,
    "GPU frontend contraction rounds",
  );
  if (rounds > MAX_CONTRACTION_ROUNDS) {
    throw new Error(
      `GPU frontend contraction round bound ${rounds} is outside [1, ${MAX_CONTRACTION_ROUNDS}].`,
    );
  }
  const islands = plan.islands as unknown[];
  let islandStates = 0;
  let islandTransitions = 0;
  for (let islandIndex = 0; islandIndex < islands.length; islandIndex += 1) {
    const island = expectRecord(
      islands[islandIndex],
      `GPU frontend island ${islandIndex}`,
    );
    const states = expectArray(
      island.states,
      `GPU frontend island ${islandIndex} states`,
    );
    islandStates += states.length;
    for (let stateIndex = 0; stateIndex < states.length; stateIndex += 1) {
      const state = expectRecord(
        states[stateIndex],
        `GPU frontend island ${islandIndex} state ${stateIndex}`,
      );
      islandTransitions += expectArray(
        state.transitions,
        `GPU frontend island ${islandIndex} state ${stateIndex} transitions`,
      ).length;
    }
  }
  if (
    statistics.islandStates !== islandStates ||
    statistics.islandTransitions !== islandTransitions
  ) {
    throw new Error(
      `GPU frontend statistics declare ${
        String(statistics.islandStates)
      } states and ${
        String(statistics.islandTransitions)
      } transitions, but the island tables contain ${islandStates} states and ${islandTransitions} transitions.`,
    );
  }
  const frontend = plan as unknown as GpuFrontendPlan;
  if (frontend.execution.bounds.candidatesPerToken > locators.length) {
    const slots = leadingIslandSlots(frontend.islands, frontend.boundaries);
    let maximum = locators.length;
    for (const count of slots) {
      if (count === 2) maximum++;
    }
    if (frontend.execution.bounds.candidatesPerToken > maximum) {
      throw new Error(
        `GPU frontend candidate multiplicity ${bounds.candidatesPerToken} exceeds its ${maximum} boundary locators.`,
      );
    }
  }
  const seen = new Set<number>();
  for (const region of frontend.execution.longRegions) {
    const id = region?.island;
    if (
      !Number.isInteger(id) || frontend.islands[id]?.id !== id || seen.has(id)
    ) {
      throw new Error(
        `GPU frontend long region island ${String(id)} is invalid or repeated.`,
      );
    }
    seen.add(id);
    const states = frontend.islands[id].states;
    if (
      region.stateCount !== states.length || states.length < 1 ||
      states.length > MAX_PARALLEL_CHUNK_STATES ||
      states.some((state) =>
        state.transitions.some((edge) => edge?.inputKind !== "terminal")
      )
    ) {
      throw new Error(
        `GPU frontend long region ${id} must match a terminal-only island with 1..${MAX_PARALLEL_CHUNK_STATES} states.`,
      );
    }
  }
  return frontend;
}

/** Inspect a parser plan. Returns null when the section is absent. */
export function inspectGpuFrontendPlan(
  planBytes: Uint8Array,
): GpuFrontendPlanInspection | null {
  const decoded = decodeCombinedWasmParserPlan(planBytes).compactRuntimePlan;
  const compact = expectRecord(decoded, "Wasm runtime metadata");
  if (compact.g === undefined || compact.g === null) {
    return null;
  }
  const plan = decodeGpuFrontendPlanMetadata(compact);
  let rootLoopIsland: number | null = null;
  if (plan.execution.rootLoop !== null) {
    rootLoopIsland = plan.execution.rootLoop.island;
  }
  return {
    version: plan.version,
    throughput: plan.throughput,
    rootLoopIsland,
    parallelLongRegionIslands: plan.execution.longRegions.length,
    lexerStates: plan.statistics.lexerStates,
    islandCount: plan.islands.length,
    islandStates: plan.statistics.islandStates,
    islandTransitions: plan.statistics.islandTransitions,
    semanticOpcodes: plan.statistics.semanticOpcodes,
    maxNodesPerToken: plan.statistics.maxNodesPerToken,
    maxEdgesPerToken: plan.statistics.maxEdgesPerToken,
    maxConstraintsPerNode: plan.statistics.maxConstraintsPerNode,
    locatorCount: plan.statistics.locatorCount,
    denseTransitionBytes: plan.statistics.denseTransitionBytes,
    maxCandidateMultiplicity: plan.statistics.maxCandidateMultiplicity,
    contractionRounds: plan.statistics.contractionRounds,
    scratchExpansionFactors: {
      regions: plan.statistics.regionScratchPerToken,
      candidates: plan.statistics.candidateScratchPerToken,
      summaries: plan.statistics.summaryScratchPerToken,
      nodes: plan.statistics.nodeScratchPerToken,
      edges: plan.statistics.edgeScratchPerToken,
      diagnostics: plan.statistics.diagnosticScratchPerToken,
    },
    packedBytes: plan.statistics.packedBytes,
  };
}

function expectRecord(
  value: unknown,
  subject: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function expectArray(value: unknown, subject: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${subject} must be an array.`);
  }
  return value;
}

function expectPositiveSafeInteger(value: unknown, subject: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new Error(
      `${subject} must be a positive safe integer, got '${String(value)}'.`,
    );
  }
  return value;
}
