import {
  decodeCompactPlanBinary,
  encodeCompactPlanBinary,
} from "./compact_plan_binary.ts";
import {
  PARSER_PLAN_FORMAT,
  PARSER_PLAN_RUNTIME_METADATA_VERSION,
  PARSER_PLAN_VERSION,
  WASM_CORE_PLAN_FORMAT_VERSION,
  WASM_CORE_PLAN_MAGIC,
} from "../targets/runtime/parser_plan_contract.ts";

const HOST_LITTLE_ENDIAN = (() => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt32(0, 1, true);
  return new Int32Array(bytes.buffer)[0] === 1;
})();

const CORE_PLAN_HEADER_I32_COUNT = 36;
const CORE_PLAN_HEADER_BYTES = CORE_PLAN_HEADER_I32_COUNT * 4;
const CORE_HEADER_MAGIC = 0;
const CORE_HEADER_FORMAT_VERSION = 1;
const CORE_HEADER_PARSER_PLAN_VERSION = 2;
const CORE_HEADER_DFA_STATE_COUNT = 3;
const CORE_HEADER_ISLAND_STATE_COUNT = 4;
const CORE_HEADER_FAST_SPECS = 5;
const CORE_HEADER_ASCII_TRANSITIONS = 6;
const CORE_HEADER_TRANSITION_ROWS = 7;
const CORE_HEADER_TRANSITIONS = 8;
const CORE_HEADER_ISLAND_PLAN = 9;
const CORE_HEADER_RETIRED_ACTION_PAIRS = 10;
const CORE_HEADER_RETIRED_GOTO_ROWS = 11;
const CORE_HEADER_RETIRED_GOTO_PAIRS = 12;
const CORE_HEADER_BYTE_LENGTH = 13;
const CORE_HEADER_SPEC_COUNT = 14;
const CORE_HEADER_RETIRED_EOF_TERMINAL = 15;
const CORE_HEADER_RETIRED_SPEC_TERMINALS = 16;
const CORE_HEADER_ACCEPT_CANDIDATE_ROWS = 17;
const CORE_HEADER_ACCEPT_CANDIDATES = 18;
const CORE_HEADER_RETIRED_PRODUCTION_COUNT = 19;
const CORE_HEADER_RETIRED_PRODUCTIONS = 20;
const CORE_HEADER_SPEC_FLAGS = 21;
const CORE_HEADER_SPEC_FOLLOW_STARTS = 22;
const CORE_HEADER_SPEC_NOT_FOLLOW_STARTS = 23;
const CORE_HEADER_GUARD_STATE_COUNT = 24;
const CORE_HEADER_GUARD_ACCEPTS = 25;
const CORE_HEADER_GUARD_TRANSITION_ROWS = 26;
const CORE_HEADER_GUARD_TRANSITIONS = 27;
const CORE_HEADER_SPEC_WORD_ROWS = 28;
const CORE_HEADER_WORD_ROWS = 29;
const CORE_HEADER_WORD_CODE_POINTS = 30;
const CORE_HEADER_DFA_START_STATE = 31;
const CORE_HEADER_ALPHABET_CLASS_COUNT = 32;
const CORE_HEADER_ALPHABET_ASCII_CLASSES = 33;
const CORE_HEADER_ALPHABET_RANGE_COUNT = 34;
const CORE_HEADER_ALPHABET_RANGES = 35;
const I32_BYTES = 4;
const ASCII_CLASS_LIMIT = 128;
const MAX_CODE_POINT = 0x10ffff;

// Ceiling on segment-state checks when verifying the alphabet partition. The
// work is inherent to the property, but both of its factors grow with plan
// size, so an untrusted plan could otherwise buy quadratic validation time.
// The shipped example grammars sit near 10^4 and the large-runtime fixture
// near 5x10^4, so this leaves roughly three orders of magnitude of headroom.
const MAX_ALPHABET_PARTITION_WORK = 1 << 24;
const COMPACT_I16_OFFSET_TAG = 2;
const COMPACT_U16_OFFSET_BASE = 0x4000_0000;
const WASM_PLAN_RUNTIME_SECTION_MAGIC = new Uint8Array([
  66,
  65,
  66,
  65,
  95,
  87,
  65,
  83,
  77,
  95,
  82,
  84,
  0,
]);
export {
  PARSER_PLAN_RUNTIME_METADATA_VERSION as parserPlanRuntimeMetadataVersion,
};

export interface DecodedWasmParserPlan {
  readonly coreByteLength: number;
  readonly parserPlanVersion: number;
  readonly runtimeMetadataVersion: number;
  readonly compactRuntimePlan: unknown;
}

export interface ValidatedWasmParserPlan {
  readonly coreByteLength: number;
  readonly parserPlanVersion: number;
  readonly runtimeMetadataVersion: number;
  readonly runtimeMetadataHeaderOffset: number;
  readonly runtimeMetadataOffset: number;
  readonly runtimeMetadataLength: number;
}

export interface WasmParserPlanInfo {
  readonly format: typeof PARSER_PLAN_FORMAT;
  readonly coreFormatVersion: number;
  readonly parserPlanVersion: number;
  readonly runtimeMetadataVersion: number;
  readonly totalBytes: number;
  readonly corePlanBytes: number;
  readonly runtimeMetadataHeaderBytes: number;
  readonly runtimeMetadataBytes: number;
  readonly tables: {
    readonly lexerStates: number;
    readonly lexerTransitions: number;
    readonly lexerSpecifications: number;
    readonly lexerAcceptCandidates: number;
  };
}

interface CompactSectionOffset {
  readonly offset: number;
  readonly cellBytes: 2 | 4;
}

export function encodeCombinedWasmParserPlan(
  corePlanBytes: Uint8Array,
  compactRuntimePlan: unknown,
): Uint8Array {
  const core = validateCorePlan(corePlanBytes);
  if (core.coreByteLength !== corePlanBytes.byteLength) {
    throw new Error("Wasm core parser plan bytes contain trailing data.");
  }
  const compactBytes = encodeCompactPlanBinary(compactRuntimePlan);
  const headerLength = WASM_PLAN_RUNTIME_SECTION_MAGIC.byteLength +
    I32_BYTES * 2;
  const combined = new Uint8Array(
    corePlanBytes.byteLength + headerLength + compactBytes.byteLength,
  );
  combined.set(corePlanBytes, 0);
  let offset = corePlanBytes.byteLength;
  combined.set(WASM_PLAN_RUNTIME_SECTION_MAGIC, offset);
  offset += WASM_PLAN_RUNTIME_SECTION_MAGIC.byteLength;
  const combinedView = new DataView(
    combined.buffer,
    combined.byteOffset,
    combined.byteLength,
  );
  writeU32(combinedView, offset, PARSER_PLAN_RUNTIME_METADATA_VERSION);
  offset += I32_BYTES;
  writeU32(combinedView, offset, compactBytes.byteLength);
  offset += I32_BYTES;
  combined.set(compactBytes, offset);
  return combined;
}

