import { type CharRange, MAX_CODE_POINT } from "./ast.ts";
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
  const segments = collectAlphabetSegments(nfa);
  const segmentCount = segments.length;
  const asciiSegmentByBoundary = new Int32Array(ASCII_CLASS_LIMIT + 1);
  asciiSegmentByBoundary.fill(-1);
  let highSegmentByBoundary: Map<number, number> | undefined;
  for (let index = 0; index < segmentCount; index++) {
    const start = segments[index].start;
    if (start <= ASCII_CLASS_LIMIT) {
      asciiSegmentByBoundary[start] = index;
    } else {
      if (highSegmentByBoundary === undefined) {
        highSegmentByBoundary = new Map<number, number>();
      }
      highSegmentByBoundary.set(start, index);
    }
  }
  if (highSegmentByBoundary === undefined) {
    highSegmentByBoundary = new Map<number, number>();
  }
  highSegmentByBoundary.set(MAX_CODE_POINT + 1, segmentCount);

  const nfaCount = nfa.states.length;
  const wordCount = (nfaCount + 31) >>> 5;

  // Lazy sparse CSR epsilon closures: computed only for nfa.start and
  // states that appear as transition targets.
  const epsStart = new Int32Array(nfaCount);
  epsStart.fill(-1);
  const epsEnd = new Int32Array(nfaCount);
  let epsDataCapacity = Math.max(64, nfaCount * 2);
  let epsData = new Int32Array(epsDataCapacity);
  let epsDataCursor = 0;
  const epsStamp = new Int32Array(nfaCount);
  const epsQueue = new Int32Array(nfaCount);
  let epsNextStamp = 1;

  const ensureEpsClosure = (root: number): void => {
    if (epsStart[root] >= 0) {
      return;
    }
    const stamp = epsNextStamp;
    epsNextStamp++;
    let head = 0;
    let tail = 0;
    epsStamp[root] = stamp;
    epsQueue[tail] = root;
    tail++;
    while (head < tail) {
      const stateId = epsQueue[head];
      head++;
      const state = nfa.states[stateId];
      expect(state, `NFA state ${stateId} does not exist.`);
      const epsilons = state.epsilon;
      for (let e = 0; e < epsilons.length; e++) {
        const next = epsilons[e];
        if (epsStamp[next] !== stamp) {
          epsStamp[next] = stamp;
          epsQueue[tail] = next;
          tail++;
        }
      }
    }
    if (epsDataCursor + tail > epsDataCapacity) {
      let nextCap = epsDataCapacity * 2;
      while (nextCap < epsDataCursor + tail) {
        nextCap *= 2;
      }
      const nextData = new Int32Array(nextCap);
      nextData.set(epsData, 0);
      epsData = nextData;
      epsDataCapacity = nextCap;
    }
    epsStart[root] = epsDataCursor;
    for (let i = 0; i < tail; i++) {
      epsData[epsDataCursor] = epsQueue[i];
      epsDataCursor++;
    }
    epsEnd[root] = epsDataCursor;
  };

  // Flatten NFA transitions into dense parallel typed arrays indexed by state.
  let totalRanges = 0;
  for (let stateId = 0; stateId < nfaCount; stateId++) {
    const nfaTransitions = nfa.states[stateId].transitions;
    for (let t = 0; t < nfaTransitions.length; t++) {
      totalRanges += nfaTransitions[t].ranges.length;
    }
  }
  const transRowStart = new Int32Array(nfaCount + 1);
  const transFirstSeg = new Int32Array(totalRanges);
  const transAfterSeg = new Int32Array(totalRanges);
  const transTarget = new Int32Array(totalRanges);
  let rangeCursor = 0;
  for (let stateId = 0; stateId < nfaCount; stateId++) {
    transRowStart[stateId] = rangeCursor;
    const nfaTransitions = nfa.states[stateId].transitions;
    for (let t = 0; t < nfaTransitions.length; t++) {
      const transition = nfaTransitions[t];
      const ranges = transition.ranges;
      const target = transition.target;
      for (let r = 0; r < ranges.length; r++) {
        const range = ranges[r];
        let firstSegment = -1;
        if (range.start <= ASCII_CLASS_LIMIT) {
          firstSegment = asciiSegmentByBoundary[range.start];
        } else {
          const found = highSegmentByBoundary.get(range.start);
          if (found !== undefined) {
            firstSegment = found;
          }
        }
        let afterSegment = -1;
        const endNext = range.end + 1;
        if (endNext <= ASCII_CLASS_LIMIT) {
          afterSegment = asciiSegmentByBoundary[endNext];
        } else {
          const found = highSegmentByBoundary.get(endNext);
          if (found !== undefined) {
            afterSegment = found;
          }
        }
        if (firstSegment < 0 || afterSegment < 0) {
          throw new Error("NFA transition range has no alphabet boundary.");
        }
        transFirstSeg[rangeCursor] = firstSegment;
        transAfterSeg[rangeCursor] = afterSegment;
        transTarget[rangeCursor] = target;
        rangeCursor++;
      }
    }
  }
  transRowStart[nfaCount] = rangeCursor;

  // Integer hash table for DFA states keyed by sparse non-zero (wordIdx, wordVal) pairs.
  let stateCapacity = 64;
  let stateWordStart = new Int32Array(stateCapacity);
  let stateWordLen = new Int32Array(stateCapacity);
  let stateHashes = new Uint32Array(stateCapacity);
  let stateNext = new Int32Array(stateCapacity);
  let wordPoolCapacity = Math.max(128, stateCapacity * 4);
  let wordPoolIdx = new Int32Array(wordPoolCapacity);
  let wordPoolVal = new Uint32Array(wordPoolCapacity);
  let wordPoolCursor = 0;

  let bucketMask = 127;
  let bucketHead = new Int32Array(bucketMask + 1);
  bucketHead.fill(-1);

  const states: DfaState[] = [];
  const dfaStateLimit = limits.dfaStateLimit;
  const workBits = new Uint32Array(wordCount);
  const touchedWords = new Int32Array(wordCount);
  let touchedWordCount = 0;

  const singleTargetDfaCache = new Int32Array(nfaCount);
  singleTargetDfaCache.fill(-1);

  const growStateTables = (): void => {
    const nextCapacity = stateCapacity * 2;
    const nextStart = new Int32Array(nextCapacity);
    nextStart.set(stateWordStart, 0);
    stateWordStart = nextStart;
    const nextLen = new Int32Array(nextCapacity);
    nextLen.set(stateWordLen, 0);
    stateWordLen = nextLen;
    const nextHashes = new Uint32Array(nextCapacity);
    nextHashes.set(stateHashes, 0);
    stateHashes = nextHashes;
    const nextLinks = new Int32Array(nextCapacity);
    nextLinks.set(stateNext, 0);
    stateNext = nextLinks;
    stateCapacity = nextCapacity;
    if (stateCapacity > bucketMask + 1) {
      const nextBucketCount = (bucketMask + 1) * 2;
      bucketMask = nextBucketCount - 1;
      bucketHead = new Int32Array(nextBucketCount);
      bucketHead.fill(-1);
      for (let id = 0; id < states.length; id++) {
        const bucket = stateHashes[id] & bucketMask;
        stateNext[id] = bucketHead[bucket];
        bucketHead[bucket] = id;
      }
    }
  };

  const addStateFromTouchedWords = (): number => {
    const count = touchedWordCount;
    if (count === 2) {
      const a = touchedWords[0];
      const b = touchedWords[1];
      if (a > b) {
        touchedWords[0] = b;
        touchedWords[1] = a;
      }
    } else if (count > 2) {
      for (let i = 1; i < count; i++) {
        const key = touchedWords[i];
        let j = i - 1;
        while (j >= 0 && touchedWords[j] > key) {
          touchedWords[j + 1] = touchedWords[j];
          j--;
        }
        touchedWords[j + 1] = key;
      }
    }

    let hash = Math.imul(count ^ 2166136261, 16777619);
    for (let i = 0; i < count; i++) {
      const w = touchedWords[i];
      hash = Math.imul(hash ^ w, 16777619);
      hash = Math.imul(hash ^ workBits[w], 16777619);
    }
    const uhash = hash >>> 0;

    let bucket = uhash & bucketMask;
    for (
      let existing = bucketHead[bucket];
      existing >= 0;
      existing = stateNext[existing]
    ) {
      if (stateHashes[existing] !== uhash || stateWordLen[existing] !== count) {
        continue;
      }
      const existingStart = stateWordStart[existing];
      let equal = true;
      for (let i = 0; i < count; i++) {
        const w = touchedWords[i];
        if (
          wordPoolIdx[existingStart + i] !== w ||
          wordPoolVal[existingStart + i] !== workBits[w]
        ) {
          equal = false;
          break;
        }
      }
      if (equal) {
        for (let i = 0; i < count; i++) {
          workBits[touchedWords[i]] = 0;
        }
        touchedWordCount = 0;
        return existing;
      }
    }

    const id = states.length;
    if (dfaStateLimit !== undefined && id >= dfaStateLimit) {
      for (let i = 0; i < count; i++) {
        workBits[touchedWords[i]] = 0;
      }
      touchedWordCount = 0;
      throw new RegexResourceLimitError(
        "REGEX_DFA_STATE_LIMIT",
        `Regex DFA state limit exceeded (${dfaStateLimit}).`,
        dfaStateLimit,
      );
    }
    if (id >= stateCapacity) {
      growStateTables();
      bucket = uhash & bucketMask;
    }
    if (wordPoolCursor + count > wordPoolCapacity) {
      let nextPoolCap = wordPoolCapacity * 2;
      while (nextPoolCap < wordPoolCursor + count) {
        nextPoolCap *= 2;
      }
      const nextIdx = new Int32Array(nextPoolCap);
      nextIdx.set(wordPoolIdx, 0);
      wordPoolIdx = nextIdx;
      const nextVal = new Uint32Array(nextPoolCap);
      nextVal.set(wordPoolVal, 0);
      wordPoolVal = nextVal;
      wordPoolCapacity = nextPoolCap;
    }

    const poolStart = wordPoolCursor;
    const nfaStates: number[] = [];
    let acceptSet: Set<number> | undefined;
    let singleAccept = -1;
    for (let i = 0; i < count; i++) {
      const w = touchedWords[i];
      let word = workBits[w];
      workBits[w] = 0;
      wordPoolIdx[wordPoolCursor] = w;
      wordPoolVal[wordPoolCursor] = word;
      wordPoolCursor++;
      const wordOffset = w << 5;
      while (word !== 0) {
        const lowBit = word & -word;
        const bitIndex = 31 - Math.clz32(lowBit);
        const stateId = wordOffset + bitIndex;
        nfaStates.push(stateId);
        const stateAccepts = nfa.states[stateId].accepts;
        for (let a = 0; a < stateAccepts.length; a++) {
          const accept = stateAccepts[a];
          if (acceptSet !== undefined) {
            acceptSet.add(accept);
          } else if (singleAccept < 0) {
            singleAccept = accept;
          } else if (singleAccept !== accept) {
            acceptSet = new Set<number>([singleAccept, accept]);
          }
        }
        word ^= lowBit;
      }
    }
    touchedWordCount = 0;

    let accepts: number[];
    if (acceptSet !== undefined) {
      accepts = [...acceptSet].sort((left, right) => left - right);
    } else if (singleAccept >= 0) {
      accepts = [singleAccept];
    } else {
      accepts = [];
    }

    stateWordStart[id] = poolStart;
    stateWordLen[id] = count;
    stateHashes[id] = uhash;
    stateNext[id] = bucketHead[bucket];
    bucketHead[bucket] = id;
    states.push({
      id,
      nfaStates,
      accepts,
      selectedAccept: chooseAccept(accepts),
      transitions: [],
    });
    return id;
  };

  const addClosure = (root: number): void => {
    ensureEpsClosure(root);
    const end = epsEnd[root];
    for (let p = epsStart[root]; p < end; p++) {
      const state = epsData[p];
      const word = state >>> 5;
      const previous = workBits[word];
      if (previous === 0) touchedWords[touchedWordCount++] = word;
      workBits[word] = previous | (1 << (state & 31));
    }
  };

  const singleTarget = (root: number): number => {
    let target = singleTargetDfaCache[root];
    if (target < 0) {
      addClosure(root);
      target = addStateFromTouchedWords();
      singleTargetDfaCache[root] = target;
    }
    return target;
  };

  const start = singleTarget(nfa.start);

  // Reusable per-state sparse segment edge lists.
  const segHead = new Int32Array(segmentCount);
  segHead.fill(-1);
  const touchedSegments = new Int32Array(segmentCount);
  let edgeCapacity = 128;
  let edgeTarget = new Int32Array(edgeCapacity);
  let edgeNext = new Int32Array(edgeCapacity);

  for (let queueIndex = 0; queueIndex < states.length; queueIndex++) {
    const dfaState = states[queueIndex];
    const nfaStates = dfaState.nfaStates;

    // Fast path: when at most one NFA state in this subset has outgoing
    // transitions and it has a single normalized range transition, resolve
    // its single target directly without exploding ranges into segments.
    let activeNfaCount = 0;
    let singleActiveState = -1;
    for (let i = 0; i < nfaStates.length; i++) {
      const stateId = nfaStates[i];
      if (transRowStart[stateId] < transRowStart[stateId + 1]) {
        activeNfaCount++;
        singleActiveState = stateId;
        if (activeNfaCount > 1) {
          break;
        }
      }
    }
    if (activeNfaCount === 0) {
      continue;
    }
    if (activeNfaCount === 1) {
      const singleTransitions = nfa.states[singleActiveState].transitions;
      if (singleTransitions.length === 1) {
        const nfaTransition = singleTransitions[0];
        const ranges = nfaTransition.ranges;
        let ordered = true;
        let previousEnd = -1;
        for (let r = 0; r < ranges.length; r++) {
          const range = ranges[r];
          if (range.start > range.end || range.start <= previousEnd) {
            ordered = false;
            break;
          }
          previousEnd = range.end;
        }
        if (ordered) {
          const target = singleTarget(nfaTransition.target);
          const transitions: DfaTransition[] = [];
          for (let r = 0; r < ranges.length; r++) {
            const range = ranges[r];
            const previous = transitions[transitions.length - 1];
            if (previous !== undefined && previous.end + 1 === range.start) {
              previous.end = range.end;
            } else {
              transitions.push({
                start: range.start,
                end: range.end,
                target,
              });
            }
          }
          dfaState.transitions = transitions;
          continue;
        }
      }
    }

    let touchedCount = 0;
    let edgeCount = 0;

    for (let i = 0; i < nfaStates.length; i++) {
      const stateId = nfaStates[i];
      const rowStart = transRowStart[stateId];
      const rowEnd = transRowStart[stateId + 1];
      for (let t = rowStart; t < rowEnd; t++) {
        const firstSegment = transFirstSeg[t];
        const afterSegment = transAfterSeg[t];
        const target = transTarget[t];
        const needed = edgeCount + (afterSegment - firstSegment);
        if (needed > edgeCapacity) {
          let nextCapacity = edgeCapacity * 2;
          while (nextCapacity < needed) {
            nextCapacity *= 2;
          }
          const nextTargets = new Int32Array(nextCapacity);
          nextTargets.set(edgeTarget, 0);
          edgeTarget = nextTargets;
          const nextLinks = new Int32Array(nextCapacity);
          nextLinks.set(edgeNext, 0);
          edgeNext = nextLinks;
          edgeCapacity = nextCapacity;
        }
        for (let seg = firstSegment; seg < afterSegment; seg++) {
          const prev = segHead[seg];
          if (prev < 0) {
            touchedSegments[touchedCount] = seg;
            touchedCount++;
          }
          edgeTarget[edgeCount] = target;
          edgeNext[edgeCount] = prev;
          segHead[seg] = edgeCount;
          edgeCount++;
        }
      }
    }

    if (touchedCount === 0) {
      continue;
    }
    if (touchedCount > 1) {
      if (touchedCount <= 24) {
        for (let i = 1; i < touchedCount; i++) {
          const key = touchedSegments[i];
          let j = i - 1;
          while (j >= 0 && touchedSegments[j] > key) {
            touchedSegments[j + 1] = touchedSegments[j];
            j--;
          }
          touchedSegments[j + 1] = key;
        }
      } else {
        touchedSegments.subarray(0, touchedCount).sort();
      }
    }

    const transitions: DfaTransition[] = [];
    for (let idx = 0; idx < touchedCount; idx++) {
      const segmentIndex = touchedSegments[idx];
      let edge = segHead[segmentIndex];
      segHead[segmentIndex] = -1;
      let target: number;
      if (edgeNext[edge] < 0) {
        target = singleTarget(edgeTarget[edge]);
      } else {
        while (edge >= 0) {
          addClosure(edgeTarget[edge]);
          edge = edgeNext[edge];
        }
        target = addStateFromTouchedWords();
      }
      const segment = segments[segmentIndex];
      const previous = transitions[transitions.length - 1];
      if (
        previous !== undefined && previous.target === target &&
        previous.end + 1 === segment.start
      ) {
        previous.end = segment.end;
      } else {
        transitions.push({ start: segment.start, end: segment.end, target });
      }
    }
    dfaState.transitions = transitions;
  }

  return createDfa(start, states);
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
  let partitionByState = new Int32Array(stateCount);
  let partitionCounts = new Int32Array(stateCount);
  let partitionCount = 0;
  const initialMap = new Map<string, number>();
  for (let stateId = 0; stateId < stateCount; stateId++) {
    const key = acceptingSignature(dfa.states[stateId]);
    let partition = initialMap.get(key);
    if (partition === undefined) {
      partition = partitionCount;
      partitionCount++;
      initialMap.set(key, partition);
    }
    partitionByState[stateId] = partition;
    partitionCounts[partition]++;
  }

  if (partitionCount === stateCount) return dfa;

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

  // Refine using an integer hash table over (oldPartition, mappedTransitions).
  let nextPartitionByState = new Int32Array(stateCount);
  let nextPartitionCounts = new Int32Array(stateCount);
  let bucketCount = 16;
  while (bucketCount < stateCount * 2) {
    bucketCount *= 2;
  }
  const bucketMask = bucketCount - 1;
  const bucketHead = new Int32Array(bucketCount);
  const repNext = new Int32Array(stateCount);
  const repState = new Int32Array(stateCount);
  const repHash = new Uint32Array(stateCount);

  while (partitionCount < stateCount) {
    bucketHead.fill(-1);
    let nextCount = 0;
    let used = 0;
    nextPartitionCounts.fill(0, 0, stateCount);

    for (let stateId = 0; stateId < stateCount; stateId++) {
      const oldPart = partitionByState[stateId];
      if (partitionCounts[oldPart] === 1) {
        nextPartitionByState[stateId] = nextCount;
        nextPartitionCounts[nextCount] = 1;
        nextCount++;
        continue;
      }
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
      const uhash = hash >>> 0;
      const bucket = uhash & bucketMask;
      let matched = -1;
      for (let rep = bucketHead[bucket]; rep >= 0; rep = repNext[rep]) {
        if (repHash[rep] !== uhash) {
          continue;
        }
        const otherState = repState[rep];
        if (partitionByState[otherState] !== oldPart) {
          continue;
        }
        if (repLength[rep] !== end - used) continue;
        const other = repStart[rep];
        let equal = true;
        for (let p = 0; p < end - used; p++) {
          if (signatures[used + p] !== signatures[other + p]) {
            equal = false;
            break;
          }
        }
        if (equal) {
          matched = rep;
          break;
        }
      }
      if (matched < 0) {
        matched = nextCount;
        nextCount++;
        repStart[matched] = used;
        repLength[matched] = end - used;
        used = end;
        repState[matched] = stateId;
        repHash[matched] = uhash;
        repNext[matched] = bucketHead[bucket];
        bucketHead[bucket] = matched;
      }
      nextPartitionByState[stateId] = matched;
      nextPartitionCounts[matched]++;
    }

    if (nextCount === partitionCount) {
      break;
    }
    const swapParts = partitionByState;
    partitionByState = nextPartitionByState;
    nextPartitionByState = swapParts;
    const swapCounts = partitionCounts;
    partitionCounts = nextPartitionCounts;
    nextPartitionCounts = swapCounts;
    partitionCount = nextCount;
  }

  if (partitionCount === stateCount) {
    return dfa;
  }

  const members: number[][] = Array.from(
    { length: partitionCount },
    () => [],
  );
  for (let state = 0; state < stateCount; state += 1) {
    members[partitionByState[state]].push(state);
  }

  const states: DfaState[] = [];
  for (let partition = 0; partition < members.length; partition += 1) {
    const representativeId = members[partition][0];
    const representative = dfa.states[representativeId];
    if (representative === undefined) {
      throw new Error(`DFA partition ${partition} has no representative.`);
    }
    let nfaStates: number[];
    if (members[partition].length === 1) {
      nfaStates = [...representative.nfaStates];
    } else {
      nfaStates = [
        ...new Set(
          members[partition].flatMap((state) => dfa.states[state].nfaStates),
        ),
      ].sort((left, right) => left - right);
    }
    const transitions: DfaTransition[] = [];
    for (const transition of representative.transitions) {
      const target = partitionByState[transition.target];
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
      id: partition,
      nfaStates,
      accepts: representative.accepts,
      selectedAccept: representative.selectedAccept,
      transitions,
    });
  }

  return createDfa(partitionByState[dfa.start], states);
}

