import { type CharRange, codePointLength, MAX_CODE_POINT } from "./ast.ts";
import type { RegexCompilerLimits } from "./limits.ts";
import { RegexResourceLimitError } from "./limits.ts";
import type { Nfa } from "./nfa.ts";

export interface DfaTransition extends CharRange {
  target: number;
}

export interface DfaState {
  id: number;
  nfaStates: readonly number[];
  accepts: readonly number[];
  selectedAccept: number | null;
  transitions: readonly DfaTransition[];
}

/** First code point that is not covered by the direct-mapped ASCII class table. */
export const ASCII_CLASS_LIMIT = 128;

export interface DfaClassRange extends CharRange {
  classId: number;
}

/**
 * Alphabet equivalence classes of a lexer DFA.
 *
 * Two code points share a class exactly when every DFA state transitions on
 * them to the same target (with "no transition" counted as a distinct target).
 * The partition is therefore the coarsest one for which a dense
 * `(states x classes)` transition table is well defined, which is what a
 * consumer wanting such a table needs.
 *
 * The split into a direct-mapped ASCII table plus a range list above ASCII is
 * deliberate: `ASCII_CLASS_LIMIT` is always a class boundary, so the two halves
 * are independent and a consumer can classify ASCII with one indexed load.
 */
export interface DfaAlphabet {
  readonly classCount: number;
  /** Length `ASCII_CLASS_LIMIT`; class id of each code point below ASCII_CLASS_LIMIT. */
  readonly asciiClasses: readonly number[];
  /** Sorted, gap-free ranges covering `[ASCII_CLASS_LIMIT, MAX_CODE_POINT]`. */
  readonly aboveAsciiRanges: readonly DfaClassRange[];
}

export interface Dfa {
  start: number;
  states: readonly DfaState[];
  alphabet: DfaAlphabet;
}

/**
 * Partition of a DFA that has no transitions at all: every code point is dead,
 * so the whole space is one class. Written out rather than derived so that a
 * caller building a placeholder DFA state by state does not have to run the
 * partitioner to get a well-formed alphabet.
 */
export const DEAD_DFA_ALPHABET: DfaAlphabet = {
  classCount: 1,
  asciiClasses: new Array(ASCII_CLASS_LIMIT).fill(0),
  aboveAsciiRanges: [{
    start: ASCII_CLASS_LIMIT,
    end: MAX_CODE_POINT,
    classId: 0,
  }],
};