export function decodeCombinedWasmParserPlan(
  planBytes: Uint8Array,
): DecodedWasmParserPlan {
  const validated = validateCombinedWasmParserPlan(planBytes);
  const compactRuntimePlan = decodeCompactPlanBinary(
    planBytes.subarray(
      validated.runtimeMetadataOffset,
      validated.runtimeMetadataOffset + validated.runtimeMetadataLength,
    ),
  );
  return {
    coreByteLength: validated.coreByteLength,
    parserPlanVersion: validated.parserPlanVersion,
    runtimeMetadataVersion: validated.runtimeMetadataVersion,
    compactRuntimePlan,
  };
}

export function validateCombinedWasmParserPlan(
  planBytes: Uint8Array,
): ValidatedWasmParserPlan {
  const core = validateCorePlan(planBytes);
  const view = core.view;
  let offset = core.coreByteLength;
  if (
    planBytes.byteLength <
      offset + WASM_PLAN_RUNTIME_SECTION_MAGIC.byteLength + I32_BYTES * 2
  ) {
    throw new Error("Wasm parser plan is missing runtime metadata.");
  }
  const runtimeMetadataHeaderOffset = offset;
  for (let index = 0; index < WASM_PLAN_RUNTIME_SECTION_MAGIC.length; index++) {
    if (planBytes[offset + index] !== WASM_PLAN_RUNTIME_SECTION_MAGIC[index]) {
      throw new Error("Wasm parser plan runtime metadata magic is invalid.");
    }
  }
  offset += WASM_PLAN_RUNTIME_SECTION_MAGIC.byteLength;
  const sectionVersion = readU32(view, offset);
  offset += I32_BYTES;
  if (sectionVersion !== PARSER_PLAN_RUNTIME_METADATA_VERSION) {
    throw new Error(
      `Unsupported Wasm parser plan runtime metadata version ${sectionVersion}.`,
    );
  }
  const compactLength = readU32(view, offset);
  offset += I32_BYTES;
  if (offset + compactLength !== planBytes.byteLength) {
    throw new Error("Wasm parser plan runtime metadata length is invalid.");
  }
  return {
    coreByteLength: core.coreByteLength,
    parserPlanVersion: core.parserPlanVersion,
    runtimeMetadataVersion: sectionVersion,
    runtimeMetadataHeaderOffset,
    runtimeMetadataOffset: offset,
    runtimeMetadataLength: compactLength,
  };
}

export function inspectCombinedWasmParserPlan(
  planBytes: Uint8Array,
): WasmParserPlanInfo {
  const validated = validateCombinedWasmParserPlan(planBytes);
  const view = new DataView(
    planBytes.buffer,
    planBytes.byteOffset,
    planBytes.byteLength,
  );
  const dfaStateCount = readI32(view, CORE_HEADER_DFA_STATE_COUNT);
  const transitionRows = decodeCompactOffset(
    readI32(view, CORE_HEADER_TRANSITION_ROWS),
    "transition rows",
  );
  const acceptCandidateRows = decodeCompactOffset(
    readI32(view, CORE_HEADER_ACCEPT_CANDIDATE_ROWS),
    "lexer accept candidate rows",
  );
  return {
    format: PARSER_PLAN_FORMAT,
    coreFormatVersion: WASM_CORE_PLAN_FORMAT_VERSION,
    parserPlanVersion: validated.parserPlanVersion,
    runtimeMetadataVersion: validated.runtimeMetadataVersion,
    totalBytes: planBytes.byteLength,
    corePlanBytes: validated.coreByteLength,
    runtimeMetadataHeaderBytes: validated.runtimeMetadataOffset -
      validated.runtimeMetadataHeaderOffset,
    runtimeMetadataBytes: validated.runtimeMetadataLength,
    tables: {
      lexerStates: dfaStateCount,
      lexerTransitions: readRowValue(
        view,
        transitionRows,
        dfaStateCount,
      ),
      lexerSpecifications: readI32(view, CORE_HEADER_SPEC_COUNT),
      lexerAcceptCandidates: readRowValue(
        view,
        acceptCandidateRows,
        dfaStateCount,
      ),
    },
  };
}

