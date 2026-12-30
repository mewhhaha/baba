import { stronglyConnected } from "../graph.ts";
import type {
  GpuFrontendExecutionPlan,
  GpuFrontendPlan,
  GpuIslandTransducerPlan,
} from "./webgpu/frontend_contract.ts";
export const SIMD_LANES = 16;
const MAX_SIMD_STATES = 7;
const CORE_HEADER_ISLAND_STATE_COUNT = 4;
const CORE_HEADER_ISLAND_PLAN = 9;
const CORE_HEADER_SPEC_COUNT = 14;
const ISLAND_CONFIG_I32_COUNT = 8;

export interface IslandProgram {
  readonly island: number;
  readonly terminalCount: number;
  readonly stateCount: number;
  readonly startState: number;
  readonly acceptingMask: number;
  readonly transitions: Uint8Array;
  readonly transitionFields: Int32Array;
}

export interface StrictIslandParserProgram {
  readonly validation: IslandProgram;
  readonly terminalBySpec: Int32Array;
  readonly rootIsland: number;
  readonly rootRuleId: number;
  readonly rootRuleName: string;
  readonly rootAcceptsEmpty: boolean;
  readonly regionIsland: number;
  readonly regionRuleId: number;
  readonly regionRuleName: string;
  readonly boundaryTerminal: number;
  readonly rootField: number;
}

// A validation-only plan carries the island proof without dense tables.
export type IslandCheck =
  & Pick<
    GpuFrontendPlan,
    "throughput" | "rootIsland" | "islands" | "boundaries"
  >
  & {
    readonly execution: Pick<
      GpuFrontendExecutionPlan,
      "rootLoop" | "longRegions"
    >;
  };

// A cycle of leading calls can revisit the same token. Zero marks an
// acyclic island. A cyclic island normally needs one candidate. If the
// cycle passes a paired boundary, an unpaired island can appear once
// under the incoming limit and again under this token's own closer.
export function leadingIslandSlots(
  islands: GpuFrontendPlan["islands"],
  boundaries: GpuFrontendPlan["boundaries"],
): Uint8Array {
  const slots = new Uint8Array(islands.length);
  const components = stronglyConnected(
    islands.length,
    (id) => {
      const { states, startState } = islands[id];
      const children: number[] = [];
      for (const edge of states[startState].transitions) {
        if (edge.inputKind === "island") children.push(edge.input);
      }
      return children;
    },
    undefined,
    true,
  );
  function paired(id: number) {
    const { kind } = boundaries[id];
    return kind === "paired" || kind === "separated";
  }
  for (const group of components) {
    const narrows = group.some(paired);
    for (const id of group) {
      slots[id] = 1;
      if (narrows && !paired(id)) slots[id] = 2;
    }
  }
  return slots;
}

export interface StrictIslandShape {
  readonly root: GpuIslandTransducerPlan;
  readonly region: GpuIslandTransducerPlan;
  readonly rootAcceptsEmpty: boolean;
  readonly rootField: number;
  readonly boundaryTerminal: number;
}