export function buildDfa(
  nfa: Nfa,
  chooseAccept: (accepts: readonly number[]) => number | null = defaultAccept,
  limits: RegexCompilerLimits = {},
): Dfa {
  const nfaCount = nfa.states.length;
  const states: DfaState[] = [];
  const { dfaStateLimit } = limits;
  const singleTargets = new Int32Array(nfaCount).fill(-1);
  const seen = new Uint32Array(nfaCount);
  let stamp = 0;
  const queue = new Int32Array(nfaCount);
  const heads = new Map<number, number>();
  const next: (number | undefined)[] = [];

  // Compute one closure for the union of the active roots. Its stamp also
  // lets us compare a previously interned subset without sorting or copying.
  const intern = (roots: readonly number[]): number => {
    if (stamp === 0xffffffff) {
      seen.fill(0);
      stamp = 0;
    }
    stamp++;
    let count = 0;
    for (const root of roots) {
      seen[root] = stamp;
      queue[count++] = root;
    }
    let hash = 0;
    for (let i = 0; i < count; i++) {
      const id = queue[i];
      const state = nfa.states[id];
      if (!state) throw new Error(`NFA state ${id} does not exist.`);
      const h = Math.imul(id + 1, 0x9e3779b1);
      hash = (hash + (h ^ (h >>> 16))) | 0;
      for (const target of state.epsilon) {
        if (seen[target] !== stamp) {
          seen[target] = stamp;
          queue[count++] = target;
        }
      }
    }

    const head = heads.get(hash);
    for (let id = head; id !== undefined; id = next[id]) {
      const members = states[id].nfaStates;
      if (members.length !== count) continue;
      let i = 0;
      while (i < count && seen[members[i]] === stamp) i++;
      if (i === count) return id;
    }

    const id = states.length;
    if (dfaStateLimit !== undefined && id >= dfaStateLimit) {
      throw new RegexResourceLimitError(
        "REGEX_DFA_STATE_LIMIT",
        `Regex DFA state limit exceeded (${dfaStateLimit}).`,
        dfaStateLimit,
      );
    }
    sortPrefix(queue, count);
    const nfaStates = new Array<number>(count);
    const accepts: number[] = [];
    for (let i = 0; i < count; i++) {
      const member = queue[i];
      nfaStates[i] = member;
      for (const accept of nfa.states[member].accepts) accepts.push(accept);
    }
    if (accepts.length > 1) {
      accepts.sort((a, b) => a - b);
      let used = 1;
      for (let i = 1; i < accepts.length; i++) {
        if (accepts[i] !== accepts[i - 1]) accepts[used++] = accepts[i];
      }
      accepts.length = used;
    }
    next.push(head);
    heads.set(hash, id);
    states.push({
      id,
      nfaStates,
      accepts,
      selectedAccept: chooseAccept(accepts),
      transitions: [],
    });
    return id;
  };

  const start = intern([nfa.start]);
  singleTargets[nfa.start] = start;

  // Only boundaries of transitions in the current subset can change its
  // target. Pack each boundary with its target and an end-of-range flag.
  const stride = 2 * nfaCount;
  let events = new Float64Array(64);
  const counts = new Uint32Array(nfaCount);
  const position = new Uint32Array(nfaCount);
  const active: number[] = [];

  for (const state of states) {
    let size = 0;
    for (const id of state.nfaStates) {
      for (const { target, ranges } of nfa.states[id].transitions) {
        if (nfa.states[target] === undefined) {
          throw new Error(`NFA state ${target} does not exist.`);
        }
        const needed = size + ranges.length * 2;
        if (needed > events.length) {
          const larger = new Float64Array(Math.max(needed, events.length * 2));
          larger.set(events);
          events = larger;
        }
        for (const { start, end } of ranges) {
          if (start < 0 || start > end || end > MAX_CODE_POINT) {
            throw new Error(`Invalid NFA transition range [${start}, ${end}].`);
          }
          events[size++] = start * stride + target;
          events[size++] = (end + 1) * stride + nfaCount + target;
        }
      }
    }
    if (size === 0) continue;
    if (size > 2) sortPrefix(events, size);
    const transitions: DfaTransition[] = [];
    let left = 0;
    for (let i = 0; i < size; i++) {
      const event = events[i];
      const point = Math.floor(event / stride);
      if (point > left && active.length) {
        let target: number;
        if (active.length === 1) {
          const root = active[0];
          target = singleTargets[root];
          if (target < 0) {
            target = intern(active);
            singleTargets[root] = target;
          }
        } else {
          target = intern(active);
        }
        const previous = transitions[transitions.length - 1];
        if (
          previous !== undefined && previous.target === target &&
          previous.end + 1 === left
        ) {
          previous.end = point - 1;
        } else {
          transitions.push({ start: left, end: point - 1, target });
        }
      }
      left = point;
      // Ranges may overlap and several transitions may share a target.
      const id = event - point * stride;
      if (id < nfaCount) {
        if (counts[id]++ === 0) {
          position[id] = active.length;
          active.push(id);
        }
      } else {
        const root = id - nfaCount;
        if (--counts[root] === 0) {
          const index = position[root];
          const last = active[active.length - 1];
          position[last] = index;
          active[index] = last;
          active.pop();
        }
      }
    }
    state.transitions = transitions;
  }

  return createDfa(start, states);
}

// Avoid creating typed array views for the small subsets common in lexers.
function sortPrefix(values: Int32Array | Float64Array, size: number): void {
  if (size > 24) {
    values.subarray(0, size).sort();
    return;
  }
  for (let i = 1; i < size; i++) {
    const value = values[i];
    let j = i;
    while (j > 0 && values[j - 1] > value) {
      values[j] = values[j - 1];
      j--;
    }
    values[j] = value;
  }
}

// Overlap checks need only the transition ranges. Build the alphabet once
// a consumer actually asks to classify code points.
function createDfa(start: number, states: readonly DfaState[]): Dfa {
  let alphabet: DfaAlphabet | undefined;
  return {
    start,
    states,
    get alphabet() {
      if (alphabet === undefined) alphabet = computeDfaAlphabet(states);
      return alphabet;
    },
  };
}

/**
 * Merges states that have identical accepting candidates and future behavior.
 *
 * The complete `accepts` set is observable because contextual-token resolution
 * consumes it after lexing. Partitioning only by `selectedAccept` would therefore
 * change parser behavior even when ordinary maximal-munch lexing stayed intact.
 */