function validateCorePlan(planBytes: Uint8Array): {
  readonly coreByteLength: number;
  readonly parserPlanVersion: number;
  readonly view: DataView;
} {
  if (!(planBytes instanceof Uint8Array)) {
    throw new TypeError("Wasm parser plan must be a Uint8Array.");
  }
  if (planBytes.byteLength < CORE_PLAN_HEADER_BYTES) {
    throw new Error("Wasm parser plan is truncated.");
  }
  const view = new DataView(
    planBytes.buffer,
    planBytes.byteOffset,
    planBytes.byteLength,
  );
  const magic = readI32(view, CORE_HEADER_MAGIC);
  if (magic !== WASM_CORE_PLAN_MAGIC) {
    throw new Error("Wasm parser plan magic is invalid.");
  }
  const formatVersion = readI32(view, CORE_HEADER_FORMAT_VERSION);
  if (formatVersion !== WASM_CORE_PLAN_FORMAT_VERSION) {
    throw new Error(
      `Unsupported Wasm parser plan core format version ${formatVersion}.`,
    );
  }
  const parserPlanVersion = readI32(
    view,
    CORE_HEADER_PARSER_PLAN_VERSION,
  );
  if (parserPlanVersion !== PARSER_PLAN_VERSION) {
    throw new Error(`Unsupported parser plan version ${parserPlanVersion}.`);
  }
  const dfaStateCount = readNonNegativeI32(
    view,
    CORE_HEADER_DFA_STATE_COUNT,
    "DFA state count",
  );
  const islandStateCount = readNonNegativeI32(
    view,
    CORE_HEADER_ISLAND_STATE_COUNT,
    "island state count",
  );
  if (islandStateCount > 7) {
    throw new Error(
      `Wasm island plan has ${islandStateCount} states, expected at most 7.`,
    );
  }
  const coreByteLength = readNonNegativeI32(
    view,
    CORE_HEADER_BYTE_LENGTH,
    "core byte length",
  );
  if (coreByteLength < CORE_PLAN_HEADER_BYTES) {
    throw new Error("Wasm parser plan core byte length is invalid.");
  }
  if (coreByteLength > planBytes.byteLength) {
    throw new Error("Wasm parser plan core byte length exceeds file length.");
  }

  const fastSpecs = readI32(view, CORE_HEADER_FAST_SPECS);
  const asciiTransitions = decodeOptionalCompactI16Offset(
    readI32(view, CORE_HEADER_ASCII_TRANSITIONS),
    "ASCII transitions",
  );
  const transitionRows = decodeCompactOffset(
    readI32(view, CORE_HEADER_TRANSITION_ROWS),
    "transition rows",
  );
  const transitions = readI32(view, CORE_HEADER_TRANSITIONS);
  for (
    const retiredHeader of [
      CORE_HEADER_RETIRED_ACTION_PAIRS,
      CORE_HEADER_RETIRED_GOTO_ROWS,
      CORE_HEADER_RETIRED_GOTO_PAIRS,
      CORE_HEADER_RETIRED_SPEC_TERMINALS,
      CORE_HEADER_RETIRED_PRODUCTION_COUNT,
      CORE_HEADER_RETIRED_PRODUCTIONS,
    ]
  ) {
    if (readI32(view, retiredHeader) !== 0) {
      throw new Error(
        `Wasm island plan retired header ${retiredHeader} must be zero.`,
      );
    }
  }
  const specCount = readNonNegativeI32(
    view,
    CORE_HEADER_SPEC_COUNT,
    "lexer spec count",
  );
  const islandPlan = readI32(view, CORE_HEADER_ISLAND_PLAN);
  if (islandStateCount === 0) {
    if (islandPlan !== 0) {
      throw new Error(
        `Lexer-only Wasm plan has island section offset ${islandPlan}.`,
      );
    }
  } else {
    validateIslandPlan(
      view,
      islandPlan,
      islandStateCount,
      specCount,
      coreByteLength,
    );
  }
  if (readI32(view, CORE_HEADER_RETIRED_EOF_TERMINAL) !== -1) {
    throw new Error("Wasm island plan retired EOF terminal must be -1.");
  }
  const acceptCandidateRows = decodeCompactOffset(
    readI32(view, CORE_HEADER_ACCEPT_CANDIDATE_ROWS),
    "lexer accept candidate rows",
  );
  const acceptCandidates = readI32(view, CORE_HEADER_ACCEPT_CANDIDATES);
  const specFlags = readI32(view, CORE_HEADER_SPEC_FLAGS);
  const specFollowStarts = readI32(view, CORE_HEADER_SPEC_FOLLOW_STARTS);
  const specNotFollowStarts = readI32(
    view,
    CORE_HEADER_SPEC_NOT_FOLLOW_STARTS,
  );
  const guardStateCount = readNonNegativeI32(
    view,
    CORE_HEADER_GUARD_STATE_COUNT,
    "contextual guard state count",
  );
  const guardAccepts = readI32(view, CORE_HEADER_GUARD_ACCEPTS);
  const guardTransitionRows = decodeCompactOffset(
    readI32(view, CORE_HEADER_GUARD_TRANSITION_ROWS),
    "contextual guard transition rows",
  );
  const guardTransitions = readI32(
    view,
    CORE_HEADER_GUARD_TRANSITIONS,
  );
  const specWordRows = decodeCompactOffset(
    readI32(view, CORE_HEADER_SPEC_WORD_ROWS),
    "contextual excluded-word spec rows",
  );
  const wordRows = readI32(view, CORE_HEADER_WORD_ROWS);
  const wordCodePoints = readI32(
    view,
    CORE_HEADER_WORD_CODE_POINTS,
  );
  const dfaStartState = readNonNegativeI32(
    view,
    CORE_HEADER_DFA_START_STATE,
    "DFA start state",
  );
  if (dfaStartState >= dfaStateCount) {
    throw new Error(
      `Wasm parser plan DFA start state ${dfaStartState} is outside [0, ${dfaStateCount}).`,
    );
  }
  const alphabetClassCount = readNonNegativeI32(
    view,
    CORE_HEADER_ALPHABET_CLASS_COUNT,
    "alphabet class count",
  );
  if (alphabetClassCount < 1) {
    throw new Error("Wasm parser plan alphabet has no equivalence classes.");
  }
  const alphabetAsciiClasses = readI32(
    view,
    CORE_HEADER_ALPHABET_ASCII_CLASSES,
  );
  const alphabetRangeCount = readNonNegativeI32(
    view,
    CORE_HEADER_ALPHABET_RANGE_COUNT,
    "alphabet range count",
  );
  if (alphabetRangeCount < 1) {
    throw new Error("Wasm parser plan alphabet range list is empty.");
  }
  const alphabetRanges = readI32(view, CORE_HEADER_ALPHABET_RANGES);

  validateSection(
    "lexer fast specs",
    fastSpecs,
    checkedMul(dfaStateCount, I32_BYTES, "lexer fast spec byte length"),
    coreByteLength,
  );
  if (asciiTransitions !== null) {
    validateSection(
      "ASCII transitions",
      asciiTransitions.offset,
      checkedMul(
        checkedMul(dfaStateCount, 128, "ASCII transition count"),
        asciiTransitions.cellBytes,
        "ASCII transition byte length",
      ),
      coreByteLength,
    );
  }
  validateSection(
    "transition rows",
    transitionRows.offset,
    checkedMul(
      dfaStateCount + 1,
      transitionRows.cellBytes,
      "transition row byte length",
    ),
    coreByteLength,
  );
  validateSection("transitions", transitions, 0, coreByteLength);
  validateSection(
    "lexer accept candidate rows",
    acceptCandidateRows.offset,
    checkedMul(
      dfaStateCount + 1,
      acceptCandidateRows.cellBytes,
      "lexer accept candidate row byte length",
    ),
    coreByteLength,
  );
  validateSection(
    "lexer accept candidates",
    acceptCandidates,
    0,
    coreByteLength,
  );
  validateSection(
    "lexer spec flags",
    specFlags,
    checkedMul(specCount, I32_BYTES, "lexer spec flag byte length"),
    coreByteLength,
  );
  validateSection(
    "lexer spec positive guards",
    specFollowStarts,
    checkedMul(specCount, I32_BYTES, "lexer spec positive guard byte length"),
    coreByteLength,
  );
  validateSection(
    "lexer spec negative guards",
    specNotFollowStarts,
    checkedMul(specCount, I32_BYTES, "lexer spec negative guard byte length"),
    coreByteLength,
  );
  validateSection(
    "contextual guard accepts",
    guardAccepts,
    checkedMul(guardStateCount, I32_BYTES, "guard accept byte length"),
    coreByteLength,
  );
  validateSection(
    "contextual guard transition rows",
    guardTransitionRows.offset,
    checkedMul(
      guardStateCount + 1,
      guardTransitionRows.cellBytes,
      "guard transition row byte length",
    ),
    coreByteLength,
  );
  validateSection(
    "contextual guard transitions",
    guardTransitions,
    0,
    coreByteLength,
  );
  validateSection(
    "contextual excluded-word spec rows",
    specWordRows.offset,
    checkedMul(
      specCount + 1,
      specWordRows.cellBytes,
      "excluded-word spec row byte length",
    ),
    coreByteLength,
  );
  validateSection("contextual excluded-word rows", wordRows, 0, coreByteLength);
  validateSection(
    "contextual excluded-word code points",
    wordCodePoints,
    0,
    coreByteLength,
  );
  validateMonotonicRows(
    view,
    transitionRows,
    dfaStateCount + 1,
    "transition rows",
  );
  validateMonotonicRows(
    view,
    acceptCandidateRows,
    dfaStateCount + 1,
    "lexer accept candidate rows",
  );
  validateMonotonicRows(
    view,
    guardTransitionRows,
    guardStateCount + 1,
    "contextual guard transition rows",
  );
  validateMonotonicRows(
    view,
    specWordRows,
    specCount + 1,
    "contextual excluded-word spec rows",
  );
  const acceptCandidateCount = readRowValue(
    view,
    acceptCandidateRows,
    dfaStateCount,
  );
  validateSection(
    "lexer accept candidates",
    acceptCandidates,
    checkedMul(
      acceptCandidateCount,
      I32_BYTES,
      "lexer accept candidate byte length",
    ),
    coreByteLength,
  );
  for (let index = 0; index < acceptCandidateCount; index++) {
    const candidate = view.getInt32(
      acceptCandidates + index * I32_BYTES,
      true,
    );
    if (candidate < 0 || candidate >= specCount) {
      throw new Error(
        `Wasm parser plan lexer accept candidate ${candidate} is invalid.`,
      );
    }
  }
  for (let state = 0; state < dfaStateCount; state++) {
    const fastSpec = view.getInt32(
      fastSpecs + state * I32_BYTES,
      true,
    );
    if (fastSpec < -1 || fastSpec >= specCount) {
      throw new Error(
        `Wasm parser plan lexer fast spec ${fastSpec} for state ${state} is invalid.`,
      );
    }
    if (fastSpec < 0) {
      continue;
    }
    const candidateStart = readRowValue(
      view,
      acceptCandidateRows,
      state,
    );
    const candidateEnd = readRowValue(
      view,
      acceptCandidateRows,
      state + 1,
    );
    if (candidateEnd !== candidateStart + 1) {
      throw new Error(
        `Wasm parser plan lexer fast spec for state ${state} does not name a singleton candidate row.`,
      );
    }
    const candidate = view.getInt32(
      acceptCandidates + candidateStart * I32_BYTES,
      true,
    );
    if (candidate !== fastSpec) {
      throw new Error(
        `Wasm parser plan lexer fast spec ${fastSpec} for state ${state} does not match candidate ${candidate}.`,
      );
    }
    const flags = view.getInt32(
      specFlags + fastSpec * I32_BYTES,
      true,
    );
    const notFollowStart = view.getInt32(
      specNotFollowStarts + fastSpec * I32_BYTES,
      true,
    );
    const wordStart = readRowValue(view, specWordRows, fastSpec);
    const wordEnd = readRowValue(view, specWordRows, fastSpec + 1);
    if ((flags & 6) !== 0 || notFollowStart >= 0 || wordStart !== wordEnd) {
      throw new Error(
        `Wasm parser plan lexer fast spec ${fastSpec} for state ${state} has a source guard.`,
      );
    }
  }
  const guardTransitionCount = readRowValue(
    view,
    guardTransitionRows,
    guardStateCount,
  );
  validateSection(
    "contextual guard transitions",
    guardTransitions,
    checkedMul(
      guardTransitionCount,
      3 * I32_BYTES,
      "contextual guard transition byte length",
    ),
    coreByteLength,
  );
  for (let spec = 0; spec < specCount; spec++) {
    const flags = view.getInt32(
      specFlags + spec * I32_BYTES,
      true,
    );
    if (flags < 0 || flags > 7) {
      throw new Error(
        `Wasm parser plan lexer spec ${spec} has invalid contextual flags ${flags}.`,
      );
    }
    const followStart = view.getInt32(
      specFollowStarts + spec * I32_BYTES,
      true,
    );
    const notFollowStart = view.getInt32(
      specNotFollowStarts + spec * I32_BYTES,
      true,
    );
    if (followStart < -1 || followStart >= guardStateCount) {
      throw new Error(
        `Wasm parser plan lexer spec ${spec} has invalid guard state ${followStart}.`,
      );
    }
    if (notFollowStart < -1 || notFollowStart >= guardStateCount) {
      throw new Error(
        `Wasm parser plan lexer spec ${spec} has invalid guard state ${notFollowStart}.`,
      );
    }
    const hasPositiveGuard = flags & 4;
    if (hasPositiveGuard !== 0 && followStart < 0) {
      throw new Error(
        `Wasm parser plan lexer spec ${spec} is missing its positive guard.`,
      );
    }
    if (hasPositiveGuard === 0 && followStart >= 0) {
      throw new Error(
        `Wasm parser plan lexer spec ${spec} has an unflagged positive guard.`,
      );
    }
    const contextual = flags & 1;
    if (contextual === 0) {
      if ((flags & 6) !== 0 || notFollowStart >= 0) {
        throw new Error(
          `Wasm parser plan ordinary lexer spec ${spec} has contextual guards.`,
        );
      }
    }
  }
  for (let index = 0; index < guardTransitionCount; index++) {
    const transitionOffset = guardTransitions + index * 3 * I32_BYTES;
    const start = view.getInt32(transitionOffset, true);
    const end = view.getInt32(transitionOffset + I32_BYTES, true);
    const target = view.getInt32(
      transitionOffset + 2 * I32_BYTES,
      true,
    );
    const startIsScalar = start >= 0 && start <= 0x10ffff &&
      !(start >= 0xd800 && start <= 0xdfff);
    const endIsScalar = end >= 0 && end <= 0x10ffff &&
      !(end >= 0xd800 && end <= 0xdfff);
    if (!startIsScalar || !endIsScalar || start > end) {
      throw new Error(
        `Wasm parser plan contextual guard transition ${index} has an invalid range.`,
      );
    }
    if (target < 0 || target >= guardStateCount) {
      throw new Error(
        `Wasm parser plan contextual guard transition ${index} has invalid target ${target}.`,
      );
    }
  }
  const wordCount = readRowValue(view, specWordRows, specCount);
  for (let spec = 0; spec < specCount; spec++) {
    const start = readRowValue(view, specWordRows, spec);
    const end = readRowValue(view, specWordRows, spec + 1);
    const flags = view.getInt32(
      specFlags + spec * I32_BYTES,
      true,
    );
    if (start !== end && (flags & 1) === 0) {
      throw new Error(
        `Wasm parser plan ordinary lexer spec ${spec} has excluded words.`,
      );
    }
  }
  validateSection(
    "contextual excluded-word rows",
    wordRows,
    checkedMul(wordCount + 1, I32_BYTES, "excluded-word row byte length"),
    coreByteLength,
  );
  const decodedWordRows = { offset: wordRows, cellBytes: 4 as const };
  validateMonotonicRows(
    view,
    decodedWordRows,
    wordCount + 1,
    "contextual excluded-word rows",
  );
  const wordCodePointCount = readRowValue(
    view,
    decodedWordRows,
    wordCount,
  );
  validateSection(
    "contextual excluded-word code points",
    wordCodePoints,
    checkedMul(
      wordCodePointCount,
      I32_BYTES,
      "excluded-word code point byte length",
    ),
    coreByteLength,
  );
  for (let word = 0; word < wordCount; word++) {
    const start = readRowValue(view, decodedWordRows, word);
    const end = readRowValue(view, decodedWordRows, word + 1);
    if (start === end) {
      throw new Error(`Wasm parser plan excluded word ${word} is empty.`);
    }
    const first = view.getInt32(
      wordCodePoints + start * I32_BYTES,
      true,
    );
    const validFirst = first >= 65 && first <= 90 ||
      first >= 97 && first <= 122 || first === 95;
    if (!validFirst) {
      throw new Error(
        `Wasm parser plan excluded word ${word} has an invalid first code point.`,
      );
    }
  }
  for (let index = 0; index < wordCodePointCount; index++) {
    const codePoint = view.getInt32(
      wordCodePoints + index * I32_BYTES,
      true,
    );
    const validCodePoint = codePoint >= 65 && codePoint <= 90 ||
      codePoint >= 97 && codePoint <= 122 ||
      codePoint >= 48 && codePoint <= 57 || codePoint === 95;
    if (!validCodePoint) {
      throw new Error(
        `Wasm parser plan excluded-word code point ${codePoint} is invalid.`,
      );
    }
  }
  const transitionCount = readRowValue(
    view,
    transitionRows,
    dfaStateCount,
  );
  validateSection(
    "transitions",
    transitions,
    checkedMul(
      checkedMul(transitionCount, 3, "transition i32 count"),
      I32_BYTES,
      "transition byte length",
    ),
    coreByteLength,
  );
  validateSection(
    "alphabet ASCII classes",
    alphabetAsciiClasses,
    checkedMul(
      ASCII_CLASS_LIMIT,
      I32_BYTES,
      "alphabet ASCII class byte length",
    ),
    coreByteLength,
  );
  validateSection(
    "alphabet ranges",
    alphabetRanges,
    checkedMul(
      checkedMul(alphabetRangeCount, 3, "alphabet range i32 count"),
      I32_BYTES,
      "alphabet range byte length",
    ),
    coreByteLength,
  );
  validateAlphabetPartition(
    view,
    {
      dfaStateCount,
      asciiTransitions,
      transitionRows,
      transitions,
      classCount: alphabetClassCount,
      asciiClasses: alphabetAsciiClasses,
      ranges: alphabetRanges,
      rangeCount: alphabetRangeCount,
    },
  );
  return { coreByteLength, parserPlanVersion, view };
}