export function checkStrictIslandShape(
  plan: IslandCheck,
): StrictIslandShape | { diagnostics: { code: string; message: string }[] } {
  const { rootLoop, longRegions } = plan.execution;
  if (!rootLoop) {
    return {
      diagnostics: [{
        code: "WASM_ISLAND_ROOT_LOOP_REQUIRED",
        message:
          "Wasm generation requires one compiler-proven repeated root island.",
      }],
    };
  }
  const { island } = rootLoop;
  const root = plan.islands[plan.rootIsland];
  const region = plan.islands[island];
  if (!root || !region) {
    throw new Error(
      `Missing strict root ${plan.rootIsland} or region ${island}.`,
    );
  }
  const boundary = plan.boundaries[island];
  const diagnostics = [];
  if (boundary?.kind !== "terminated") {
    let kind = "missing";
    if (boundary) kind = boundary.kind;
    diagnostics.push({
      code: "WASM_ISLAND_TERMINATED_REGION_REQUIRED",
      message:
        `Wasm generation requires a terminated repeated region, received '${kind}' for island ${island}.`,
    });
  }
  if (!longRegions.some((r) => r.island === island)) {
    diagnostics.push({
      code: "WASM_ISLAND_SIMD_REGION_REQUIRED",
      message:
        `Wasm generation requires repeated island ${island} to be a terminal-only transducer with at most seven states.`,
    });
  } else if (region.startState !== 0) {
    diagnostics.push({
      code: "WASM_ISLAND_DENSE_START_STATE_REQUIRED",
      message:
        `Wasm generation requires repeated island '${region.ruleName}' to start at state 0, received ${region.startState}.`,
    });
  }
  if (diagnostics.length || boundary?.kind !== "terminated") {
    return { diagnostics };
  }

  // The engine stores one root field and a single bit for accepting empty.
  // Every nonempty prefix of the repeated region must itself be a valid root.
  const start = root.states[root.startState];
  const loop = root.states[rootLoop.state];
  if (!start || !loop) {
    throw new Error(`Missing start or loop state for strict root ${root.id}.`);
  }
  const rootField = loop.transitions[0]?.emit.field;
  for (const state of root.states) {
    const [edge] = state.transitions;
    if (
      state.transitions.length !== 1 || edge.inputKind !== "island" ||
      edge.input !== island || edge.emit.kind !== "placeholder" ||
      edge.emit.field !== rootField || !root.states[edge.target]?.accepting ||
      (state === loop && edge.target !== rootLoop.state)
    ) {
      return {
        diagnostics: [{
          code: "WASM_ISLAND_ROOT_SHAPE",
          message:
            `Strict root '${root.ruleName}' must consist only of '${region.ruleName}*' or '${region.ruleName}+' with a consistent field binding.`,
        }],
      };
    }
  }

  // Rust resets the region automaton at every boundary token. Its first
  // occurrence must therefore be exactly the end of every accepted region.
  const boundaryTerminal = boundary.terminal;
  for (const state of region.states) {
    if (
      (state.accepting &&
        (state.id === region.startState || state.transitions.length > 0)) ||
      state.transitions.some((edge) =>
        (edge.input === boundaryTerminal) !==
          region.states[edge.target]?.accepting
      )
    ) {
      return {
        diagnostics: [{
          code: "WASM_ISLAND_BOUNDARY_MISMATCH",
          message:
            `Strict island '${region.ruleName}' must consume its terminator exactly once, as the final token of every alternative.`,
        }],
      };
    }
  }
  return {
    root,
    region,
    rootField,
    rootAcceptsEmpty: start.accepting,
    boundaryTerminal,
  };
}

export function compileStrictIslandParserProgramFromFrontendPlan(
  planBytes: Uint8Array,
  plan: GpuFrontendPlan,
): StrictIslandParserProgram {
  if (plan.throughput !== "strict") {
    throw new Error(
      `Production island parsing requires throughput 'strict', received '${plan.throughput}'.`,
    );
  }
  const shape = checkStrictIslandShape(plan);
  if ("diagnostics" in shape) throw new Error(shape.diagnostics[0].message);
  const { root, region, rootField, rootAcceptsEmpty, boundaryTerminal } = shape;
  const validation = compileIslandProgram(plan, region.id);
  const terminalBySpec = Int32Array.from(plan.terminalClassification);
  assertStrictIslandCoreParity(
    planBytes,
    validation,
    terminalBySpec,
    boundaryTerminal,
    root.ruleId,
    region.ruleId,
    rootField,
    rootAcceptsEmpty,
  );
  return {
    validation,
    terminalBySpec,
    rootIsland: root.id,
    rootRuleId: root.ruleId,
    rootRuleName: root.ruleName,
    rootAcceptsEmpty,
    regionIsland: region.id,
    regionRuleId: region.ruleId,
    regionRuleName: region.ruleName,
    boundaryTerminal,
    rootField,
  };
}