export function minimizeDfa(dfa: Dfa): Dfa {
  const stateCount = dfa.states.length;
  if (stateCount < 2) {
    return dfa;
  }

  // Initial partition by complete accepting signature.
  const partitionByState = new Int32Array(stateCount);
  const first = new Int32Array(stateCount).fill(-1);
  const sizes = new Int32Array(stateCount);
  const next = new Int32Array(stateCount);
  const prev = new Int32Array(stateCount);
  const initial = new Map<number | string, number>();
  let blockCount = 0;
  for (let state = 0; state < stateCount; state++) {
    const key = acceptingSignature(dfa.states[state]);
    let part = initial.get(key);
    if (part === undefined) {
      part = blockCount++;
      initial.set(key, part);
    }
    partitionByState[state] = part;
    sizes[part]++;
    prev[state] = -1;
    next[state] = first[part];
    if (next[state] >= 0) prev[next[state]] = state;
    first[part] = state;
  }
  if (blockCount === stateCount) return dfa;

  // Sparse lexers use range signatures, avoiding a state-by-class matrix.
  // Unicode properties can span hundreds of ranges but only a few classes.
  // Sample one point per class there so refinement only visits each once.
  const rows = dfa.states.map(orderedTransitions);
  let transitionCount = 0;
  for (const row of rows) transitionCount += row.length;
  if (
    stateCount > 8 && transitionCount > stateCount * 16 &&
    transitionCount > stateCount * dfa.alphabet.classCount
  ) {
    const { asciiClasses, aboveAsciiRanges } = dfa.alphabet;
    const representatives = new Map<number, number>();
    for (let cp = 0; cp < asciiClasses.length; cp++) {
      if (!representatives.has(asciiClasses[cp])) {
        representatives.set(asciiClasses[cp], cp);
      }
    }
    for (const range of aboveAsciiRanges) {
      if (!representatives.has(range.classId)) {
        representatives.set(range.classId, range.start);
      }
    }
    expect(
      representatives.size === dfa.alphabet.classCount,
      "DFA alphabet has missing classes.",
    );
    const points = [...representatives.values()];
    transitionCount = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const reduced: DfaTransition[] = [];
      let j = 0;
      for (const cp of points) {
        while (j < row.length && row[j].end < cp) j++;
        if (j === row.length) break;
        if (row[j].start <= cp) {
          reduced.push({ start: cp, end: cp, target: row[j].target });
        }
      }
      rows[i] = reduced;
      transitionCount += reduced.length;
    }
  }
  const signatures = new Int32Array(transitionCount * 3);
  const repStart = new Int32Array(stateCount);
  const repLength = new Int32Array(stateCount);

  // If a target partition splits, only predecessors of members transferred to
  // a smaller partition need another comparison. Their new target ids also
  // distinguish them from all untouched members of their current partition.
  const sources = new Int32Array(transitionCount);
  const incoming = new Int32Array(stateCount).fill(-1);
  const prior = new Int32Array(transitionCount);
  let edge = 0;
  const work: number[] = [];
  for (let state = 0; state < stateCount; state++) {
    if (sizes[partitionByState[state]] === 1) continue;
    work.push(state);
    for (const { target } of rows[state]) {
      const head = incoming[target];
      if (head >= 0 && sources[head] === state) continue;
      sources[edge] = state;
      prior[edge] = head;
      incoming[target] = edge++;
    }
  }

  const queued = new Uint8Array(stateCount);
  const splitHead = new Int32Array(stateCount).fill(-1);
  const groupNext = new Int32Array(stateCount);
  const groupSize = new Int32Array(stateCount);
  const groupFirst = new Int32Array(stateCount);
  const touched: number[] = [];
  const heads = new Map<number, number>();
  const collision = new Int32Array(stateCount);
  const move = (head: number, size: number): void => {
    const id = blockCount++;
    first[id] = head;
    sizes[id] = size;
    for (let state = head; state >= 0; state = next[state]) {
      partitionByState[state] = id;
      for (let e = incoming[state]; e >= 0; e = prior[e]) {
        const source = sources[e];
        if (!queued[source]) {
          queued[source] = 1;
          work.push(source);
        }
      }
    }
  };

  while (work.length && blockCount < stateCount) {
    heads.clear();
    let used = 0;
    for (const stateId of work) {
      queued[stateId] = 0;
      const oldPart = partitionByState[stateId];
      if (sizes[oldPart] === 1 && splitHead[oldPart] < 0) continue;
      // Adjacent ranges may lead to distinct states in the same partition.
      // Merge them before comparing so equivalent rows get identical keys.
      let end = used;
      for (const transition of rows[stateId]) {
        const part = partitionByState[transition.target];
        if (
          end > used && signatures[end - 1] === part &&
          signatures[end - 2] + 1 === transition.start
        ) {
          signatures[end - 2] = transition.end;
        } else {
          signatures[end++] = transition.start;
          signatures[end++] = transition.end;
          signatures[end++] = part;
        }
      }
      let hash = Math.imul(oldPart ^ 2166136261, 16777619);
      for (let p = used; p < end; p++) {
        hash = Math.imul(hash ^ signatures[p], 16777619);
      }
      const head = heads.get(hash);
      let group = -1;
      if (head !== undefined) {
        for (let rep = head; rep >= 0; rep = collision[rep]) {
          if (
            partitionByState[rep] !== oldPart ||
            repLength[rep] !== end - used
          ) continue;
          let p = 0;
          while (
            p < end - used &&
            signatures[used + p] === signatures[repStart[rep] + p]
          ) p++;
          if (p === end - used) {
            group = rep;
            break;
          }
        }
      }
      if (group < 0) {
        group = stateId;
        if (splitHead[oldPart] < 0) touched.push(oldPart);
        groupNext[group] = splitHead[oldPart];
        splitHead[oldPart] = group;
        groupFirst[group] = -1;
        groupSize[group] = 0;
        repStart[group] = used;
        repLength[group] = end - used;
        used = end;
        collision[group] = -1;
        if (head !== undefined) collision[group] = head;
        heads.set(hash, group);
      }

      // Splice this member out of its old block and into its new group.
      if (prev[stateId] >= 0) next[prev[stateId]] = next[stateId];
      else first[oldPart] = next[stateId];
      if (next[stateId] >= 0) prev[next[stateId]] = prev[stateId];
      sizes[oldPart]--;
      prev[stateId] = -1;
      next[stateId] = groupFirst[group];
      if (next[stateId] >= 0) prev[next[stateId]] = stateId;
      groupFirst[group] = stateId;
      groupSize[group]++;
    }
    work.length = 0;
    // Retain the old id for the largest group, including untouched members.
    // Every transferred state lands in a block at most half the old size.
    for (const part of touched) {
      let head = first[part];
      let size = sizes[part];
      for (let group = splitHead[part]; group >= 0; group = groupNext[group]) {
        if (groupSize[group] > size) {
          if (size > 0) move(head, size);
          head = groupFirst[group];
          size = groupSize[group];
        } else {
          move(groupFirst[group], groupSize[group]);
        }
      }
      first[part] = head;
      sizes[part] = size;
      splitHead[part] = -1;
    }
    touched.length = 0;
  }

  if (blockCount === stateCount) return dfa;

  // Number partitions in first-state order independent of the split order.
  const ids = new Int32Array(blockCount).fill(-1);
  const representatives: number[] = [];
  for (let state = 0; state < stateCount; state++) {
    const part = partitionByState[state];
    if (ids[part] < 0) {
      ids[part] = representatives.length;
      representatives.push(state);
    }
  }
  const states: DfaState[] = [];
  for (const state of representatives) {
    const representative = dfa.states[state];
    const part = partitionByState[state];
    let nfaStates = representative.nfaStates;
    if (sizes[part] > 1) {
      const merged = new Set<number>();
      for (let member = first[part]; member >= 0; member = next[member]) {
        for (const id of dfa.states[member].nfaStates) merged.add(id);
      }
      nfaStates = [...merged].sort((a, b) => a - b);
    }
    const transitions: DfaTransition[] = [];
    for (const transition of representative.transitions) {
      const target = ids[partitionByState[transition.target]];
      const previous = transitions[transitions.length - 1];
      if (
        previous !== undefined &&
        previous.target === target &&
        previous.end + 1 === transition.start
      ) {
        previous.end = transition.end;
        continue;
      }
      transitions.push({
        start: transition.start,
        end: transition.end,
        target,
      });
    }
    states.push({
      id: states.length,
      nfaStates,
      accepts: representative.accepts,
      selectedAccept: representative.selectedAccept,
      transitions,
    });
  }

  return createDfa(ids[partitionByState[dfa.start]], states);
}