interface AlphabetPartitionInput {
  readonly dfaStateCount: number;
  readonly asciiTransitions: CompactSectionOffset | null;
  readonly transitionRows: CompactSectionOffset;
  readonly transitions: number;
  readonly classCount: number;
  readonly asciiClasses: number;
  readonly ranges: number;
  readonly rangeCount: number;
}

/**
 * Validates the persisted alphabet equivalence classes.
 *
 * The partition is the contract that makes a dense `(states x classes)`
 * transition table well defined, so a wrong partition would not corrupt the
 * shipping lexer - which reads the CSR rows - but would silently give a
 * class-table consumer different transitions. There is no cheaper way to catch
 * that than to check the defining property directly, so this recomputes the
 * per-segment target vectors from the CSR rows and requires every segment of a
 * class to agree with the first segment of that class.
 */
function validateAlphabetPartition(
  view: DataView,
  input: AlphabetPartitionInput,
): void {
  const asciiClasses = new Int32Array(ASCII_CLASS_LIMIT);
  for (let codePoint = 0; codePoint < ASCII_CLASS_LIMIT; codePoint++) {
    const classId = view.getInt32(
      input.asciiClasses + codePoint * I32_BYTES,
      true,
    );
    if (classId < 0 || classId >= input.classCount) {
      throw new Error(
        `Wasm parser plan alphabet class ${classId} at code point ${codePoint} is out of range.`,
      );
    }
    asciiClasses[codePoint] = classId;
  }

  // Segment boundaries of the partition, in ascending order: ASCII runs first,
  // then the range list, which must tile [ASCII_CLASS_LIMIT, MAX_CODE_POINT].
  const segmentStarts: number[] = [0];
  const segmentEnds: number[] = [];
  const segmentClasses: number[] = [asciiClasses[0]];
  for (let codePoint = 1; codePoint < ASCII_CLASS_LIMIT; codePoint++) {
    if (asciiClasses[codePoint] === asciiClasses[codePoint - 1]) continue;
    segmentEnds.push(codePoint - 1);
    segmentStarts.push(codePoint);
    segmentClasses.push(asciiClasses[codePoint]);
  }
  segmentEnds.push(ASCII_CLASS_LIMIT - 1);
  const asciiSegmentCount = segmentStarts.length;

  let expectedStart = ASCII_CLASS_LIMIT;
  for (let index = 0; index < input.rangeCount; index++) {
    const base = input.ranges + index * 3 * I32_BYTES;
    const start = view.getInt32(base, true);
    const end = view.getInt32(base + I32_BYTES, true);
    const classId = view.getInt32(base + 2 * I32_BYTES, true);
    if (start !== expectedStart) {
      throw new Error(
        `Wasm parser plan alphabet range ${index} starts at ${start}, expected ${expectedStart}.`,
      );
    }
    if (end < start || end > MAX_CODE_POINT) {
      throw new Error(
        `Wasm parser plan alphabet range ${index} has an invalid end ${end}.`,
      );
    }
    if (classId < 0 || classId >= input.classCount) {
      throw new Error(
        `Wasm parser plan alphabet range ${index} has class ${classId}, which is out of range.`,
      );
    }
    if (index > 0 && segmentClasses[segmentClasses.length - 1] === classId) {
      throw new Error(
        `Wasm parser plan alphabet range ${index} repeats the previous class ${classId} instead of being coalesced.`,
      );
    }
    segmentStarts.push(start);
    segmentEnds.push(end);
    segmentClasses.push(classId);
    expectedStart = end + 1;
  }
  if (expectedStart !== MAX_CODE_POINT + 1) {
    throw new Error(
      `Wasm parser plan alphabet ranges stop at ${
        expectedStart - 1
      }, expected ${MAX_CODE_POINT}.`,
    );
  }

  // Every class must own at least one segment, and there are at most
  // ASCII_CLASS_LIMIT + rangeCount segments, so a larger classCount cannot
  // describe a partition. Checked before allocating anything sized by it: this
  // runs on caller-supplied plan bytes, where a declared count is an attacker's
  // free variable rather than a fact.
  const segmentCount = segmentStarts.length;
  if (input.classCount > segmentCount) {
    throw new Error(
      `Wasm parser plan declares ${input.classCount} alphabet classes but only ${segmentCount} segments, so some class covers no code points.`,
    );
  }

  const classSeen = new Uint8Array(input.classCount);
  for (let index = 0; index < segmentCount; index++) {
    classSeen[segmentClasses[index]] = 1;
  }
  for (let classId = 0; classId < input.classCount; classId++) {
    if (classSeen[classId] === 0) {
      throw new Error(
        `Wasm parser plan alphabet class ${classId} covers no code points.`,
      );
    }
  }

  // Verifying the partition means checking, for every state, that all segments
  // of a class share a transition target. The obvious shape is a
  // segment-by-state matrix, but both dimensions grow with plan size, so that
  // is quadratic in the bytes a caller hands us: a valid 1.5 MB plan wanted
  // 14.7 GiB. Only one question is ever asked of that matrix - does this
  // segment agree with the first segment of its class - and one state at a
  // time answers it in O(classCount), because segments are walked in ascending
  // order so a class's first segment is always reached before its others.
  const firstSegmentOfClass = new Int32Array(input.classCount).fill(-1);
  for (let segment = 0; segment < segmentCount; segment++) {
    const classId = segmentClasses[segment];
    if (firstSegmentOfClass[classId] < 0) {
      firstSegmentOfClass[classId] = segment;
    }
  }

  // Work is still stateCount * segmentCount, which is inherent to the property
  // being checked. Bound it so a plan cannot buy unbounded validation time:
  // the shipped grammars sit near 10^4, and large-runtime near 5x10^4.
  const partitionWork = checkedMul(
    segmentCount,
    input.dfaStateCount,
    "alphabet partition work",
  );
  if (partitionWork > MAX_ALPHABET_PARTITION_WORK) {
    throw new Error(
      `Wasm parser plan alphabet partition needs ${partitionWork} segment-state checks, above the ${MAX_ALPHABET_PARTITION_WORK} limit.`,
    );
  }

  const segmentStartsArray = Int32Array.from(segmentStarts);
  const segmentEndsArray = Int32Array.from(segmentEnds);
  const segmentClassesArray = Int32Array.from(segmentClasses);
  const asciiTransitions = input.asciiTransitions;
  const dfaStateCount = input.dfaStateCount;
  const transitionsOffset = input.transitions;
  const classTarget = new Int32Array(input.classCount);

  if (asciiTransitions !== null) {
    const asciiBase = asciiTransitions.offset;
    const asciiIsI16 = asciiTransitions.cellBytes === 2;
    const byteOffset = view.byteOffset + asciiBase;
    let asciiI16View: Int16Array | null = null;
    if (HOST_LITTLE_ENDIAN && asciiIsI16 && (byteOffset & 1) === 0) {
      asciiI16View = new Int16Array(
        view.buffer,
        byteOffset,
        dfaStateCount * ASCII_CLASS_LIMIT,
      );
    }
    const isFirstCpOfClass = new Uint8Array(ASCII_CLASS_LIMIT);
    const seenAsciiClass = new Uint8Array(input.classCount);
    for (let cp = 0; cp < ASCII_CLASS_LIMIT; cp++) {
      const classId = asciiClasses[cp];
      if (seenAsciiClass[classId] === 0) {
        seenAsciiClass[classId] = 1;
        isFirstCpOfClass[cp] = 1;
      }
    }
    for (let state = 0; state < dfaStateCount; state++) {
      const stateAsciiOffset = asciiBase +
        state * ASCII_CLASS_LIMIT * asciiTransitions.cellBytes;
      if (asciiI16View !== null) {
        const rowBase = state * ASCII_CLASS_LIMIT;
        let mismatchCp = -1;
        for (let cp = 0; cp < ASCII_CLASS_LIMIT; cp++) {
          const target = asciiI16View[rowBase + cp];
          const classId = asciiClasses[cp];
          if (isFirstCpOfClass[cp] === 1) {
            if (target < -1 || target >= dfaStateCount) {
              throw new Error(
                `Wasm parser plan ASCII transition for state ${state} and code point ${cp} targets ${target}.`,
              );
            }
            classTarget[classId] = target;
          } else if (classTarget[classId] !== target) {
            mismatchCp = cp;
            break;
          }
        }
        if (mismatchCp >= 0) {
          // Slow error path: produce the exact segment/class diagnostic message.
          for (let segment = 0; segment < asciiSegmentCount; segment++) {
            const start = segmentStartsArray[segment];
            const end = segmentEndsArray[segment];
            const target = asciiI16View[rowBase + start];
            if (target < -1 || target >= dfaStateCount) {
              throw new Error(
                `Wasm parser plan ASCII transition for state ${state} and code point ${start} targets ${target}.`,
              );
            }
            for (let codePoint = start + 1; codePoint <= end; codePoint++) {
              const nextTarget = asciiI16View[rowBase + codePoint];
              if (nextTarget !== target) {
                throw new Error(
                  `Wasm parser plan ASCII class segment [${start}, ${end}] has targets ${target} and ${nextTarget} in state ${state}.`,
                );
              }
            }
            const classId = segmentClassesArray[segment];
            const first = firstSegmentOfClass[classId];
            if (segment === first) {
              classTarget[classId] = target;
            } else if (classTarget[classId] !== target) {
              throw new Error(
                `Wasm parser plan alphabet class ${classId} is not an equivalence class: lexer state ${state} goes to ${
                  classTarget[classId]
                } on code point ${
                  segmentStartsArray[first]
                } but to ${target} on code point ${start}.`,
              );
            }
          }
        }
      } else if (asciiIsI16) {
        for (let segment = 0; segment < asciiSegmentCount; segment++) {
          const start = segmentStartsArray[segment];
          const end = segmentEndsArray[segment];
          const target = view.getInt16(stateAsciiOffset + start * 2, true);
          if (target < -1 || target >= dfaStateCount) {
            throw new Error(
              `Wasm parser plan ASCII transition for state ${state} and code point ${start} targets ${target}.`,
            );
          }
          for (let codePoint = start + 1; codePoint <= end; codePoint++) {
            const nextTarget = view.getInt16(
              stateAsciiOffset + codePoint * 2,
              true,
            );
            if (nextTarget !== target) {
              throw new Error(
                `Wasm parser plan ASCII class segment [${start}, ${end}] has targets ${target} and ${nextTarget} in state ${state}.`,
              );
            }
          }
          const classId = segmentClassesArray[segment];
          const first = firstSegmentOfClass[classId];
          if (segment === first) {
            classTarget[classId] = target;
          } else if (classTarget[classId] !== target) {
            throw new Error(
              `Wasm parser plan alphabet class ${classId} is not an equivalence class: lexer state ${state} goes to ${
                classTarget[classId]
              } on code point ${
                segmentStartsArray[first]
              } but to ${target} on code point ${start}.`,
            );
          }
        }
      } else {
        for (let segment = 0; segment < asciiSegmentCount; segment++) {
          const start = segmentStartsArray[segment];
          const end = segmentEndsArray[segment];
          const target = view.getInt32(stateAsciiOffset + start * 4, true);
          if (target < -1 || target >= dfaStateCount) {
            throw new Error(
              `Wasm parser plan ASCII transition for state ${state} and code point ${start} targets ${target}.`,
            );
          }
          for (let codePoint = start + 1; codePoint <= end; codePoint++) {
            const nextTarget = view.getInt32(
              stateAsciiOffset + codePoint * 4,
              true,
            );
            if (nextTarget !== target) {
              throw new Error(
                `Wasm parser plan ASCII class segment [${start}, ${end}] has targets ${target} and ${nextTarget} in state ${state}.`,
              );
            }
          }
          const classId = segmentClassesArray[segment];
          const first = firstSegmentOfClass[classId];
          if (segment === first) {
            classTarget[classId] = target;
          } else if (classTarget[classId] !== target) {
            throw new Error(
              `Wasm parser plan alphabet class ${classId} is not an equivalence class: lexer state ${state} goes to ${
                classTarget[classId]
              } on code point ${
                segmentStartsArray[first]
              } but to ${target} on code point ${start}.`,
            );
          }
        }
      }

      const rowStart = readRowValue(view, input.transitionRows, state);
      const rowEnd = readRowValue(view, input.transitionRows, state + 1);
      let cursor = rowStart;
      let previousEnd = -1;
      for (let segment = asciiSegmentCount; segment < segmentCount; segment++) {
        const start = segmentStartsArray[segment];
        const end = segmentEndsArray[segment];
        let target = -1;
        while (cursor < rowEnd) {
          const base = transitionsOffset + cursor * 12;
          const rangeStart = view.getInt32(base, true);
          const rangeEnd = view.getInt32(base + 4, true);
          if (rangeStart < ASCII_CLASS_LIMIT) {
            throw new Error(
              `Wasm parser plan lexer state ${state} retains ASCII range [${rangeStart}, ${rangeEnd}] alongside a dense ASCII table.`,
            );
          }
          if (rangeStart > rangeEnd || rangeStart <= previousEnd) {
            throw new Error(
              `Wasm parser plan lexer state ${state} has transitions that are not ascending and disjoint.`,
            );
          }
          if (rangeEnd < start) {
            previousEnd = rangeEnd;
            cursor++;
            continue;
          }
          if (rangeStart <= start) {
            if (rangeEnd < end) {
              throw new Error(
                `Wasm parser plan lexer state ${state} has a transition ending at ${rangeEnd} inside alphabet segment [${start}, ${end}].`,
              );
            }
            target = view.getInt32(base + 8, true);
            break;
          }
          if (rangeStart <= end) {
            throw new Error(
              `Wasm parser plan lexer state ${state} has a transition starting at ${rangeStart} inside alphabet segment [${start}, ${end}].`,
            );
          }
          break;
        }
        const classId = segmentClassesArray[segment];
        const first = firstSegmentOfClass[classId];
        if (segment === first) {
          classTarget[classId] = target;
        } else if (classTarget[classId] !== target) {
          throw new Error(
            `Wasm parser plan alphabet class ${classId} is not an equivalence class: lexer state ${state} goes to ${
              classTarget[classId]
            } on code point ${
              segmentStartsArray[first]
            } but to ${target} on code point ${start}.`,
          );
        }
      }
    }
    return;
  }

  for (let state = 0; state < dfaStateCount; state++) {
    const rowStart = readRowValue(view, input.transitionRows, state);
    const rowEnd = readRowValue(view, input.transitionRows, state + 1);
    let cursor = rowStart;
    let previousEnd = -1;
    for (let segment = 0; segment < segmentCount; segment++) {
      const start = segmentStartsArray[segment];
      const end = segmentEndsArray[segment];
      let target = -1;
      while (cursor < rowEnd) {
        const base = transitionsOffset + cursor * 12;
        const rangeStart = view.getInt32(base, true);
        const rangeEnd = view.getInt32(base + 4, true);
        if (rangeStart > rangeEnd || rangeStart <= previousEnd) {
          throw new Error(
            `Wasm parser plan lexer state ${state} has transitions that are not ascending and disjoint.`,
          );
        }
        if (rangeEnd < start) {
          previousEnd = rangeEnd;
          cursor++;
          continue;
        }
        if (rangeStart <= start) {
          if (rangeEnd < end) {
            throw new Error(
              `Wasm parser plan lexer state ${state} has a transition ending at ${rangeEnd} inside alphabet segment [${start}, ${end}].`,
            );
          }
          target = view.getInt32(base + 8, true);
          break;
        }
        if (rangeStart <= end) {
          throw new Error(
            `Wasm parser plan lexer state ${state} has a transition starting at ${rangeStart} inside alphabet segment [${start}, ${end}].`,
          );
        }
        break;
      }
      const classId = segmentClassesArray[segment];
      const first = firstSegmentOfClass[classId];
      if (segment === first) {
        classTarget[classId] = target;
      } else if (classTarget[classId] !== target) {
        throw new Error(
          `Wasm parser plan alphabet class ${classId} is not an equivalence class: lexer state ${state} goes to ${
            classTarget[classId]
          } on code point ${
            segmentStartsArray[first]
          } but to ${target} on code point ${start}.`,
        );
      }
    }
  }
}

