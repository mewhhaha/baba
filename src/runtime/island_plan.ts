import type { GpuFrontendPlan } from "./webgpu/frontend_contract.ts";
export const SIMD_LANES = 16;
const MAX_SIMD_STATES = 7;
const CORE_HEADER_ISLAND_STATE_COUNT = 4;
const CORE_HEADER_ISLAND_PLAN = 9;
const CORE_HEADER_SPEC_COUNT = 14;
const ISLAND_CONFIG_I32_COUNT = 8;

export interface IslandSimdProgram {
  readonly island: number;
  readonly terminalCount: number;
  readonly stateCount: number;
  readonly startState: number;
  readonly acceptingMask: number;
  readonly transitions: Uint8Array;
  readonly transitionFields: Int32Array;
}

export interface StrictIslandParserProgram {
  readonly validation: IslandSimdProgram;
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

export function compileStrictIslandParserProgramFromFrontendPlan(
  planBytes: Uint8Array,
  plan: GpuFrontendPlan,
): StrictIslandParserProgram {
  if (plan.throughput !== "strict") {
    throw new Error(
      `Production island parsing requires throughput 'strict', received '${plan.throughput}'.`,
    );
  }
  const rootLoop = plan.execution.rootLoop;
  if (rootLoop === null) {
    throw new Error(
      "Production island parsing requires one compiler-proven repeated root island.",
    );
  }
  const root = plan.islands[plan.rootIsland];
  if (root === undefined) {
    throw new Error(
      `GPU frontend root island ${plan.rootIsland} does not exist.`,
    );
  }
  const region = plan.islands[rootLoop.island];
  if (region === undefined) {
    throw new Error(
      `GPU frontend root loop island ${rootLoop.island} does not exist.`,
    );
  }
  const boundary = plan.boundaries[rootLoop.island];
  if (boundary === undefined || boundary.kind !== "terminated") {
    let boundaryKind = "missing";
    if (boundary !== undefined) {
      boundaryKind = boundary.kind;
    }
    throw new Error(
      `Production island parsing requires a terminated region boundary, received '${boundaryKind}' for island ${rootLoop.island}.`,
    );
  }
  const rootState = root.states[rootLoop.state];
  if (rootState === undefined) {
    throw new Error(
      `GPU frontend root island ${root.id} has no loop state ${rootLoop.state}.`,
    );
  }
  const rootTransition = rootState.transitions.find((transition) =>
    transition.inputKind === "island" && transition.input === region.id
  );
  if (rootTransition === undefined) {
    throw new Error(
      `GPU frontend root loop state ${rootLoop.state} has no transition for island ${region.id}.`,
    );
  }
  if (rootTransition.emit.kind !== "placeholder") {
    throw new Error(
      `GPU frontend root loop transition for island ${region.id} emits '${rootTransition.emit.kind}', expected 'placeholder'.`,
    );
  }
  let rootField = rootTransition.emit.field;
  for (const state of root.states) {
    for (const transition of state.transitions) {
      if (
        transition.inputKind !== "island" || transition.input !== region.id ||
        transition.emit.kind !== "placeholder" || transition.emit.field < 0
      ) {
        continue;
      }
      if (rootField >= 0 && rootField !== transition.emit.field) {
        throw new Error(
          `GPU frontend root island ${root.id} emits repeated island ${region.id} into fields ${rootField} and ${transition.emit.field}.`,
        );
      }
      rootField = transition.emit.field;
    }
  }
  const rootStartState = root.states[root.startState];
  if (rootStartState === undefined) {
    throw new Error(
      `GPU frontend root island ${root.id} has no start state ${root.startState}.`,
    );
  }

  const validation = compileIslandProgram(plan, region.id);
  const terminalBySpec = Int32Array.from(plan.terminalClassification);
  assertStrictIslandCoreParity(
    planBytes,
    validation,
    terminalBySpec,
    boundary.terminal,
    root.ruleId,
    region.ruleId,
    rootField,
    rootStartState.accepting,
  );
  return {
    validation,
    terminalBySpec,
    rootIsland: root.id,
    rootRuleId: root.ruleId,
    rootRuleName: root.ruleName,
    rootAcceptsEmpty: rootStartState.accepting,
    regionIsland: region.id,
    regionRuleId: region.ruleId,
    regionRuleName: region.ruleName,
    boundaryTerminal: boundary.terminal,
    rootField,
  };
}

function assertStrictIslandCoreParity(
  planBytes: Uint8Array,
  validation: IslandSimdProgram,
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
): IslandSimdProgram {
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
  const transitions = new Uint8Array(terminalCount * SIMD_LANES);
  transitions.fill(stateCount);
  const transitionFields = new Int32Array(terminalCount * SIMD_LANES);
  transitionFields.fill(-1);
  const occupied = new Uint8Array(terminalCount * stateCount);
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
      const occupiedIndex = transition.input * stateCount + state.id;
      if (occupied[occupiedIndex] !== 0) {
        throw new Error(
          `GPU frontend island ${islandId} state ${state.id} has duplicate terminal ${transition.input}.`,
        );
      }
      occupied[occupiedIndex] = 1;
      const transitionIndex = transition.input * SIMD_LANES + state.id;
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