/**
 * Computes the alphabet equivalence classes of an already-built DFA.
 *
 * Use only coalesced transition ranges so a DFA rebuilt from a serialized
 * plan gets the same alphabet as the compiler's DFA.
 */
export function computeDfaAlphabet(
  states: readonly DfaState[],
): DfaAlphabet {
  const stateCount = states.length;
  const rows = states.map(orderedTransitions);
  let totalTransitions = 0;
  for (const row of rows) totalTransitions += row.length;
  // Sort just the boundaries where a row changes. Adjacent ranges need one
  // event between them. The extra row marks the start of the Unicode table.
  const stride = stateCount + 1;
  const events = new Float64Array(totalTransitions * 2 + 1);
  events[0] = ASCII_CLASS_LIMIT * stride + stateCount;
  let size = 1;
  for (let state = 0; state < stateCount; state++) {
    const row = rows[state];
    for (let i = 0; i < row.length; i++) {
      const { start, end } = row[i];
      events[size++] = start * stride + state;
      if (
        end < MAX_CODE_POINT &&
        (i + 1 === row.length || row[i + 1].start > end + 1)
      ) {
        events[size++] = (end + 1) * stride + state;
      }
    }
  }
  sortPrefix(events, size);

  interface Candidate {
    readonly id: number;
    readonly representative: number;
    readonly count: number;
    readonly next: Candidate | undefined;
    targets?: Int32Array;
  }
  const targets = new Int32Array(stateCount).fill(-1);
  const active = new Int32Array(stateCount);
  const positions = new Int32Array(stateCount);
  let count = 0;
  let hash = 0;
  const classes = new Map<number, Candidate>();
  let classCount = 0;
  let cacheBudget = totalTransitions;
  const asciiClasses = new Array<number>(ASCII_CLASS_LIMIT);
  const aboveAsciiRanges: DfaClassRange[] = [];

  // Check every live target as well as the live count. Hash collisions must
  // never merge classes. Cache repeated vectors only up to linear space.
  function record(start: number, end: number): void {
    const head = classes.get(hash);
    let match = head;
    while (match !== undefined) {
      if (match.count === count) {
        if (count === 0) break;
        let equal = true;
        for (let i = 0; i < count; i++) {
          const state = active[i];
          let expected: number;
          if (match.targets !== undefined) expected = match.targets[state];
          else expected = transitionTargetAt(rows[state], match.representative);
          if (expected !== targets[state]) {
            equal = false;
            break;
          }
        }
        if (equal) {
          if (match.targets === undefined && stateCount <= cacheBudget) {
            match.targets = targets.slice();
            cacheBudget -= stateCount;
          }
          break;
        }
      }
      match = match.next;
    }
    if (match === undefined) {
      match = { id: classCount++, representative: start, count, next: head };
      classes.set(hash, match);
    }
    const classId = match.id;
    if (start < ASCII_CLASS_LIMIT) {
      asciiClasses.fill(classId, start, end + 1);
      return;
    }
    const previous = aboveAsciiRanges[aboveAsciiRanges.length - 1];
    if (previous !== undefined && previous.classId === classId) {
      previous.end = end;
    } else {
      aboveAsciiRanges.push({ start, end, classId });
    }
  }

  let left = 0;
  const nextRange = new Int32Array(stateCount);
  for (let i = 0; i < size; i++) {
    const event = events[i];
    const cp = Math.floor(event / stride);
    if (cp > left) record(left, cp - 1);
    left = cp;
    const state = event - cp * stride;
    if (state === stateCount) continue;
    const range = rows[state][nextRange[state]];
    let next = -1;
    if (range !== undefined && range.start === cp) {
      next = range.target;
      nextRange[state]++;
    }
    const previous = targets[state];
    targets[state] = next;
    if (previous < 0) {
      positions[state] = count;
      active[count++] = state;
    } else {
      hash = (hash - edgeHash(state, previous)) | 0;
    }
    if (next < 0) {
      const last = active[--count];
      active[positions[state]] = last;
      positions[last] = positions[state];
    } else {
      hash = (hash + edgeHash(state, next)) | 0;
    }
  }
  record(left, MAX_CODE_POINT);
  return { classCount, asciiClasses, aboveAsciiRanges };
}

