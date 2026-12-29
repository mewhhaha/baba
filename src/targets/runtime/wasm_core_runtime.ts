// Core Wasm lexer runtime byte emitter shared by Wasm target packaging.
import { ASCII_CLASS_LIMIT, type Dfa } from "../../compiler/regex/dfa.ts";
import {
  WASM_MAX_PAGES as MAX_WASM_PAGES,
  WASM_PAGE_BYTES as PAGE_SIZE,
} from "./wasm_abi.ts";
import {
  PARSER_PLAN_VERSION,
  WASM_CORE_PLAN_FORMAT_VERSION,
  WASM_CORE_PLAN_MAGIC,
} from "./parser_plan_contract.ts";
import { wasmCoreRuntimeBytes } from "./wasm_core_runtime_bytes.ts";

export interface WasmModuleImage {
  bytes: Uint8Array;
  planBytes: Uint8Array;
  inputBase: number;
}

export interface WasmCoreRuntimeMetadata {
  readonly acceptCandidates: readonly (readonly number[])[];
  readonly specs: readonly WasmCoreLexerSpecMetadata[];
  readonly island: WasmCoreIslandPlan | undefined;
}

export interface WasmCoreIslandPlan {
  readonly stateCount: number;
  readonly terminalCount: number;
  readonly startState: number;
  readonly acceptingMask: number;
  readonly boundaryTerminal: number;
  readonly rootRuleId: number;
  readonly regionRuleId: number;
  readonly rootField: number;
  readonly rootAcceptsEmpty: boolean;
  readonly terminalBySpec: readonly number[];
  readonly transitions: readonly number[];
  readonly transitionFields: readonly number[];
}

export interface WasmCoreLexerSpecMetadata {
  readonly contextual: boolean;
  readonly followedBy: Dfa | undefined;
  readonly followedByEof: boolean;
  readonly notFollowedBy: Dfa | undefined;
  readonly excludedWords: readonly string[];
}

const PLAN_HEADER_I32_COUNT = 36;
const PLAN_HEADER_BYTES = PLAN_HEADER_I32_COUNT * 4;
const COMPACT_I16_OFFSET_TAG = 2;

export function emitWasmModule(
  dfa: Dfa,
  metadata: WasmCoreRuntimeMetadata = {
    acceptCandidates: [],
    specs: [],
    island: undefined,
  },
): WasmModuleImage {
  const planBytes = buildCorePlan(dfa, metadata);
  const inputBase = Math.ceil(planBytes.length / 8) * 8;
  const initialPages = Math.max(1, Math.ceil(inputBase / PAGE_SIZE));
  if (initialPages > MAX_WASM_PAGES) {
    throw new Error(
      `Wasm external plan needs ${initialPages} pages, exceeding the maximum ${MAX_WASM_PAGES}.`,
    );
  }
  return { bytes: wasmCoreRuntimeBytes(), planBytes, inputBase };
}