function validateSection(
  name: string,
  offset: number,
  byteLength: number,
  coreByteLength: number,
): void {
  if (offset < CORE_PLAN_HEADER_BYTES) {
    throw new Error(`Wasm parser plan ${name} offset is invalid.`);
  }
  if (offset % I32_BYTES !== 0) {
    throw new Error(`Wasm parser plan ${name} offset is not aligned.`);
  }
  if (offset + byteLength > coreByteLength) {
    throw new Error(`Wasm parser plan ${name} section exceeds core length.`);
  }
}

function validateIslandPlan(
  view: DataView,
  offset: number,
  stateCount: number,
  specCount: number,
  coreByteLength: number,
): void {
  const fixedI32Count = 8;
  validateSection(
    "island plan",
    offset,
    fixedI32Count * I32_BYTES,
    coreByteLength,
  );
  const terminalCount = view.getInt32(offset, true);
  if (terminalCount < 1) {
    throw new Error(
      `Wasm parser plan island terminal count ${terminalCount} is invalid.`,
    );
  }
  const transitionCount = checkedMul(
    stateCount,
    terminalCount,
    "island transition count",
  );
  const sectionI32Count = fixedI32Count + specCount + transitionCount * 2;
  if (!Number.isSafeInteger(sectionI32Count)) {
    throw new Error("Wasm parser plan island section length is unsafe.");
  }
  validateSection(
    "island plan",
    offset,
    checkedMul(sectionI32Count, I32_BYTES, "island plan byte length"),
    coreByteLength,
  );
  const startState = view.getInt32(offset + I32_BYTES, true);
  if (startState !== 0) {
    throw new Error(
      `Wasm parser plan island starts at state ${startState}, expected 0.`,
    );
  }
  const acceptingMask = view.getInt32(offset + I32_BYTES * 2, true);
  const validAcceptingMask = (1 << stateCount) - 1;
  if (acceptingMask < 0 || (acceptingMask & ~validAcceptingMask) !== 0) {
    throw new Error(
      `Wasm parser plan island accepting mask ${acceptingMask} is invalid for ${stateCount} states.`,
    );
  }
  const boundaryTerminal = view.getInt32(
    offset + I32_BYTES * 3,
    true,
  );
  if (boundaryTerminal < 0 || boundaryTerminal >= terminalCount) {
    throw new Error(
      `Wasm parser plan island boundary terminal ${boundaryTerminal} is outside [0, ${terminalCount}).`,
    );
  }
  const rootRuleValue = view.getInt32(offset + I32_BYTES * 4, true);
  if (rootRuleValue < 0) {
    throw new Error(
      `Wasm parser plan island root rule id ${rootRuleValue} is invalid.`,
    );
  }
  const regionRuleValue = view.getInt32(offset + I32_BYTES * 5, true);
  if (regionRuleValue < 0) {
    throw new Error(
      `Wasm parser plan island region rule id ${regionRuleValue} is invalid.`,
    );
  }
  const rootField = view.getInt32(offset + I32_BYTES * 6, true);
  if (rootField < -1) {
    throw new Error(
      `Wasm parser plan island root field ${rootField} is invalid.`,
    );
  }
  const rootAcceptsEmpty = view.getInt32(
    offset + I32_BYTES * 7,
    true,
  );
  if (rootAcceptsEmpty !== 0 && rootAcceptsEmpty !== 1) {
    throw new Error(
      `Wasm parser plan island empty-root flag ${rootAcceptsEmpty} is invalid.`,
    );
  }
  let cursor = offset + fixedI32Count * I32_BYTES;
  for (let spec = 0; spec < specCount; spec += 1) {
    const terminal = view.getInt32(cursor, true);
    if (terminal < -1 || terminal >= terminalCount) {
      throw new Error(
        `Wasm parser plan lexer spec ${spec} has island terminal ${terminal}.`,
      );
    }
    cursor += I32_BYTES;
  }
  for (let transition = 0; transition < transitionCount; transition += 1) {
    const target = view.getInt32(cursor, true);
    if (target < 0 || target > stateCount) {
      throw new Error(
        `Wasm parser plan island transition ${transition} targets state ${target}.`,
      );
    }
    cursor += I32_BYTES;
  }
  for (let transition = 0; transition < transitionCount; transition += 1) {
    const field = view.getInt32(cursor, true);
    if (field < -1) {
      throw new Error(
        `Wasm parser plan island transition ${transition} has field ${field}.`,
      );
    }
    cursor += I32_BYTES;
  }
}