/**
 * Computes the alphabet equivalence classes of an already-built DFA.
 *
 * The boundaries come from the DFA's own coalesced transition ranges rather than
 * from the NFA segments `collectAlphabetSegments` produces, for two reasons.
 * The DFA ranges give the coarsest correct partition, because segments the
 * subset construction merged back together cannot be distinguished by any state.
 * And it means a DFA rebuilt from a serialized plan partitions identically to
 * the DFA the compiler built, since the transitions are all that survives the
 * round trip.
 */
export function computeDfaAlphabet(
  states: readonly DfaState[],
): DfaAlphabet {
  const stateCount = states.length;
  const rows = states.map(orderedTransitions);
  let totalTransitions = 0;
  for (const row of rows) totalTransitions += row.length;
  const rawBoundaries = new Int32Array(totalTransitions * 2 + 3);
  rawBoundaries[0] = 0;
  rawBoundaries[1] = ASCII_CLASS_LIMIT;
  rawBoundaries[2] = MAX_CODE_POINT + 1;
  let boundaryCursor = 3;
  for (const row of rows) {
    for (const { start, end } of row) {
      rawBoundaries[boundaryCursor++] = start;
      if (end < MAX_CODE_POINT) rawBoundaries[boundaryCursor++] = end + 1;
    }
  }
  const usedBoundaries = rawBoundaries.subarray(0, boundaryCursor);
  usedBoundaries.sort();
  let cutCount = 0;
  for (let i = 0; i < boundaryCursor; i++) {
    const value = usedBoundaries[i];
    if (cutCount === 0 || usedBoundaries[cutCount - 1] !== value) {
      usedBoundaries[cutCount] = value;
      cutCount++;
    }
  }

  interface Candidate {
    readonly id: number;
    readonly representative: number;
    readonly count: number;
    readonly next: Candidate | undefined;
    targets?: Int32Array;
  }
  const targets = new Int32Array(stateCount);
  const classes = new Map<number, Candidate>();
  let classCount = 0;
  let cacheBudget = totalTransitions;
  const asciiClasses = new Array<number>(ASCII_CLASS_LIMIT);
  const aboveAsciiRanges: DfaClassRange[] = [];

  // Check every live target as well as the live count. Hash collisions must
  // never merge classes. Cache repeated vectors only up to linear space.
  function record(
    start: number,
    end: number,
    hash: number,
    count: number,
  ): void {
    const head = classes.get(hash);
    let match = head;
    while (match !== undefined) {
      if (match.count === count) {
        if (count === 0) break;
        let equal = true;
        for (let state = 0; state < stateCount; state++) {
          if (targets[state] < 0) continue;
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

  if (stateCount > 8) {
    // Sweep-line delta update over cut boundaries: O(totalTransitions) updates
    // instead of O(cutCount * stateCount) full-state scans.
    const asciiCut = new Int32Array(ASCII_CLASS_LIMIT + 1);
    asciiCut.fill(-1);
    const unicodeCut = new Map<number, number>();
    for (let i = 0; i < cutCount; i++) {
      const cp = usedBoundaries[i];
      if (cp <= ASCII_CLASS_LIMIT) asciiCut[cp] = i;
      else unicodeCut.set(cp, i);
    }
    const findCut = (cp: number): number => {
      let index: number | undefined;
      if (cp <= ASCII_CLASS_LIMIT) index = asciiCut[cp];
      else index = unicodeCut.get(cp);
      expect(
        index !== undefined && index >= 0,
        "Missing DFA alphabet boundary.",
      );
      return index;
    };

    const startHead = new Int32Array(cutCount);
    startHead.fill(-1);
    const endHead = new Int32Array(cutCount);
    endHead.fill(-1);
    const source = new Int32Array(totalTransitions);
    const target = new Int32Array(totalTransitions);
    const edgeHash = new Int32Array(totalTransitions);
    const startNext = new Int32Array(totalTransitions);
    const endNext = new Int32Array(totalTransitions);
    let edge = 0;
    for (let state = 0; state < stateCount; state++) {
      for (const tr of rows[state]) {
        source[edge] = state;
        target[edge] = tr.target;
        edgeHash[edge] = Math.imul(
          (state + 1) ^ Math.imul(tr.target + 2, 0x9e3779b1),
          0x85ebca6b,
        );
        const first = findCut(tr.start);
        startNext[edge] = startHead[first];
        startHead[first] = edge;
        if (tr.end < MAX_CODE_POINT) {
          const after = findCut(tr.end + 1);
          endNext[edge] = endHead[after];
          endHead[after] = edge;
        }
        edge++;
      }
    }

    targets.fill(-1);
    let runningHash = 0;
    let nonDeadCount = 0;
    for (let index = 0; index + 1 < cutCount; index++) {
      // Ranges are disjoint. End the previous edge before starting an
      // adjacent one at the same boundary.
      for (let e = endHead[index]; e >= 0; e = endNext[e]) {
        runningHash = (runningHash - edgeHash[e]) | 0;
        targets[source[e]] = -1;
        nonDeadCount--;
      }
      for (let e = startHead[index]; e >= 0; e = startNext[e]) {
        runningHash = (runningHash + edgeHash[e]) | 0;
        targets[source[e]] = target[e];
        nonDeadCount++;
      }

      const start = usedBoundaries[index];
      const end = usedBoundaries[index + 1] - 1;
      if (start > end) continue;
      const uhash = (runningHash ^ Math.imul(nonDeadCount, 0x27d4eb2d)) >>> 0;
      record(start, end, uhash, nonDeadCount);
    }
  } else {
    const transitionIndexByState = new Uint32Array(stateCount);

    for (let index = 0; index + 1 < cutCount; index++) {
      const start = usedBoundaries[index];
      const end = usedBoundaries[index + 1] - 1;
      if (start > end) continue;
      let hash = 2166136261;
      let nonDeadCount = 0;
      for (let stateIndex = 0; stateIndex < stateCount; stateIndex++) {
        const transitions = rows[stateIndex];
        let t = transitionIndexByState[stateIndex];
        while (t < transitions.length && transitions[t].end < start) t++;
        transitionIndexByState[stateIndex] = t;
        let target = -1;
        if (t < transitions.length && transitions[t].start <= start) {
          target = transitions[t].target;
          nonDeadCount++;
        }
        targets[stateIndex] = target;
        hash = Math.imul(hash ^ (target + 2), 16777619);
      }
      const uhash = hash >>> 0;
      record(start, end, uhash, nonDeadCount);
    }
  }
  return { classCount, asciiClasses, aboveAsciiRanges };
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

function acceptingSignature(state: DfaState): string {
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

export function buildLiteralDfa(
  value: string,
  limits: RegexCompilerLimits = {},
): Dfa {
  const codePoints: number[] = [];
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) {
      break;
    }
    codePoints.push(codePoint);
    if (codePoint > 0xffff) {
      index += 2;
    } else {
      index += 1;
    }
  }
  const count = codePoints.length;
  let nfaStateCount = 2;
  if (count > 0) {
    nfaStateCount = count * 2;
  }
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
  for (let i = 0; i < count; i++) {
    const cp = codePoints[i];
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

function collectAlphabetSegments(nfa: Nfa): CharRange[] {
  let rawCount = 2;
  for (let s = 0; s < nfa.states.length; s++) {
    const transitions = nfa.states[s].transitions;
    for (let t = 0; t < transitions.length; t++) {
      rawCount += transitions[t].ranges.length * 2;
    }
  }
  const raw = new Int32Array(rawCount);
  raw[0] = 0;
  raw[1] = MAX_CODE_POINT + 1;
  let cursor = 2;
  for (let s = 0; s < nfa.states.length; s++) {
    const transitions = nfa.states[s].transitions;
    for (let t = 0; t < transitions.length; t++) {
      const ranges = transitions[t].ranges;
      for (let r = 0; r < ranges.length; r++) {
        const range = ranges[r];
        raw[cursor] = range.start;
        cursor++;
        if (range.end < MAX_CODE_POINT) {
          raw[cursor] = range.end + 1;
          cursor++;
        }
      }
    }
  }
  const used = raw.subarray(0, cursor);
  used.sort();
  let cutCount = 0;
  for (let i = 0; i < cursor; i++) {
    const value = used[i];
    if (cutCount === 0 || used[cutCount - 1] !== value) {
      used[cutCount] = value;
      cutCount++;
    }
  }
  const segments: CharRange[] = [];
  for (let index = 0; index + 1 < cutCount; index++) {
    const start = used[index];
    const end = used[index + 1] - 1;
    if (start <= end) {
      segments.push({ start, end });
    }
  }
  return segments;
}
