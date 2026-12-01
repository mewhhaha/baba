import type {
  GpuFrontendBoundaryPlan,
  GpuFrontendPlan,
} from "../../compiler/gpu_frontend.ts";
import {
  assertFrontendAllocationLimits,
  type CompactFrontendProgram,
  executeCompactSemanticRecipes,
  type FrontendAllocationLimits,
  type GpuFrontendResult,
  type GpuFrontendTimings,
  materializeDiagnostic,
} from "./frontend.ts";
import { decodeGpuFrontendPlan } from "./frontend_plan.ts";
import {
  GPU_FRONTEND_DIAGNOSTIC_DELIMITER as DIAGNOSTIC_DELIMITER,
  GPU_FRONTEND_DIAGNOSTIC_EDGE_CAPACITY as DIAGNOSTIC_EDGE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_LEXICAL as DIAGNOSTIC_LEXICAL,
  GPU_FRONTEND_DIAGNOSTIC_NODE_CAPACITY as DIAGNOSTIC_NODE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_SYNTAX as DIAGNOSTIC_SYNTAX,
  GPU_FRONTEND_DIAGNOSTIC_TOKEN_CAPACITY as DIAGNOSTIC_TOKEN_CAPACITY,
  GPU_FRONTEND_EDGE_WORDS as EDGE_WORDS,
  GPU_FRONTEND_NODE_WORDS as NODE_WORDS,
  GPU_FRONTEND_TOKEN_WORDS as TOKEN_WORDS,
  type GpuFrontendDiagnosticRecord as RawDiagnostic,
} from "./frontend_contract.ts";
import {
  ASCII_CLASS_LIMIT,
  decodeLexerPlanTables,
  type LexerPlanTables,
  planTransition,
} from "./plan_tables.ts";

export interface CpuFrontendOptions extends FrontendAllocationLimits {
  readonly maxTokens?: number;
}

const BOUNDARY_ROOT = 0;
const BOUNDARY_PAIRED = 1;
const BOUNDARY_TERMINATED = 2;
const BOUNDARY_SEPARATED = 3;

const NODE_ARENA_WORDS = 6;
const EDGE_ARENA_WORDS = 4;

const EMPTY_I32 = new Int32Array(0);
const CPU_TEXT_ENCODER = new TextEncoder();

interface CpuFrontendScratch {
  u8: Uint8Array;
  outputIndex: Int32Array;
  terminal: Int32Array;
  delimiterClose: Int32Array;
  stackExpectedClose: Int32Array;
  stackSyntaxIndex: Int32Array;
  activeIsland: Int32Array;
  activeStart: Int32Array;
  activeLimit: Int32Array;
  nodeArena: Int32Array;
  edgeArena: Int32Array;
  preorder: Int32Array;
  stack: Int32Array;
}

function createCpuFrontendScratch(): CpuFrontendScratch {
  return {
    u8: new Uint8Array(0),
    outputIndex: EMPTY_I32,
    terminal: EMPTY_I32,
    delimiterClose: EMPTY_I32,
    stackExpectedClose: new Int32Array(64),
    stackSyntaxIndex: new Int32Array(64),
    activeIsland: new Int32Array(32),
    activeStart: new Int32Array(32),
    activeLimit: new Int32Array(32),
    nodeArena: EMPTY_I32,
    edgeArena: EMPTY_I32,
    preorder: EMPTY_I32,
    stack: new Int32Array(64),
  };
}

interface PreparedState {
  readonly accepting: boolean;
  readonly terminalTargets: Int32Array;
  readonly terminalFields: Int32Array;
  readonly islandInputs: Int32Array;
  readonly islandTargets: Int32Array;
  readonly islandFields: Int32Array;
  readonly islandRowStarts: Int32Array;
  readonly islandByTerminal: Int32Array;
}

interface PreparedIsland {
  readonly ruleId: number;
  readonly startState: number;
  readonly states: readonly PreparedState[];
}

interface PreparedCpuPlan {
  readonly terminalClassification: Int32Array;
  readonly closeByOpen: Int32Array;
  readonly openByClose: Int32Array;
  readonly hasDelimiters: boolean;
  readonly boundaryKinds: Uint8Array;
  readonly boundaryOpenTerminals: Int32Array;
  readonly islands: readonly PreparedIsland[];
}

interface LexedTokens {
  readonly records: Int32Array;
  readonly tokenCount: number;
  readonly syntaxCount: number;
}

interface SyntaxView {
  readonly outputIndex: Int32Array;
  readonly terminal: Int32Array;
  readonly delimiterClose: Int32Array;
  readonly count: number;
}

interface IslandExecutionContext {
  readonly tokenRecords: Int32Array;
  readonly syntaxOutputIndex: Int32Array;
  readonly syntaxTerminal: Int32Array;
  readonly syntaxDelimiterClose: Int32Array;
  readonly syntaxCount: number;
  readonly prepared: PreparedCpuPlan;
  activeIsland: Int32Array;
  activeStart: Int32Array;
  activeLimit: Int32Array;
  activeDepth: number;
  // Flat node arena: [island, start, end, firstEdge, edgeCount, finalNodeId]
  nodeArena: Int32Array;
  nodeCapacity: number;
  nodeCount: number;
  // Flat edge arena: [field, targetCategory, targetId, nextEdge]
  edgeArena: Int32Array;
  edgeCapacity: number;
  edgeCount: number;
  farthestToken: number;
  farthestIsland: number;
  farthestState: number;
  lastNextToken: number;
}

const PREPARED_CPU_PLANS = new WeakMap<GpuFrontendPlan, PreparedCpuPlan>();
const LEXER_ASCII_TABLES = new WeakMap<LexerPlanTables, Int32Array>();
const LEXER_ASCII_U8_TABLES = new WeakMap<LexerPlanTables, Uint8Array | null>();

function getPreparedAsciiTransitionsU8(
  lexer: LexerPlanTables,
  asciiTransitions: Int32Array,
): Uint8Array | null {
  const cached = LEXER_ASCII_U8_TABLES.get(lexer);
  if (cached !== undefined) {
    return cached;
  }
  if (lexer.stateCount > 255) {
    LEXER_ASCII_U8_TABLES.set(lexer, null);
    return null;
  }
  const length = lexer.stateCount * ASCII_CLASS_LIMIT;
  const table = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    const target = asciiTransitions[index];
    if (target < 0) {
      table[index] = 255;
    } else {
      table[index] = target;
    }
  }
  LEXER_ASCII_U8_TABLES.set(lexer, table);
  return table;
}