function assertStrictIslandCoreParity(
  planBytes: Uint8Array,
  validation: IslandProgram,
  terminalBySpec: Int32Array,
  boundaryTerminal: number,
  rootRuleId: number,
  regionRuleId: number,
  rootField: number,
  rootAcceptsEmpty: boolean,
): void {
  const view = new DataView(
    planBytes.buffer,
    planBytes.byteOffset,
    planBytes.byteLength,
  );
  const stateCount = view.getInt32(
    CORE_HEADER_ISLAND_STATE_COUNT * Int32Array.BYTES_PER_ELEMENT,
    true,
  );
  const islandOffset = view.getInt32(
    CORE_HEADER_ISLAND_PLAN * Int32Array.BYTES_PER_ELEMENT,
    true,
  );
  const specCount = view.getInt32(
    CORE_HEADER_SPEC_COUNT * Int32Array.BYTES_PER_ELEMENT,
    true,
  );
  if (stateCount !== validation.stateCount) {
    throw new Error(
      `Strict island metadata has ${validation.stateCount} states, but the Rust core plan has ${stateCount}.`,
    );
  }
  if (islandOffset <= 0 || specCount !== terminalBySpec.length) {
    throw new Error(
      `Strict island Rust core section ${islandOffset} classifies ${specCount} specs, expected ${terminalBySpec.length}.`,
    );
  }
  const config = [
    validation.terminalCount,
    validation.startState,
    validation.acceptingMask,
    boundaryTerminal,
    rootRuleId,
    regionRuleId,
    rootField,
  ];
  for (let index = 0; index < config.length; index += 1) {
    const actual = view.getInt32(
      islandOffset + index * Int32Array.BYTES_PER_ELEMENT,
      true,
    );
    const expected = config[index];
    if (actual !== expected) {
      throw new Error(
        `Strict island Rust core config ${index} is ${actual}, expected ${expected}.`,
      );
    }
  }
  let expectedRootAcceptsEmpty = 0;
  if (rootAcceptsEmpty) {
    expectedRootAcceptsEmpty = 1;
  }
  const coreRootAcceptsEmpty = view.getInt32(
    islandOffset + 7 * Int32Array.BYTES_PER_ELEMENT,
    true,
  );
  if (coreRootAcceptsEmpty !== expectedRootAcceptsEmpty) {
    throw new Error(
      `Strict island Rust core empty-root flag is ${coreRootAcceptsEmpty}, expected ${expectedRootAcceptsEmpty}.`,
    );
  }
  let cursor = islandOffset +
    ISLAND_CONFIG_I32_COUNT * Int32Array.BYTES_PER_ELEMENT;
  for (let spec = 0; spec < terminalBySpec.length; spec += 1) {
    const actual = view.getInt32(cursor, true);
    const expected = terminalBySpec[spec];
    if (actual !== expected) {
      throw new Error(
        `Strict island Rust core classifies lexer spec ${spec} as ${actual}, expected ${expected}.`,
      );
    }
    cursor += Int32Array.BYTES_PER_ELEMENT;
  }
  for (let terminal = 0; terminal < validation.terminalCount; terminal += 1) {
    for (let state = 0; state < validation.stateCount; state += 1) {
      const actual = view.getInt32(cursor, true);
      const expected = validation.transitions[terminal * SIMD_LANES + state];
      if (actual !== expected) {
        throw new Error(
          `Strict island Rust core transition (${terminal}, ${state}) targets ${actual}, expected ${expected}.`,
        );
      }
      cursor += Int32Array.BYTES_PER_ELEMENT;
    }
  }
  for (let terminal = 0; terminal < validation.terminalCount; terminal += 1) {
    for (let state = 0; state < validation.stateCount; state += 1) {
      const actual = view.getInt32(cursor, true);
      const expected = validation.transitionFields[
        terminal * SIMD_LANES + state
      ];
      if (actual !== expected) {
        throw new Error(
          `Strict island Rust core transition (${terminal}, ${state}) has field ${actual}, expected ${expected}.`,
        );
      }
      cursor += Int32Array.BYTES_PER_ELEMENT;
    }
  }
}