function decodeOptionalCompactI16Offset(
  encoded: number,
  name: string,
): { readonly offset: number; readonly cellBytes: 2 | 4 } | null {
  if (encoded === -1) {
    return null;
  }
  if (encoded < -1) {
    const offset = -encoded - COMPACT_I16_OFFSET_TAG;
    if (offset < CORE_PLAN_HEADER_BYTES) {
      throw new Error(`Wasm parser plan ${name} compact offset is invalid.`);
    }
    return { offset, cellBytes: 2 };
  }
  return { offset: encoded, cellBytes: 4 };
}

function decodeCompactOffset(
  encoded: number,
  name: string,
): CompactSectionOffset {
  if (encoded <= -COMPACT_U16_OFFSET_BASE) {
    const offset = -encoded - COMPACT_U16_OFFSET_BASE;
    if (offset < CORE_PLAN_HEADER_BYTES) {
      throw new Error(`Wasm parser plan ${name} compact offset is invalid.`);
    }
    return { offset, cellBytes: 2 };
  }
  if (encoded < -1) {
    const offset = -encoded - COMPACT_I16_OFFSET_TAG;
    if (offset < CORE_PLAN_HEADER_BYTES) {
      throw new Error(`Wasm parser plan ${name} compact offset is invalid.`);
    }
    return { offset, cellBytes: 2 };
  }
  if (encoded < CORE_PLAN_HEADER_BYTES) {
    throw new Error(`Wasm parser plan ${name} offset is invalid.`);
  }
  return { offset: encoded, cellBytes: 4 };
}