function edgeHash(state: number, target: number): number {
  return Math.imul((state + 1) ^ Math.imul(target + 2, 0x9e3779b1), 0x85ebca6b);
}

function transitionTargetAt(
  row: readonly DfaTransition[],
  codePoint: number,
): number {
  let lo = 0;
  let hi = row.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (row[mid].end < codePoint) lo = mid + 1;
    else hi = mid;
  }
  if (lo === row.length || row[lo].start > codePoint) return -1;
  return row[lo].target;
}

function orderedTransitions(state: DfaState): readonly DfaTransition[] {
  const row = state.transitions;
  let alreadyOrdered = true;
  let previousEnd = -1;
  for (const { start, end } of row) {
    if (start < 0 || end > MAX_CODE_POINT) {
      throw new Error(
        `DFA transition range [${start}, ${end}] is outside the code point space.`,
      );
    }
    if (start > end) {
      throw new Error(`DFA transition range [${start}, ${end}] is inverted.`);
    }
    if (start <= previousEnd) alreadyOrdered = false;
    previousEnd = end;
  }
  if (!alreadyOrdered) {
    // Hand-built DFAs can have overlapping ranges. Preserve first-match
    // semantics by looking up one representative per disjoint interval.
    const cuts = row.flatMap(({ start, end }) => [start, end + 1]);
    cuts.sort((a, b) => a - b);
    const ordered: DfaTransition[] = [];
    for (let j = 1; j < cuts.length; j++) {
      const start = cuts[j - 1];
      if (start === cuts[j]) continue;
      const first = row.find((range) =>
        range.start <= start && start <= range.end
      );
      if (first !== undefined) {
        ordered.push({ start, end: cuts[j] - 1, target: first.target });
      }
    }
    return ordered;
  }
  return row;
}