function buildCorePlan(
  dfa: Dfa,
  metadata: WasmCoreRuntimeMetadata,
): Uint8Array {
  // At most 1024 states fit the dense table budget, so every target fits i16.
  const dense = dfa.states.length * ASCII_CLASS_LIMIT <= 131_072;
  const fastSpecs: number[] = [];
  const acceptCandidateRows: number[] = [];
  const acceptCandidates: number[] = [];
  const transitionRows: number[] = [];
  const transitions: number[] = [];
  for (const state of dfa.states) {
    transitionRows.push(transitions.length / 3);
    for (const transition of state.transitions) {
      let start = transition.start;
      if (dense) {
        if (transition.end < ASCII_CLASS_LIMIT) continue;
        start = Math.max(start, ASCII_CLASS_LIMIT);
      }
      transitions.push(start, transition.end, transition.target);
    }

    const start = acceptCandidates.length;
    acceptCandidateRows.push(start);
    const candidates = metadata.acceptCandidates[state.id];
    if (candidates !== undefined && candidates.length > 0) {
      for (const candidate of candidates) acceptCandidates.push(candidate);
    } else if (
      state.selectedAccept !== undefined && state.selectedAccept !== null
    ) {
      acceptCandidates.push(state.selectedAccept);
    }
    let fast = -1;
    if (acceptCandidates.length === start + 1) {
      const candidate = acceptCandidates[start];
      if (candidate === undefined) {
        throw new Error(
          `Wasm core metadata accept candidate for DFA state ${state.id} is missing.`,
        );
      }
      if (candidate >= 0) {
        const spec = metadata.specs[candidate];
        if (spec === undefined) {
          throw new Error(
            `Wasm core metadata accept candidate ${candidate} for DFA state ${state.id} is missing its lexer spec.`,
          );
        }
        if (
          spec.followedBy === undefined && !spec.followedByEof &&
          spec.notFollowedBy === undefined && spec.excludedWords.length === 0
        ) {
          fast = candidate;
        }
      }
    }
    fastSpecs.push(fast);
  }
  transitionRows.push(transitions.length / 3);
  acceptCandidateRows.push(acceptCandidates.length);
  const specFlags: number[] = [];
  const specFollowStarts: number[] = [];
  const specNotFollowStarts: number[] = [];
  const guardAccepts: number[] = [];
  const guardTransitionRows: number[] = [];
  const guardTransitions: number[] = [];
  const appendGuardDfa = (guard: Dfa | undefined): number => {
    if (guard === undefined) {
      return -1;
    }
    const stateBase = guardAccepts.length;
    for (const state of guard.states) {
      let accepts = 1;
      if (state.selectedAccept === null) {
        accepts = 0;
      }
      guardAccepts.push(accepts);
      guardTransitionRows.push(guardTransitions.length / 3);
      for (const transition of state.transitions) {
        guardTransitions.push(
          transition.start,
          transition.end,
          stateBase + transition.target,
        );
      }
    }
    return stateBase + guard.start;
  };
  const specWordRows: number[] = [];
  const wordRows: number[] = [];
  const wordCodePoints: number[] = [];
  for (
    let specIndex = 0;
    specIndex < metadata.specs.length;
    specIndex++
  ) {
    const spec = metadata.specs[specIndex];
    if (spec === undefined) {
      throw new Error(`Wasm core metadata lexer spec ${specIndex} is missing.`);
    }
    let flags = 0;
    if (spec.contextual) {
      flags |= 1;
    }
    if (spec.followedByEof) {
      flags |= 2;
    }
    if (spec.followedBy !== undefined) {
      flags |= 4;
    }
    specFlags.push(flags);
    specFollowStarts.push(appendGuardDfa(spec.followedBy));
    specNotFollowStarts.push(appendGuardDfa(spec.notFollowedBy));
    specWordRows.push(wordRows.length);
    for (const word of spec.excludedWords) {
      wordRows.push(wordCodePoints.length);
      for (const character of word) {
        const codePoint = character.codePointAt(0);
        if (codePoint === undefined) {
          throw new Error(
            `Missing code point in excluded word ${JSON.stringify(word)}.`,
          );
        }
        wordCodePoints.push(codePoint);
      }
    }
  }
  guardTransitionRows.push(guardTransitions.length / 3);
  specWordRows.push(wordRows.length);
  wordRows.push(wordCodePoints.length);

  const alphabet = dfa.alphabet;
  if (alphabet.asciiClasses.length !== ASCII_CLASS_LIMIT) {
    throw new Error(
      `Wasm core plan alphabet ASCII table has ${alphabet.asciiClasses.length} entries, expected ${ASCII_CLASS_LIMIT}.`,
    );
  }
  if (alphabet.classCount < 1) {
    throw new Error(
      `Wasm core plan alphabet has ${alphabet.classCount} equivalence classes.`,
    );
  }
  const alphabetRangeValues: number[] = [];
  for (const range of alphabet.aboveAsciiRanges) {
    alphabetRangeValues.push(range.start, range.end, range.classId);
  }

  let islandStateCount = 0;
  let islandValues: number[] | null = null;
  const island = metadata.island;
  if (island !== undefined) {
    if (island.stateCount < 1 || island.stateCount > 7) {
      throw new Error(
        `Wasm core island plan has ${island.stateCount} states, expected 1..7.`,
      );
    }
    if (island.terminalCount < 1) {
      throw new Error(
        `Wasm core island plan has ${island.terminalCount} terminals.`,
      );
    }
    if (island.terminalBySpec.length !== metadata.specs.length) {
      throw new Error(
        `Wasm core island plan classifies ${island.terminalBySpec.length} lexer specs, expected ${metadata.specs.length}.`,
      );
    }
    const transitionCount = island.stateCount * island.terminalCount;
    if (island.transitions.length !== transitionCount) {
      throw new Error(
        `Wasm core island plan has ${island.transitions.length} transitions, expected ${transitionCount}.`,
      );
    }
    if (island.transitionFields.length !== transitionCount) {
      throw new Error(
        `Wasm core island plan has ${island.transitionFields.length} transition fields, expected ${transitionCount}.`,
      );
    }
    islandStateCount = island.stateCount;
    let rootAcceptsEmpty = 0;
    if (island.rootAcceptsEmpty) {
      rootAcceptsEmpty = 1;
    }
    islandValues = [
      island.terminalCount,
      island.startState,
      island.acceptingMask,
      island.boundaryTerminal,
      island.rootRuleId,
      island.regionRuleId,
      island.rootField,
      rootAcceptsEmpty,
      ...island.terminalBySpec,
      ...island.transitions,
      ...island.transitionFields,
    ];
  }

  if (dfa.start < 0 || dfa.start >= dfa.states.length) {
    throw new Error(
      `Wasm core plan DFA start state ${dfa.start} is outside [0, ${dfa.states.length}).`,
    );
  }

  const asciiOffset = PLAN_HEADER_BYTES + fastSpecs.length * 4;
  let encodedAsciiOffset = -1;
  let cursor = asciiOffset;
  if (dense) {
    encodedAsciiOffset = -(asciiOffset + COMPACT_I16_OFFSET_TAG);
    cursor += dfa.states.length * ASCII_CLASS_LIMIT * 2;
  }
  const sparseOffset = cursor;

  // Section order in the header matches wire order, except the trailing island.
  const sections: (readonly number[])[] = [];
  function reserve(words: readonly number[]): number {
    const offset = cursor;
    cursor += words.length * 4;
    sections.push(words);
    return offset;
  }
  const header = [
    WASM_CORE_PLAN_MAGIC,
    WASM_CORE_PLAN_FORMAT_VERSION,
    PARSER_PLAN_VERSION,
    dfa.states.length,
    islandStateCount,
    PLAN_HEADER_BYTES,
    encodedAsciiOffset,
    reserve(transitionRows),
    reserve(transitions),
    0, // Island offset
    0,
    0,
    0,
    0, // Core byte length
    metadata.specs.length,
    -1,
    0,
    reserve(acceptCandidateRows),
    reserve(acceptCandidates),
    0,
    0,
    reserve(specFlags),
    reserve(specFollowStarts),
    reserve(specNotFollowStarts),
    guardAccepts.length,
    reserve(guardAccepts),
    reserve(guardTransitionRows),
    reserve(guardTransitions),
    reserve(specWordRows),
    reserve(wordRows),
    reserve(wordCodePoints),
    dfa.start,
    alphabet.classCount,
    reserve(alphabet.asciiClasses),
    alphabet.aboveAsciiRanges.length,
    reserve(alphabetRangeValues),
  ];
  if (islandValues !== null) header[9] = reserve(islandValues);
  header[13] = cursor;

  const bytes = new Uint8Array(cursor);
  const view = new DataView(bytes.buffer);
  cursor = 0;
  function write(words: readonly number[]): void {
    for (let index = 0; index < words.length; index++) {
      view.setInt32(cursor, words[index], true);
      cursor += 4;
    }
  }
  write(header);
  write(fastSpecs);
  if (dense) {
    // Materialize the final i16 table in place. No per-cell conversion pass.
    bytes.fill(0xff, asciiOffset, sparseOffset);
    for (const state of dfa.states) {
      const base = asciiOffset + state.id * ASCII_CLASS_LIMIT * 2;
      if (state.id < 0 || state.id >= dfa.states.length) {
        throw new Error(`Invalid DFA state ${state.id} in Wasm lexer table.`);
      }
      for (const { start, end, target } of state.transitions) {
        if (start >= ASCII_CLASS_LIMIT) continue;
        if (target < -32_768 || target > 32_767) {
          throw new Error(
            `Wasm lexer table i16 value ${target} is out of range.`,
          );
        }
        const last = Math.min(ASCII_CLASS_LIMIT - 1, end);
        for (let cp = Math.max(0, start); cp <= last; cp++) {
          view.setInt16(base + cp * 2, target, true);
        }
      }
    }
    cursor = sparseOffset;
  }
  for (const section of sections) write(section);
  return bytes;
}