function getPreparedAsciiTransitions(lexer: LexerPlanTables): Int32Array {
  if (lexer.asciiTransitions !== null) {
    return lexer.asciiTransitions;
  }
  const cached = LEXER_ASCII_TABLES.get(lexer);
  if (cached !== undefined) {
    return cached;
  }
  const table = new Int32Array(lexer.stateCount * ASCII_CLASS_LIMIT);
  table.fill(-1);
  for (let state = 0; state < lexer.stateCount; state += 1) {
    const rowBase = state * ASCII_CLASS_LIMIT;
    const lo = lexer.transitionRows[state];
    const hi = lexer.transitionRows[state + 1];
    for (let index = lo; index < hi; index += 1) {
      const base = index * 3;
      const start = lexer.transitions[base];
      if (start >= ASCII_CLASS_LIMIT) {
        continue;
      }
      let end = lexer.transitions[base + 1];
      if (end >= ASCII_CLASS_LIMIT) {
        end = ASCII_CLASS_LIMIT - 1;
      }
      const target = lexer.transitions[base + 2];
      for (let unit = Math.max(0, start); unit <= end; unit += 1) {
        table[rowBase + unit] = target;
      }
    }
  }
  LEXER_ASCII_TABLES.set(lexer, table);
  return table;
}

function getPreparedCpuPlan(plan: GpuFrontendPlan): PreparedCpuPlan {
  const cached = PREPARED_CPU_PLANS.get(plan);
  if (cached !== undefined) {
    return cached;
  }
  const terminalClassification = new Int32Array(
    plan.terminalClassification.length,
  );
  let maxTerminal = -1;
  for (let index = 0; index < plan.terminalClassification.length; index += 1) {
    const value = plan.terminalClassification[index];
    terminalClassification[index] = value;
    if (value > maxTerminal) {
      maxTerminal = value;
    }
  }

  const closeByOpenMap = new Map<number, number>();
  for (const boundary of plan.boundaries) {
    if (boundary.kind === "paired" || boundary.kind === "separated") {
      const existing = closeByOpenMap.get(boundary.openTerminal);
      if (
        existing !== undefined &&
        existing !== boundary.closeTerminal
      ) {
        throw new Error(
          `GPU frontend opener terminal ${boundary.openTerminal} maps to both ${existing} and ${boundary.closeTerminal}.`,
        );
      }
      closeByOpenMap.set(boundary.openTerminal, boundary.closeTerminal);
      if (boundary.openTerminal > maxTerminal) {
        maxTerminal = boundary.openTerminal;
      }
      if (boundary.closeTerminal > maxTerminal) {
        maxTerminal = boundary.closeTerminal;
      }
    }
  }
  const openByCloseMap = new Map<number, number>();
  for (const [open, close] of closeByOpenMap) {
    const existing = openByCloseMap.get(close);
    if (existing !== undefined && existing !== open) {
      throw new Error(
        `GPU frontend closer terminal ${close} maps from both ${existing} and ${open}.`,
      );
    }
    openByCloseMap.set(close, open);
  }

  let maxDelimiterTerminal = -1;
  for (const [open, close] of closeByOpenMap) {
    if (open > maxDelimiterTerminal) {
      maxDelimiterTerminal = open;
    }
    if (close > maxDelimiterTerminal) {
      maxDelimiterTerminal = close;
    }
  }
  const closeByOpen = new Int32Array(maxDelimiterTerminal + 1);
  closeByOpen.fill(-1);
  const openByClose = new Int32Array(maxDelimiterTerminal + 1);
  openByClose.fill(-1);
  for (const [open, close] of closeByOpenMap) {
    closeByOpen[open] = close;
    openByClose[close] = open;
  }

  const boundaryKinds = new Uint8Array(plan.boundaries.length);
  const boundaryOpenTerminals = new Int32Array(plan.boundaries.length);
  boundaryOpenTerminals.fill(-1);
  for (let index = 0; index < plan.boundaries.length; index += 1) {
    const boundary: GpuFrontendBoundaryPlan = plan.boundaries[index];
    if (boundary.kind === "root") {
      boundaryKinds[index] = BOUNDARY_ROOT;
    } else if (boundary.kind === "paired") {
      boundaryKinds[index] = BOUNDARY_PAIRED;
      boundaryOpenTerminals[index] = boundary.openTerminal;
    } else if (boundary.kind === "terminated") {
      boundaryKinds[index] = BOUNDARY_TERMINATED;
    } else {
      boundaryKinds[index] = BOUNDARY_SEPARATED;
      boundaryOpenTerminals[index] = boundary.openTerminal;
    }
  }

  for (let islandIdx = 0; islandIdx < plan.islands.length; islandIdx += 1) {
    const island = plan.islands[islandIdx];
    for (let stateIdx = 0; stateIdx < island.states.length; stateIdx += 1) {
      const transitions = island.states[stateIdx].transitions;
      for (let t = 0; t < transitions.length; t += 1) {
        const trans = transitions[t];
        if (trans.inputKind === "terminal" && trans.input > maxTerminal) {
          maxTerminal = trans.input;
        }
      }
    }
  }

  // Exact NULLABLE and FIRST sets for sound lookahead pruning of speculative
  // nested island calls on the happy path.
  const islandCount = plan.islands.length;
  const terminalCount = maxTerminal + 1;
  const islandNullable = new Uint8Array(islandCount);
  const islandFirst = new Uint8Array(islandCount * terminalCount);
  const reachableFromStart: Uint8Array[] = new Array(islandCount);
  for (let islandIdx = 0; islandIdx < islandCount; islandIdx += 1) {
    const island = plan.islands[islandIdx];
    const reach = new Uint8Array(island.states.length);
    if (island.startState >= 0 && island.startState < island.states.length) {
      reach[island.startState] = 1;
    }
    reachableFromStart[islandIdx] = reach;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (let islandIdx = 0; islandIdx < islandCount; islandIdx += 1) {
      const island = plan.islands[islandIdx];
      const reach = reachableFromStart[islandIdx];
      const firstBase = islandIdx * terminalCount;
      for (let stateIdx = 0; stateIdx < island.states.length; stateIdx += 1) {
        if (reach[stateIdx] === 0) {
          continue;
        }
        const statePlan = island.states[stateIdx];
        if (statePlan.accepting && islandNullable[islandIdx] === 0) {
          islandNullable[islandIdx] = 1;
          changed = true;
        }
        const transitions = statePlan.transitions;
        for (let t = 0; t < transitions.length; t += 1) {
          const trans = transitions[t];
          if (trans.inputKind === "terminal") {
            if (
              trans.input >= 0 &&
              trans.input < terminalCount &&
              islandFirst[firstBase + trans.input] === 0
            ) {
              islandFirst[firstBase + trans.input] = 1;
              changed = true;
            }
          } else {
            const child = trans.input;
            if (child >= 0 && child < islandCount) {
              const childBase = child * terminalCount;
              for (let term = 0; term < terminalCount; term += 1) {
                if (
                  islandFirst[childBase + term] === 1 &&
                  islandFirst[firstBase + term] === 0
                ) {
                  islandFirst[firstBase + term] = 1;
                  changed = true;
                }
              }
              if (
                islandNullable[child] === 1 &&
                trans.target >= 0 &&
                trans.target < reach.length &&
                reach[trans.target] === 0
              ) {
                reach[trans.target] = 1;
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  const islands: PreparedIsland[] = new Array(islandCount);
  for (let islandIndex = 0; islandIndex < islandCount; islandIndex += 1) {
    const island = plan.islands[islandIndex];
    const preparedStates: PreparedState[] = new Array(island.states.length);
    for (
      let stateIndex = 0;
      stateIndex < island.states.length;
      stateIndex += 1
    ) {
      const statePlan = island.states[stateIndex];
      let maxStateTerminal = -1;
      let islandTransitionCount = 0;
      for (
        let transIndex = 0;
        transIndex < statePlan.transitions.length;
        transIndex += 1
      ) {
        const transition = statePlan.transitions[transIndex];
        if (transition.inputKind === "terminal") {
          if (transition.input > maxStateTerminal) {
            maxStateTerminal = transition.input;
          }
        } else {
          islandTransitionCount += 1;
        }
      }
      let terminalTargets = EMPTY_I32;
      let terminalFields = EMPTY_I32;
      if (maxStateTerminal >= 0) {
        terminalTargets = new Int32Array(maxStateTerminal + 1);
        terminalTargets.fill(-1);
        terminalFields = new Int32Array(maxStateTerminal + 1);
      }
      let islandInputs = EMPTY_I32;
      let islandTargets = EMPTY_I32;
      let islandFields = EMPTY_I32;
      let islandRowStarts = EMPTY_I32;
      let islandByTerminal = EMPTY_I32;
      if (islandTransitionCount > 0) {
        islandInputs = new Int32Array(islandTransitionCount);
        islandTargets = new Int32Array(islandTransitionCount);
        islandFields = new Int32Array(islandTransitionCount);
      }
      let islandWrite = 0;
      for (
        let transIndex = 0;
        transIndex < statePlan.transitions.length;
        transIndex += 1
      ) {
        const transition = statePlan.transitions[transIndex];
        if (transition.inputKind === "terminal") {
          if (
            transition.input >= 0 &&
            terminalTargets[transition.input] < 0
          ) {
            terminalTargets[transition.input] = transition.target;
            terminalFields[transition.input] = transition.emit.field;
          }
        } else {
          islandInputs[islandWrite] = transition.input;
          islandTargets[islandWrite] = transition.target;
          islandFields[islandWrite] = transition.emit.field;
          islandWrite += 1;
        }
      }
      if (islandTransitionCount > 0 && terminalCount > 0) {
        islandRowStarts = new Int32Array(terminalCount + 1);
        const flatIndices: number[] = [];
        for (let term = 0; term < terminalCount; term += 1) {
          islandRowStarts[term] = flatIndices.length;
          for (let idx = 0; idx < islandTransitionCount; idx += 1) {
            const child = islandInputs[idx];
            if (child < 0 || child >= boundaryKinds.length) {
              // Keep out-of-range island id so runIsland throws the exact error.
              flatIndices.push(idx);
              continue;
            }
            const bKind = boundaryKinds[child];
            if (bKind === BOUNDARY_PAIRED || bKind === BOUNDARY_SEPARATED) {
              if (term !== boundaryOpenTerminals[child]) {
                continue;
              }
            }
            if (
              child >= islandCount ||
              islandNullable[child] === 1 ||
              islandFirst[child * terminalCount + term] === 1
            ) {
              flatIndices.push(idx);
            }
          }
        }
        islandRowStarts[terminalCount] = flatIndices.length;
        if (flatIndices.length > 0) {
          islandByTerminal = Int32Array.from(flatIndices);
        }
      }
      preparedStates[stateIndex] = {
        accepting: statePlan.accepting,
        terminalTargets,
        terminalFields,
        islandInputs,
        islandTargets,
        islandFields,
        islandRowStarts,
        islandByTerminal,
      };
    }
    islands[islandIndex] = {
      ruleId: island.ruleId,
      startState: island.startState,
      states: preparedStates,
    };
  }

  const prepared: PreparedCpuPlan = {
    terminalClassification,
    closeByOpen,
    openByClose,
    hasDelimiters: closeByOpenMap.size > 0,
    boundaryKinds,
    boundaryOpenTerminals,
    islands,
  };
  PREPARED_CPU_PLANS.set(plan, prepared);
  return prepared;
}

export function ingestCpuFrontend(
  plan: GpuFrontendPlan,
  lexer: LexerPlanTables,
  source: string,
  options: CpuFrontendOptions,
  providedScratch?: CpuFrontendScratch,
): GpuFrontendResult {
  if (
    options.maxTokens !== undefined &&
    (!Number.isSafeInteger(options.maxTokens) || options.maxTokens < 0)
  ) {
    throw new TypeError(
      `maxTokens must be a non-negative safe integer; received ${options.maxTokens}.`,
    );
  }
  assertFrontendAllocationLimits(options);
  const started = performance.now();
  const prepared = getPreparedCpuPlan(plan);
  const asciiTransitions = getPreparedAsciiTransitions(lexer);
  const asciiTransitionsU8 = getPreparedAsciiTransitionsU8(
    lexer,
    asciiTransitions,
  );
  let scratch = providedScratch;
  if (scratch === undefined) {
    scratch = createCpuFrontendScratch();
  }
  const afterUpload = performance.now();
  const rawDiagnostics: RawDiagnostic[] = [];
  const lexed = lex(
    source,
    lexer,
    asciiTransitions,
    asciiTransitionsU8,
    prepared.terminalClassification,
    rawDiagnostics,
    options.maxTokens,
    scratch,
  );
  const afterLex = performance.now();
  const syntax = extractSyntaxAndMatchDelimiters(
    lexed,
    prepared,
    rawDiagnostics,
    scratch,
  );
  const afterDelimiters = performance.now();
  let exec: IslandExecutionContext | undefined;
  let rootSlot = -1;
  if (rawDiagnostics.length === 0) {
    const islandResult = executeRootIsland(
      lexed.records,
      syntax,
      plan.rootIsland,
      prepared,
      rawDiagnostics,
      scratch,
    );
    exec = islandResult.exec;
    rootSlot = islandResult.rootSlot;
  }
  const afterIslands = performance.now();
  let program: CompactFrontendProgram | null = null;
  if (exec !== undefined && rootSlot >= 0 && rawDiagnostics.length === 0) {
    try {
      program = materializeProgram(
        lexed,
        exec,
        rootSlot,
        options,
        scratch,
      );
      const symbols = executeCompactSemanticRecipes(
        program,
        plan,
        source,
        rawDiagnostics,
      );
      program = { ...program, symbols };
    } catch (error) {
      if (!(error instanceof FrontendSourceCapacity)) {
        throw error;
      }
      rawDiagnostics.push(error.diagnostic);
    }
  }
  const afterSemantics = performance.now();
  if (rawDiagnostics.length > 1) {
    rawDiagnostics.sort((left, right) =>
      left.start - right.start ||
      left.code - right.code ||
      left.subjectId - right.subjectId
    );
  }
  let diagnostics: ReturnType<typeof materializeDiagnostic>[] = [];
  if (rawDiagnostics.length > 0) {
    diagnostics = rawDiagnostics.map(materializeDiagnostic);
  }
  const finished = performance.now();
  const timings: GpuFrontendTimings = {
    uploadMs: afterUpload - started,
    lexMs: afterLex - afterUpload,
    delimitersMs: afterDelimiters - afterLex,
    islandsMs: afterIslands - afterDelimiters,
    semanticsMs: afterSemantics - afterIslands,
    readbackMs: finished - afterSemantics,
    totalMs: finished - started,
    stagesMs: null,
  };
  if (diagnostics.length > 0 || program === null) {
    return { ok: false, program: null, diagnostics, timings };
  }
  return { ok: true, program, diagnostics: [], timings };
}

/**
 * Explicit CPU backend for parity-checking the GPU island frontend.
 */
export class CpuFrontend {
  readonly plan: GpuFrontendPlan;
  readonly lexer: LexerPlanTables;
  readonly #scratch: CpuFrontendScratch;

  private constructor(plan: GpuFrontendPlan, lexer: LexerPlanTables) {
    this.plan = plan;
    this.lexer = lexer;
    this.#scratch = createCpuFrontendScratch();
  }

  static create(planBytes: Uint8Array): CpuFrontend {
    const plan = decodeGpuFrontendPlan(planBytes);
    const lexer = decodeLexerPlanTables(planBytes);
    getPreparedCpuPlan(plan);
    const ascii = getPreparedAsciiTransitions(lexer);
    getPreparedAsciiTransitionsU8(lexer, ascii);
    return new CpuFrontend(plan, lexer);
  }

  ingest(source: string, options: CpuFrontendOptions = {}): GpuFrontendResult {
    return ingestCpuFrontend(
      this.plan,
      this.lexer,
      source,
      options,
      this.#scratch,
    );
  }
}

function lex(
  source: string,
  lexer: LexerPlanTables,
  asciiTransitions: Int32Array,
  asciiTransitionsU8: Uint8Array | null,
  terminalClassification: Int32Array,
  diagnostics: RawDiagnostic[],
  maxTokens: number | undefined,
  scratch: CpuFrontendScratch,
): LexedTokens {
  const sourceLength = source.length;
  const startState = lexer.startState;
  const acceptSpecByState = lexer.acceptSpecByState;
  const classLength = terminalClassification.length;

  let capacity = (sourceLength >>> 1) + 16;
  if (capacity < 16) {
    capacity = 16;
  }
  let records = new Int32Array(capacity * TOKEN_WORDS);
  let tokenCount = 0;
  let syntaxCount = 0;
  let position = 0;

  let asciiFast = false;
  let bytes: Uint8Array | null = null;
  if (asciiTransitionsU8 !== null && sourceLength > 0) {
    if (scratch.u8.length < sourceLength) {
      scratch.u8 = new Uint8Array(sourceLength);
    }
    const encoded = CPU_TEXT_ENCODER.encodeInto(
      source,
      scratch.u8.subarray(0, sourceLength),
    );
    if (encoded.read === sourceLength && encoded.written === sourceLength) {
      asciiFast = true;
      bytes = scratch.u8;
    }
  }

  if (asciiFast && asciiTransitionsU8 !== null && bytes !== null) {
    while (position < sourceLength) {
      let state = startState;
      let cursor = position;
      let acceptedEnd = -1;
      let acceptedSpec = -1;
      while (cursor < sourceLength) {
        const target = asciiTransitionsU8[(state << 7) + bytes[cursor]];
        if (target === 255) {
          break;
        }
        cursor += 1;
        state = target;
        const spec = acceptSpecByState[state];
        if (spec >= 0) {
          acceptedEnd = cursor;
          acceptedSpec = spec;
        }
      }
      if (acceptedEnd < 0) {
        diagnostics.push({
          code: DIAGNOSTIC_LEXICAL,
          start: position,
          end: position + 1,
          subjectId: position,
          parameter0: bytes[position],
          parameter1: 0,
        });
        position += 1;
        continue;
      }
      if (acceptedSpec < 0 || acceptedSpec >= classLength) {
        throw new Error(
          `GPU frontend terminal classification has no lexer spec ${acceptedSpec}.`,
        );
      }
      const terminal = terminalClassification[acceptedSpec];
      if (tokenCount === capacity) {
        capacity *= 2;
        const grown = new Int32Array(capacity * TOKEN_WORDS);
        grown.set(records);
        records = grown;
      }
      const base = tokenCount * TOKEN_WORDS;
      records[base] = terminal;
      records[base + 1] = position;
      records[base + 2] = acceptedEnd;
      records[base + 3] = acceptedSpec;
      tokenCount += 1;
      if (terminal >= 0) {
        syntaxCount += 1;
      }
      position = acceptedEnd;
    }
  } else {
    while (position < sourceLength) {
      let state = startState;
      let cursor = position;
      let acceptedEnd = -1;
      let acceptedSpec = -1;
      while (cursor < sourceLength) {
        const first = source.charCodeAt(cursor);
        let target: number;
        let width = 1;
        if (first < ASCII_CLASS_LIMIT) {
          target = asciiTransitions[(state << 7) + first];
        } else {
          let codePoint = first;
          if (
            first >= 0xd800 && first <= 0xdbff && cursor + 1 < sourceLength
          ) {
            const second = source.charCodeAt(cursor + 1);
            if (second >= 0xdc00 && second <= 0xdfff) {
              codePoint = 0x10000 + ((first - 0xd800) << 10) + second - 0xdc00;
              width = 2;
            }
          }
          target = planTransition(lexer, state, codePoint);
        }
        if (target < 0) {
          break;
        }
        cursor += width;
        state = target;
        const spec = acceptSpecByState[state];
        if (spec >= 0) {
          acceptedEnd = cursor;
          acceptedSpec = spec;
        }
      }
      if (acceptedEnd < 0) {
        const first = source.charCodeAt(position);
        let width = 1;
        if (
          first >= 0xd800 && first <= 0xdbff && position + 1 < sourceLength
        ) {
          const second = source.charCodeAt(position + 1);
          if (second >= 0xdc00 && second <= 0xdfff) {
            width = 2;
          }
        }
        diagnostics.push({
          code: DIAGNOSTIC_LEXICAL,
          start: position,
          end: position + width,
          subjectId: position,
          parameter0: first,
          parameter1: 0,
        });
        position += width;
        continue;
      }
      if (acceptedSpec < 0 || acceptedSpec >= classLength) {
        throw new Error(
          `GPU frontend terminal classification has no lexer spec ${acceptedSpec}.`,
        );
      }
      const terminal = terminalClassification[acceptedSpec];
      if (tokenCount === capacity) {
        capacity *= 2;
        const grown = new Int32Array(capacity * TOKEN_WORDS);
        grown.set(records);
        records = grown;
      }
      const base = tokenCount * TOKEN_WORDS;
      records[base] = terminal;
      records[base + 1] = position;
      records[base + 2] = acceptedEnd;
      records[base + 3] = acceptedSpec;
      tokenCount += 1;
      if (terminal >= 0) {
        syntaxCount += 1;
      }
      position = acceptedEnd;
    }
  }
  if (maxTokens !== undefined && tokenCount > maxTokens) {
    diagnostics.push({
      code: DIAGNOSTIC_TOKEN_CAPACITY,
      start: 0,
      end: sourceLength,
      subjectId: tokenCount,
      parameter0: tokenCount,
      parameter1: maxTokens,
    });
  }
  return { records, tokenCount, syntaxCount };
}

function extractSyntaxAndMatchDelimiters(
  lexed: LexedTokens,
  prepared: PreparedCpuPlan,
  diagnostics: RawDiagnostic[],
  scratch: CpuFrontendScratch,
): SyntaxView {
  const records = lexed.records;
  const tokenCount = lexed.tokenCount;
  const syntaxCount = lexed.syntaxCount;
  if (scratch.outputIndex.length < syntaxCount) {
    scratch.outputIndex = new Int32Array(syntaxCount);
    scratch.terminal = new Int32Array(syntaxCount);
    scratch.delimiterClose = new Int32Array(syntaxCount);
  }
  const outputIndex = scratch.outputIndex;
  const terminal = scratch.terminal;
  const delimiterClose = scratch.delimiterClose;
  if (syntaxCount > 0) {
    delimiterClose.fill(-1, 0, syntaxCount);
  }

  if (!prepared.hasDelimiters) {
    let syntaxWrite = 0;
    for (let index = 0; index < tokenCount; index += 1) {
      const term = records[index * TOKEN_WORDS];
      if (term >= 0) {
        outputIndex[syntaxWrite] = index;
        terminal[syntaxWrite] = term;
        syntaxWrite += 1;
      }
    }
    return { outputIndex, terminal, delimiterClose, count: syntaxCount };
  }

  const closeByOpen = prepared.closeByOpen;
  const openByClose = prepared.openByClose;
  const delimiterLimit = closeByOpen.length;

  let stackExpectedClose = scratch.stackExpectedClose;
  let stackSyntaxIndex = scratch.stackSyntaxIndex;
  let stackCapacity = stackExpectedClose.length;
  let stackTop = 0;
  let syntaxWrite = 0;

  for (let index = 0; index < tokenCount; index += 1) {
    const base = index * TOKEN_WORDS;
    const term = records[base];
    if (term < 0) {
      continue;
    }
    const syntaxIdx = syntaxWrite;
    outputIndex[syntaxIdx] = index;
    terminal[syntaxIdx] = term;
    syntaxWrite += 1;

    if (term >= delimiterLimit) {
      continue;
    }
    const expectedClose = closeByOpen[term];
    if (expectedClose >= 0) {
      if (stackTop === stackCapacity) {
        stackCapacity *= 2;
        const grownClose = new Int32Array(stackCapacity);
        grownClose.set(stackExpectedClose);
        stackExpectedClose = grownClose;
        scratch.stackExpectedClose = grownClose;
        const grownIndex = new Int32Array(stackCapacity);
        grownIndex.set(stackSyntaxIndex);
        stackSyntaxIndex = grownIndex;
        scratch.stackSyntaxIndex = grownIndex;
      }
      stackExpectedClose[stackTop] = expectedClose;
      stackSyntaxIndex[stackTop] = syntaxIdx;
      stackTop += 1;
      continue;
    }
    if (openByClose[term] < 0) {
      continue;
    }
    if (stackTop === 0) {
      diagnostics.push({
        code: DIAGNOSTIC_DELIMITER,
        start: records[base + 1],
        end: records[base + 2],
        subjectId: index,
        parameter0: -1,
        parameter1: term,
      });
      continue;
    }
    stackTop -= 1;
    const openExpected = stackExpectedClose[stackTop];
    const openSyntaxIdx = stackSyntaxIndex[stackTop];
    if (openExpected !== term) {
      diagnostics.push({
        code: DIAGNOSTIC_DELIMITER,
        start: records[base + 1],
        end: records[base + 2],
        subjectId: index,
        parameter0: openExpected,
        parameter1: term,
      });
      continue;
    }
    delimiterClose[openSyntaxIdx] = syntaxIdx;
  }

  for (let slot = 0; slot < stackTop; slot += 1) {
    const openOutputIdx = outputIndex[stackSyntaxIndex[slot]];
    const openBase = openOutputIdx * TOKEN_WORDS;
    diagnostics.push({
      code: DIAGNOSTIC_DELIMITER,
      start: records[openBase + 1],
      end: records[openBase + 2],
      subjectId: openOutputIdx,
      parameter0: stackExpectedClose[slot],
      parameter1: -1,
    });
  }

  return { outputIndex, terminal, delimiterClose, count: syntaxCount };
}

function createIslandExecutionContext(
  tokenRecords: Int32Array,
  syntax: SyntaxView,
  rootIsland: number,
  prepared: PreparedCpuPlan,
  scratch: CpuFrontendScratch,
): IslandExecutionContext {
  let nodeCapacity = (syntax.count >>> 1) + 16;
  if (nodeCapacity < 16) {
    nodeCapacity = 16;
  }
  let edgeCapacity = syntax.count + (syntax.count >>> 1) + 16;
  if (edgeCapacity < 32) {
    edgeCapacity = 32;
  }
  if (scratch.nodeArena.length < nodeCapacity * NODE_ARENA_WORDS) {
    scratch.nodeArena = new Int32Array(nodeCapacity * NODE_ARENA_WORDS);
  }
  if (scratch.edgeArena.length < edgeCapacity * EDGE_ARENA_WORDS) {
    scratch.edgeArena = new Int32Array(edgeCapacity * EDGE_ARENA_WORDS);
  }
  return {
    tokenRecords,
    syntaxOutputIndex: syntax.outputIndex,
    syntaxTerminal: syntax.terminal,
    syntaxDelimiterClose: syntax.delimiterClose,
    syntaxCount: syntax.count,
    prepared,
    activeIsland: scratch.activeIsland,
    activeStart: scratch.activeStart,
    activeLimit: scratch.activeLimit,
    activeDepth: 0,
    nodeArena: scratch.nodeArena,
    nodeCapacity: (scratch.nodeArena.length / NODE_ARENA_WORDS) | 0,
    nodeCount: 0,
    edgeArena: scratch.edgeArena,
    edgeCapacity: (scratch.edgeArena.length / EDGE_ARENA_WORDS) | 0,
    edgeCount: 0,
    farthestToken: 0,
    farthestIsland: rootIsland,
    farthestState: 0,
    lastNextToken: 0,
  };
}

function executeRootIsland(
  tokenRecords: Int32Array,
  syntax: SyntaxView,
  rootIsland: number,
  prepared: PreparedCpuPlan,
  diagnostics: RawDiagnostic[],
  scratch: CpuFrontendScratch,
): { readonly exec: IslandExecutionContext; readonly rootSlot: number } {
  const exec = createIslandExecutionContext(
    tokenRecords,
    syntax,
    rootIsland,
    prepared,
    scratch,
  );
  let rootSlot = runIsland(rootIsland, 0, syntax.count, exec, true);
  scratch.activeIsland = exec.activeIsland;
  scratch.activeStart = exec.activeStart;
  scratch.activeLimit = exec.activeLimit;
  scratch.nodeArena = exec.nodeArena;
  scratch.edgeArena = exec.edgeArena;
  if (rootSlot >= 0 && exec.lastNextToken === syntax.count) {
    return { exec, rootSlot };
  }
  // Re-run without FIRST-set pruning on syntax failures so farthest-island
  // diagnostic context matches unpruned speculative execution identically.
  exec.activeDepth = 0;
  exec.nodeCount = 0;
  exec.edgeCount = 0;
  exec.farthestToken = 0;
  exec.farthestIsland = rootIsland;
  exec.farthestState = 0;
  exec.lastNextToken = 0;
  rootSlot = runIsland(rootIsland, 0, syntax.count, exec, false);
  scratch.activeIsland = exec.activeIsland;
  scratch.activeStart = exec.activeStart;
  scratch.activeLimit = exec.activeLimit;
  scratch.nodeArena = exec.nodeArena;
  scratch.edgeArena = exec.edgeArena;
  if (rootSlot >= 0 && exec.lastNextToken === syntax.count) {
    return { exec, rootSlot };
  }
  let start = 0;
  let end = 0;
  if (rootSlot >= 0 && exec.lastNextToken < syntax.count) {
    const base = syntax.outputIndex[exec.lastNextToken] * TOKEN_WORDS;
    start = tokenRecords[base + 1];
    end = tokenRecords[base + 2];
  } else if (syntax.count > 0 && exec.farthestToken < syntax.count) {
    const base = syntax.outputIndex[exec.farthestToken] * TOKEN_WORDS;
    start = tokenRecords[base + 1];
    end = tokenRecords[base + 2];
  }
  let subjectId = exec.farthestToken;
  if (rootSlot >= 0) {
    subjectId = exec.lastNextToken;
  }
  diagnostics.push({
    code: DIAGNOSTIC_SYNTAX,
    start,
    end,
    subjectId,
    parameter0: exec.farthestIsland,
    parameter1: exec.farthestState,
  });
  return { exec, rootSlot: -1 };
}

function growEdgeArena(exec: IslandExecutionContext): Int32Array {
  const grownCapacity = exec.edgeCapacity * 2;
  const grown = new Int32Array(grownCapacity * EDGE_ARENA_WORDS);
  grown.set(exec.edgeArena);
  exec.edgeArena = grown;
  exec.edgeCapacity = grownCapacity;
  return grown;
}

function runIsland(
  islandId: number,
  start: number,
  limit: number,
  exec: IslandExecutionContext,
  prune: boolean,
): number {
  // Active frames have monotonically non-decreasing start and non-increasing
  // limit, so any matching (start, limit) frame sits contiguously at the top.
  const activeDepth = exec.activeDepth;
  const activeIsland = exec.activeIsland;
  const activeStart = exec.activeStart;
  const activeLimit = exec.activeLimit;
  if (
    activeDepth > 0 &&
    activeStart[activeDepth - 1] === start &&
    activeLimit[activeDepth - 1] === limit
  ) {
    for (let frame = activeDepth - 1; frame >= 0; frame -= 1) {
      if (activeStart[frame] !== start || activeLimit[frame] !== limit) {
        break;
      }
      if (activeIsland[frame] === islandId) {
        return -1;
      }
    }
  }

  const prepared = exec.prepared;
  const island = prepared.islands[islandId];
  if (island === undefined) {
    throw new Error(`GPU frontend plan has no island ${islandId}.`);
  }

  if (activeDepth === activeIsland.length) {
    const grownCapacity = activeDepth * 2;
    const grownIsland = new Int32Array(grownCapacity);
    grownIsland.set(activeIsland);
    exec.activeIsland = grownIsland;
    const grownStart = new Int32Array(grownCapacity);
    grownStart.set(activeStart);
    exec.activeStart = grownStart;
    const grownLimit = new Int32Array(grownCapacity);
    grownLimit.set(activeLimit);
    exec.activeLimit = grownLimit;
  }
  exec.activeIsland[activeDepth] = islandId;
  exec.activeStart[activeDepth] = start;
  exec.activeLimit[activeDepth] = limit;
  exec.activeDepth = activeDepth + 1;

  const states = island.states;
  const boundaryKinds = prepared.boundaryKinds;
  const boundaryOpenTerminals = prepared.boundaryOpenTerminals;
  const syntaxTerminal = exec.syntaxTerminal;
  const syntaxOutputIndex = exec.syntaxOutputIndex;
  const syntaxDelimiterClose = exec.syntaxDelimiterClose;

  let state = island.startState;
  let cursor = start;
  let firstEdge = -1;
  let lastEdge = -1;
  let edgeCount = 0;

  while (cursor < limit) {
    if (!prune && cursor >= exec.farthestToken) {
      exec.farthestToken = cursor;
      exec.farthestIsland = islandId;
      exec.farthestState = state;
    }
    const statePlan = states[state];
    if (statePlan === undefined) {
      throw new Error(
        `GPU frontend island ${islandId} has no state ${state}.`,
      );
    }
    const tokenTerminal = syntaxTerminal[cursor];
    let termTarget = -1;
    let termField = 0;
    const terminalTargets = statePlan.terminalTargets;
    if (tokenTerminal < terminalTargets.length) {
      termTarget = terminalTargets[tokenTerminal];
      if (termTarget >= 0) {
        termField = statePlan.terminalFields[tokenTerminal];
      }
    }

    const islandInputs = statePlan.islandInputs;
    const totalIslandTransitions = islandInputs.length;
    if (totalIslandTransitions === 0) {
      if (termTarget < 0) {
        break;
      }
      const edgeSlot = exec.edgeCount;
      let edgeArena = exec.edgeArena;
      if (edgeSlot === exec.edgeCapacity) {
        edgeArena = growEdgeArena(exec);
      }
      const base = edgeSlot * EDGE_ARENA_WORDS;
      edgeArena[base] = termField;
      edgeArena[base + 1] = 0;
      edgeArena[base + 2] = syntaxOutputIndex[cursor];
      edgeArena[base + 3] = -1;
      if (lastEdge >= 0) {
        edgeArena[lastEdge * EDGE_ARENA_WORDS + 3] = edgeSlot;
      } else {
        firstEdge = edgeSlot;
      }
      exec.edgeCount = edgeSlot + 1;
      lastEdge = edgeSlot;
      edgeCount += 1;
      state = termTarget;
      cursor += 1;
      continue;
    }

    let bestNestedSlot = -1;
    let bestNestedNext = -1;
    let bestNestedTarget = -1;
    let bestNestedField = 0;

    let iterStart = 0;
    let iterEnd = totalIslandTransitions;
    let usePrunedList = false;
    const rowStarts = statePlan.islandRowStarts;
    const byTerminal = statePlan.islandByTerminal;
    if (prune && tokenTerminal + 1 < rowStarts.length) {
      iterStart = rowStarts[tokenTerminal];
      iterEnd = rowStarts[tokenTerminal + 1];
      usePrunedList = true;
    }

    for (let iter = iterStart; iter < iterEnd; iter += 1) {
      let index = iter;
      if (usePrunedList) {
        index = byTerminal[iter];
      }
      const nestedIsland = islandInputs[index];
      if (nestedIsland >= boundaryKinds.length) {
        throw new Error(
          `GPU frontend plan has no boundary for island ${nestedIsland}.`,
        );
      }
      const boundaryKind = boundaryKinds[nestedIsland];
      let nestedLimit = limit;
      let requiresExactLimit = false;
      if (
        boundaryKind === BOUNDARY_PAIRED ||
        boundaryKind === BOUNDARY_SEPARATED
      ) {
        if (tokenTerminal !== boundaryOpenTerminals[nestedIsland]) {
          continue;
        }
        const close = syntaxDelimiterClose[cursor];
        if (close < 0 || close >= limit) {
          continue;
        }
        nestedLimit = close + 1;
        requiresExactLimit = true;
      }
      const savedNodeCount = exec.nodeCount;
      const savedEdgeCount = exec.edgeCount;
      const childSlot = runIsland(
        nestedIsland,
        cursor,
        nestedLimit,
        exec,
        prune,
      );
      if (childSlot < 0) {
        exec.nodeCount = savedNodeCount;
        exec.edgeCount = savedEdgeCount;
        continue;
      }
      const childNext = exec.lastNextToken;
      if (requiresExactLimit && childNext !== nestedLimit) {
        exec.nodeCount = savedNodeCount;
        exec.edgeCount = savedEdgeCount;
        continue;
      }
      if (bestNestedSlot >= 0) {
        if (bestNestedNext === childNext) {
          exec.activeDepth = activeDepth;
          return -1;
        }
        if (bestNestedNext > childNext) {
          exec.nodeCount = savedNodeCount;
          exec.edgeCount = savedEdgeCount;
          continue;
        }
      }
      bestNestedSlot = childSlot;
      bestNestedNext = childNext;
      bestNestedTarget = statePlan.islandTargets[index];
      bestNestedField = statePlan.islandFields[index];
    }

    if (
      termTarget >= 0 &&
      (bestNestedSlot < 0 || bestNestedNext <= cursor + 1)
    ) {
      if (bestNestedSlot >= 0 && bestNestedNext === cursor + 1) {
        exec.activeDepth = activeDepth;
        return -1;
      }
      const edgeSlot = exec.edgeCount;
      let edgeArena = exec.edgeArena;
      if (edgeSlot === exec.edgeCapacity) {
        edgeArena = growEdgeArena(exec);
      }
      const base = edgeSlot * EDGE_ARENA_WORDS;
      edgeArena[base] = termField;
      edgeArena[base + 1] = 0;
      edgeArena[base + 2] = syntaxOutputIndex[cursor];
      edgeArena[base + 3] = -1;
      if (lastEdge >= 0) {
        edgeArena[lastEdge * EDGE_ARENA_WORDS + 3] = edgeSlot;
      } else {
        firstEdge = edgeSlot;
      }
      exec.edgeCount = edgeSlot + 1;
      lastEdge = edgeSlot;
      edgeCount += 1;
      state = termTarget;
      cursor += 1;
      continue;
    }
    if (bestNestedSlot < 0) {
      break;
    }
    const edgeSlot = exec.edgeCount;
    let edgeArena = exec.edgeArena;
    if (edgeSlot === exec.edgeCapacity) {
      edgeArena = growEdgeArena(exec);
    }
    const base = edgeSlot * EDGE_ARENA_WORDS;
    edgeArena[base] = bestNestedField;
    edgeArena[base + 1] = 1;
    edgeArena[base + 2] = bestNestedSlot;
    edgeArena[base + 3] = -1;
    if (lastEdge >= 0) {
      edgeArena[lastEdge * EDGE_ARENA_WORDS + 3] = edgeSlot;
    } else {
      firstEdge = edgeSlot;
    }
    exec.edgeCount = edgeSlot + 1;
    lastEdge = edgeSlot;
    edgeCount += 1;
    state = bestNestedTarget;
    cursor = bestNestedNext;
  }

  exec.activeDepth = activeDepth;
  const finalState = states[state];
  if (finalState === undefined || !finalState.accepting) {
    return -1;
  }
  const tokenRecords = exec.tokenRecords;
  let nodeStart = 0;
  let end = 0;
  if (start < exec.syntaxCount) {
    nodeStart = tokenRecords[syntaxOutputIndex[start] * TOKEN_WORDS + 1];
    end = nodeStart;
  }
  if (cursor > start) {
    end = tokenRecords[syntaxOutputIndex[cursor - 1] * TOKEN_WORDS + 2];
  }

  const nodeSlot = exec.nodeCount;
  if (nodeSlot === exec.nodeCapacity) {
    const grownCapacity = exec.nodeCapacity * 2;
    const grown = new Int32Array(grownCapacity * NODE_ARENA_WORDS);
    grown.set(exec.nodeArena);
    exec.nodeArena = grown;
    exec.nodeCapacity = grownCapacity;
  }
  const nodeArena = exec.nodeArena;
  const nodeBase = nodeSlot * NODE_ARENA_WORDS;
  nodeArena[nodeBase] = island.ruleId;
  nodeArena[nodeBase + 1] = nodeStart;
  nodeArena[nodeBase + 2] = end;
  nodeArena[nodeBase + 3] = firstEdge;
  nodeArena[nodeBase + 4] = edgeCount;
  nodeArena[nodeBase + 5] = -1;
  exec.nodeCount = nodeSlot + 1;
  exec.lastNextToken = cursor;
  return nodeSlot;
}

function materializeProgram(
  lexed: LexedTokens,
  exec: IslandExecutionContext,
  rootSlot: number,
  options: CpuFrontendOptions,
  scratch: CpuFrontendScratch,
): CompactFrontendProgram {
  const nodeArena = exec.nodeArena;
  const edgeArena = exec.edgeArena;
  const rootBase = rootSlot * NODE_ARENA_WORDS;
  const rootStart = nodeArena[rootBase + 1];
  const rootEnd = nodeArena[rootBase + 2];

  // Iterative preorder traversal over reachable nodes in the flat arena.
  if (scratch.preorder.length < exec.nodeCount) {
    scratch.preorder = new Int32Array(exec.nodeCount);
  }
  const preorder = scratch.preorder;
  let stack = scratch.stack;
  let stackTop = 0;
  stack[stackTop] = rootSlot;
  stackTop += 1;
  let nodeCount = 0;
  let edgeCount = 0;

  while (stackTop > 0) {
    stackTop -= 1;
    const slot = stack[stackTop];
    const base = slot * NODE_ARENA_WORDS;
    preorder[nodeCount] = slot;
    nodeArena[base + 5] = nodeCount;
    nodeCount += 1;
    edgeCount += nodeArena[base + 4];

    const pushStart = stackTop;
    let edgeSlot = nodeArena[base + 3];
    while (edgeSlot >= 0) {
      const eBase = edgeSlot * EDGE_ARENA_WORDS;
      if (edgeArena[eBase + 1] === 1) {
        if (stackTop === stack.length) {
          const grown = new Int32Array(stack.length * 2);
          grown.set(stack);
          stack = grown;
          scratch.stack = grown;
        }
        stack[stackTop] = edgeArena[eBase + 2];
        stackTop += 1;
      }
      edgeSlot = edgeArena[eBase + 3];
    }
    let left = pushStart;
    let right = stackTop - 1;
    while (left < right) {
      const tmp = stack[left];
      stack[left] = stack[right];
      stack[right] = tmp;
      left += 1;
      right -= 1;
    }
  }

  if (options.maxNodes !== undefined && nodeCount > options.maxNodes) {
    throw new FrontendSourceCapacity({
      code: DIAGNOSTIC_NODE_CAPACITY,
      start: rootStart,
      end: rootEnd,
      subjectId: nodeCount,
      parameter0: nodeCount,
      parameter1: options.maxNodes,
    });
  }
  if (options.maxEdges !== undefined && edgeCount > options.maxEdges) {
    throw new FrontendSourceCapacity({
      code: DIAGNOSTIC_EDGE_CAPACITY,
      start: rootStart,
      end: rootEnd,
      subjectId: edgeCount,
      parameter0: edgeCount,
      parameter1: options.maxEdges,
    });
  }

  const requiredTokenWords = lexed.tokenCount * TOKEN_WORDS;
  let tokenRecords = lexed.records;
  if (tokenRecords.length !== requiredTokenWords) {
    tokenRecords = tokenRecords.slice(0, requiredTokenWords);
  }

  const nodeRecords = new Int32Array(nodeCount * NODE_WORDS);
  const edgeRecords = new Int32Array(edgeCount * EDGE_WORDS);
  let edgeOffset = 0;

  for (let nodeIndex = 0; nodeIndex < nodeCount; nodeIndex += 1) {
    const slot = preorder[nodeIndex];
    const arenaBase = slot * NODE_ARENA_WORDS;
    const nodeEdgeCount = nodeArena[arenaBase + 4];
    const nodeBase = nodeIndex * NODE_WORDS;
    nodeRecords[nodeBase] = nodeArena[arenaBase];
    nodeRecords[nodeBase + 1] = 0;
    nodeRecords[nodeBase + 2] = nodeArena[arenaBase + 1];
    nodeRecords[nodeBase + 3] = nodeArena[arenaBase + 2];
    nodeRecords[nodeBase + 4] = edgeOffset;
    nodeRecords[nodeBase + 5] = nodeEdgeCount;
    nodeRecords[nodeBase + 6] = -1;
    nodeRecords[nodeBase + 7] = -1;

    let edgeSlot = nodeArena[arenaBase + 3];
    let ordinal = 0;
    while (edgeSlot >= 0) {
      const eArenaBase = edgeSlot * EDGE_ARENA_WORDS;
      const targetCategory = edgeArena[eArenaBase + 1];
      let targetId = edgeArena[eArenaBase + 2];
      if (targetCategory === 1) {
        targetId = nodeArena[targetId * NODE_ARENA_WORDS + 5];
      }
      const edgeBase = edgeOffset * EDGE_WORDS;
      edgeRecords[edgeBase] = edgeArena[eArenaBase];
      edgeRecords[edgeBase + 1] = ordinal;
      edgeRecords[edgeBase + 2] = targetCategory;
      edgeRecords[edgeBase + 3] = targetId;
      edgeOffset += 1;
      ordinal += 1;
      edgeSlot = edgeArena[eArenaBase + 3];
    }
  }

  return {
    tokens: tokenRecords,
    nodes: nodeRecords,
    edges: edgeRecords,
    symbols: new Int32Array(0),
    types: new Int32Array([0]),
  };
}

class FrontendSourceCapacity extends Error {
  readonly diagnostic: RawDiagnostic;

  constructor(diagnostic: RawDiagnostic) {
    super("GPU frontend source capacity was exceeded.");
    this.name = "FrontendSourceCapacity";
    this.diagnostic = diagnostic;
  }
}