function acceptingSignature(state: DfaState): string | number {
  if (state.selectedAccept === null && state.accepts.length === 0) return "";
  if (state.accepts.length === 1 && state.accepts[0] === state.selectedAccept) {
    return state.accepts[0];
  }
  let selected = "none";
  if (state.selectedAccept !== null) {
    selected = String(state.selectedAccept);
  }
  return `${selected}:${state.accepts.join(",")}`;
}

function defaultAccept(accepts: readonly number[]): number | null {
  if (accepts.length === 0) {
    return null;
  }
  return accepts[0];
}

function expect(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}

export function literalDfaStateCount(
  value: string,
  limits: RegexCompilerLimits,
): number {
  let count = 0;
  for (const _ of value) count++;
  const nfaStateCount = Math.max(2, count * 2);
  if (
    limits.nfaStateLimit !== undefined &&
    nfaStateCount > limits.nfaStateLimit
  ) {
    throw new RegexResourceLimitError(
      "REGEX_NFA_STATE_LIMIT",
      `Regex NFA state limit exceeded (${limits.nfaStateLimit}).`,
      limits.nfaStateLimit,
    );
  }
  const dfaStateCount = count + 1;
  if (
    limits.dfaStateLimit !== undefined &&
    dfaStateCount > limits.dfaStateLimit
  ) {
    throw new RegexResourceLimitError(
      "REGEX_DFA_STATE_LIMIT",
      `Regex DFA state limit exceeded (${limits.dfaStateLimit}).`,
      limits.dfaStateLimit,
    );
  }
  return dfaStateCount;
}

export function buildLiteralDfa(
  value: string,
  limits: RegexCompilerLimits = {},
): Dfa {
  const dfaStateCount = literalDfaStateCount(value, limits);
  const count = dfaStateCount - 1;
  const states: DfaState[] = new Array<DfaState>(dfaStateCount);
  if (count === 0) {
    states[0] = {
      id: 0,
      nfaStates: [0, 1],
      accepts: [0],
      selectedAccept: 0,
      transitions: [],
    };
    return {
      start: 0,
      states,
      alphabet: DEAD_DFA_ALPHABET,
    };
  }
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const cp = value.codePointAt(offset);
    expect(cp !== undefined, "Missing literal code point.");
    offset += codePointLength(cp);
    let nfaStates: number[];
    if (i === 0) {
      nfaStates = [0];
    } else {
      nfaStates = [i * 2 - 1, i * 2];
    }
    states[i] = {
      id: i,
      nfaStates,
      accepts: [],
      selectedAccept: null,
      transitions: [{ start: cp, end: cp, target: i + 1 }],
    };
  }
  states[count] = {
    id: count,
    nfaStates: [count * 2 - 1],
    accepts: [0],
    selectedAccept: 0,
    transitions: [],
  };

  return createDfa(0, states);
}