export function compileIslandProgram(
  plan: GpuFrontendPlan,
  islandId: number,
  layout: "simd" | "core" = "simd",
): IslandProgram {
  const island = plan.islands[islandId];
  if (island === undefined) {
    throw new Error(`GPU frontend island ${islandId} does not exist.`);
  }
  const longRegion = plan.execution.longRegions.find((region) =>
    region.island === islandId
  );
  if (longRegion === undefined) {
    throw new Error(
      `GPU frontend island ${islandId} is not a terminal-only long region.`,
    );
  }
  const stateCount = island.states.length;
  if (stateCount !== longRegion.stateCount) {
    throw new Error(
      `GPU frontend island ${islandId} has ${stateCount} states, but its long-region entry declares ${longRegion.stateCount}.`,
    );
  }
  if (stateCount === 0 || stateCount > MAX_SIMD_STATES) {
    throw new Error(
      `GPU frontend island ${islandId} has ${stateCount} states; the SIMD parser supports 1..${MAX_SIMD_STATES}.`,
    );
  }
  if (island.startState < 0 || island.startState >= stateCount) {
    throw new Error(
      `GPU frontend island ${islandId} has invalid start state ${island.startState}.`,
    );
  }
  if (island.startState !== 0) {
    throw new Error(
      `GPU frontend island ${islandId} starts at state ${island.startState}; the SIMD parser requires state 0.`,
    );
  }

  const terminalCount = plan.execution.denseTransitions.terminalSymbols;
  if (terminalCount <= 0 || terminalCount > 0xffff) {
    throw new Error(
      `GPU frontend plan has ${terminalCount} terminal symbols; the SIMD parser supports 1..65535.`,
    );
  }
  // The wire format is compact. Only the SIMD lookup table needs padding.
  let lanes = SIMD_LANES;
  if (layout === "core") lanes = stateCount;
  const transitions = new Uint8Array(terminalCount * lanes);
  transitions.fill(stateCount);
  const transitionFields = new Int32Array(terminalCount * lanes);
  transitionFields.fill(-1);
  let acceptingMask = 0;

  for (let stateIndex = 0; stateIndex < stateCount; stateIndex += 1) {
    const state = island.states[stateIndex];
    if (state.id !== stateIndex) {
      throw new Error(
        `GPU frontend island ${islandId} state ${stateIndex} has non-dense id ${state.id}.`,
      );
    }
    if (state.accepting) {
      acceptingMask |= 1 << state.id;
    }
    for (const transition of state.transitions) {
      if (transition.inputKind !== "terminal") {
        throw new Error(
          `GPU frontend island ${islandId} state ${state.id} contains an island placeholder transition.`,
        );
      }
      if (transition.input < 0 || transition.input >= terminalCount) {
        throw new Error(
          `GPU frontend island ${islandId} state ${state.id} uses invalid terminal ${transition.input}.`,
        );
      }
      if (transition.target < 0 || transition.target >= stateCount) {
        throw new Error(
          `GPU frontend island ${islandId} state ${state.id} targets invalid state ${transition.target}.`,
        );
      }
      const transitionIndex = transition.input * lanes + state.id;
      if (transitions[transitionIndex] !== stateCount) {
        throw new Error(
          `GPU frontend island ${islandId} state ${state.id} has duplicate terminal ${transition.input}.`,
        );
      }
      transitions[transitionIndex] = transition.target;
      transitionFields[transitionIndex] = transition.emit.field;
    }
  }

  return {
    island: islandId,
    terminalCount,
    stateCount,
    startState: island.startState,
    acceptingMask,
    transitions,
    transitionFields,
  };
}