function validateMonotonicRows(
  view: DataView,
  section: CompactSectionOffset,
  count: number,
  name: string,
): void {
  let previous = 0;
  const offset = section.offset;
  if (section.cellBytes === 2) {
    for (let index = 0; index < count; index++) {
      const current = view.getUint16(offset + index * 2, true);
      if (current < previous) {
        throw new Error(`Wasm parser plan ${name} are not monotonic.`);
      }
      previous = current;
    }
    return;
  }
  for (let index = 0; index < count; index++) {
    const current = view.getInt32(offset + index * 4, true);
    if (current < previous) {
      throw new Error(`Wasm parser plan ${name} are not monotonic.`);
    }
    previous = current;
  }
}

function readRowValue(
  view: DataView,
  section: CompactSectionOffset,
  index: number,
): number {
  const byteOffset = section.offset + index * section.cellBytes;
  if (section.cellBytes === 2) {
    if (byteOffset + 2 > view.byteLength) {
      throw new Error("Wasm parser plan is truncated.");
    }
    return view.getUint16(byteOffset, true);
  }
  if (byteOffset + I32_BYTES > view.byteLength) {
    throw new Error("Wasm parser plan is truncated.");
  }
  return view.getInt32(byteOffset, true);
}

function readNonNegativeI32(
  view: DataView,
  headerIndex: number,
  name: string,
): number {
  const value = readI32(view, headerIndex);
  if (value < 0) {
    throw new Error(`Wasm parser plan ${name} must be non-negative.`);
  }
  return value;
}

function readI32(view: DataView, headerIndex: number): number {
  const byteOffset = headerIndex * I32_BYTES;
  if (byteOffset + I32_BYTES > view.byteLength) {
    throw new Error("Wasm parser plan is truncated.");
  }
  return view.getInt32(byteOffset, true);
}

function readU32(view: DataView, byteOffset: number): number {
  if (byteOffset + I32_BYTES > view.byteLength) {
    throw new Error("Wasm parser plan is truncated.");
  }
  return view.getUint32(byteOffset, true);
}

function writeU32(view: DataView, byteOffset: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError("Expected unsigned 32-bit integer.");
  }
  view.setUint32(byteOffset, value, true);
}

function checkedMul(left: number, right: number, label: string): number {
  if (!Number.isSafeInteger(left) || left < 0) {
    throw new RangeError(`${label} left operand is invalid.`);
  }
  if (!Number.isSafeInteger(right) || right < 0) {
    throw new RangeError(`${label} right operand is invalid.`);
  }
  const value = left * right;
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} is too large.`);
  }
  return value;
}
