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

  // Seed start state from epsilon closure of nfa.start.
  ensureEpsClosure(nfa.start);
  const startEpsStart = epsStart[nfa.start];
  const startEpsEnd = epsEnd[nfa.start];
  for (let p = startEpsStart; p < startEpsEnd; p++) {
    const s = epsData[p];
    const w = s >>> 5;
    const prev = workBits[w];
    if (prev === 0) {
      touchedWords[touchedWordCount] = w;
      touchedWordCount++;
    }
    workBits[w] = prev | (1 << (s & 31));
  }
  const start = addStateFromTouchedWords();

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
          const singleNfaTarget = nfaTransition.target;
          let target = singleTargetDfaCache[singleNfaTarget];
          if (target < 0) {
            ensureEpsClosure(singleNfaTarget);
            const eStart = epsStart[singleNfaTarget];
            const eEnd = epsEnd[singleNfaTarget];
            for (let p = eStart; p < eEnd; p++) {
              const s = epsData[p];
              const w = s >>> 5;
              const prev = workBits[w];
              if (prev === 0) {
                touchedWords[touchedWordCount] = w;
                touchedWordCount++;
              }
              workBits[w] = prev | (1 << (s & 31));
            }
            target = addStateFromTouchedWords();
            singleTargetDfaCache[singleNfaTarget] = target;
          }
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
          states[dfaState.id] = { ...dfaState, transitions };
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
        const singleNfaTarget = edgeTarget[edge];
        const cached = singleTargetDfaCache[singleNfaTarget];
        if (cached >= 0) {
          target = cached;
        } else {
          ensureEpsClosure(singleNfaTarget);
          const eStart = epsStart[singleNfaTarget];
          const eEnd = epsEnd[singleNfaTarget];
          for (let p = eStart; p < eEnd; p++) {
            const s = epsData[p];
            const w = s >>> 5;
            const prev = workBits[w];
            if (prev === 0) {
              touchedWords[touchedWordCount] = w;
              touchedWordCount++;
            }
            workBits[w] = prev | (1 << (s & 31));
          }
          target = addStateFromTouchedWords();
          singleTargetDfaCache[singleNfaTarget] = target;
        }
      } else {
        while (edge >= 0) {
          const nfaTarget = edgeTarget[edge];
          ensureEpsClosure(nfaTarget);
          const eStart = epsStart[nfaTarget];
          const eEnd = epsEnd[nfaTarget];
          for (let p = eStart; p < eEnd; p++) {
            const s = epsData[p];
            const w = s >>> 5;
            const prev = workBits[w];
            if (prev === 0) {
              touchedWords[touchedWordCount] = w;
              touchedWordCount++;
            }
            workBits[w] = prev | (1 << (s & 31));
          }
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
    states[dfaState.id] = { ...dfaState, transitions };
  }

  return { start, states, alphabet: computeDfaAlphabet(states) };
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

  const classCount = dfa.alphabet.classCount;
  const representatives = alphabetRepresentatives(dfa.alphabet);
  // Sort representative code points once so each state's ordered transitions
  // are swept once instead of once per class.
  const classOrder = new Int32Array(classCount);
  for (let c = 0; c < classCount; c++) {
    classOrder[c] = c;
  }
  classOrder.sort((left, right) =>
    representatives[left] - representatives[right]
  );
  const sortedReps = new Int32Array(classCount);
  for (let i = 0; i < classCount; i++) {
    sortedReps[i] = representatives[classOrder[i]];
  }

  const transFlat = new Int32Array(stateCount * classCount);
  transFlat.fill(-1);
  for (let stateId = 0; stateId < stateCount; stateId++) {
    const state = dfa.states[stateId];
    const rowBase = stateId * classCount;
    const transitions = state.transitions;
    let ordered = true;
    let previousEnd = -1;
    for (let t = 0; t < transitions.length; t++) {
      if (transitions[t].start <= previousEnd) {
        ordered = false;
        break;
      }
      previousEnd = transitions[t].end;
    }
    if (!ordered) {
      for (let c = 0; c < classCount; c++) {
        transFlat[rowBase + c] = transitionTargetAt(state, representatives[c]);
      }
      continue;
    }
    let tIndex = 0;
    for (let i = 0; i < classCount; i++) {
      const codePoint = sortedReps[i];
      while (
        tIndex < transitions.length && transitions[tIndex].end < codePoint
      ) {
        tIndex++;
      }
      if (
        tIndex < transitions.length && transitions[tIndex].start <= codePoint
      ) {
        transFlat[rowBase + classOrder[i]] = transitions[tIndex].target;
      }
    }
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
    nextPartitionCounts.fill(0, 0, stateCount);

    for (let stateId = 0; stateId < stateCount; stateId++) {
      const oldPart = partitionByState[stateId];
      if (partitionCounts[oldPart] === 1) {
        nextPartitionByState[stateId] = nextCount;
        nextPartitionCounts[nextCount] = 1;
        nextCount++;
        continue;
      }
      const rowBase = stateId * classCount;
      let hash = Math.imul(oldPart ^ 2166136261, 16777619);
      for (let c = 0; c < classCount; c++) {
        const target = transFlat[rowBase + c];
        let targetPart = -1;
        if (target >= 0) {
          targetPart = partitionByState[target];
        }
        hash = Math.imul(hash ^ (targetPart + 2), 16777619);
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
        const otherBase = otherState * classCount;
        let equal = true;
        for (let c = 0; c < classCount; c++) {
          const leftTarget = transFlat[rowBase + c];
          const rightTarget = transFlat[otherBase + c];
          let leftPart = -1;
          if (leftTarget >= 0) {
            leftPart = partitionByState[leftTarget];
          }
          let rightPart = -1;
          if (rightTarget >= 0) {
            rightPart = partitionByState[rightTarget];
          }
          if (leftPart !== rightPart) {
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

  return {
    start: partitionByState[dfa.start],
    states,
    alphabet: computeDfaAlphabet(states),
  };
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
  let rawBoundaryCount = 3;
  let totalTransitions = 0;
  for (let s = 0; s < stateCount; s++) {
    const len = states[s].transitions.length;
    totalTransitions += len;
    rawBoundaryCount += len * 2;
  }
  const rawBoundaries = new Int32Array(rawBoundaryCount);
  rawBoundaries[0] = 0;
  rawBoundaries[1] = ASCII_CLASS_LIMIT;
  rawBoundaries[2] = MAX_CODE_POINT + 1;
  let boundaryCursor = 3;
  const orderedTransitionsByState = new Uint8Array(stateCount);
  let allOrdered = true;
  for (let s = 0; s < stateCount; s++) {
    const state = states[s];
    const transitions = state.transitions;
    let previousEnd = -1;
    let ordered = 1;
    for (let t = 0; t < transitions.length; t++) {
      const transition = transitions[t];
      if (transition.start < 0 || transition.end > MAX_CODE_POINT) {
        throw new Error(
          `DFA transition range [${transition.start}, ${transition.end}] is outside the code point space.`,
        );
      }
      if (transition.start > transition.end) {
        throw new Error(
          `DFA transition range [${transition.start}, ${transition.end}] is inverted.`,
        );
      }
      if (transition.start <= previousEnd) {
        ordered = 0;
        allOrdered = false;
      }
      previousEnd = transition.end;
      rawBoundaries[boundaryCursor] = transition.start;
      boundaryCursor++;
      if (transition.end < MAX_CODE_POINT) {
        rawBoundaries[boundaryCursor] = transition.end + 1;
        boundaryCursor++;
      }
    }
    orderedTransitionsByState[s] = ordered;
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

  // The target vector across every state is the class identity. Segments are
  // visited in ascending order, so class ids are assigned in order of first
  // appearance and are therefore stable for a given DFA.
  const maxSegments = Math.max(1, cutCount - 1);
  const segStarts = new Int32Array(maxSegments);
  const segEnds = new Int32Array(maxSegments);
  const segClassIds = new Int32Array(maxSegments);
  let segmentCount = 0;

  let classCapacity = Math.min(maxSegments, 64);
  if (classCapacity < 8) {
    classCapacity = 8;
  }
  let classVectors = new Int32Array(classCapacity * stateCount);
  let classHashes = new Uint32Array(classCapacity);
  let classNonDead = new Int32Array(classCapacity);
  let classNext = new Int32Array(classCapacity);
  let bucketCount = 16;
  while (bucketCount < classCapacity * 2) {
    bucketCount *= 2;
  }
  let bucketMask = bucketCount - 1;
  let bucketHead = new Int32Array(bucketCount);
  bucketHead.fill(-1);
  let classCount = 0;

  const targets = new Int32Array(stateCount);

  if (allOrdered && stateCount > 8) {
    // Sweep-line delta update over cut boundaries: O(totalTransitions) updates
    // instead of O(cutCount * stateCount) full-state scans.
    const asciiCut = new Int32Array(ASCII_CLASS_LIMIT + 1);
    asciiCut.fill(-1);
    for (let i = 0; i < cutCount; i++) {
      const cp = usedBoundaries[i];
      if (cp <= ASCII_CLASS_LIMIT) {
        asciiCut[cp] = i;
      } else {
        break;
      }
    }
    const findCut = (cp: number): number => {
      if (cp <= ASCII_CLASS_LIMIT) {
        return asciiCut[cp];
      }
      let lo = 0;
      let hi = cutCount - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = usedBoundaries[mid];
        if (v === cp) {
          return mid;
        }
        if (v < cp) {
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return -1;
    };

    const startHead = new Int32Array(cutCount);
    startHead.fill(-1);
    const endHead = new Int32Array(cutCount);
    endHead.fill(-1);
    const startState = new Int32Array(totalTransitions);
    const startTarget = new Int32Array(totalTransitions);
    const startNext = new Int32Array(totalTransitions);
    const endState = new Int32Array(totalTransitions);
    const endNext = new Int32Array(totalTransitions);
    let sCursor = 0;
    let eCursor = 0;
    for (let s = 0; s < stateCount; s++) {
      const transitions = states[s].transitions;
      for (let t = 0; t < transitions.length; t++) {
        const tr = transitions[t];
        const sc = findCut(tr.start);
        startState[sCursor] = s;
        startTarget[sCursor] = tr.target;
        startNext[sCursor] = startHead[sc];
        startHead[sc] = sCursor;
        sCursor++;
        if (tr.end < MAX_CODE_POINT) {
          const ec = findCut(tr.end + 1);
          endState[eCursor] = s;
          endNext[eCursor] = endHead[ec];
          endHead[ec] = eCursor;
          eCursor++;
        }
      }
    }

    targets.fill(-1);
    let runningHash = 0;
    let nonDeadCount = 0;
    for (let index = 0; index + 1 < cutCount; index++) {
      for (let e = endHead[index]; e >= 0; e = endNext[e]) {
        const s = endState[e];
        const oldTarget = targets[s];
        if (oldTarget >= 0) {
          const oldMix = Math.imul(
            (s + 1) ^ Math.imul(oldTarget + 2, 0x9e3779b1),
            0x85ebca6b,
          );
          runningHash = (runningHash - oldMix) | 0;
          targets[s] = -1;
          nonDeadCount--;
        }
      }
      for (let st = startHead[index]; st >= 0; st = startNext[st]) {
        const s = startState[st];
        const newTarget = startTarget[st];
        const oldTarget = targets[s];
        if (oldTarget >= 0) {
          const oldMix = Math.imul(
            (s + 1) ^ Math.imul(oldTarget + 2, 0x9e3779b1),
            0x85ebca6b,
          );
          runningHash = (runningHash - oldMix) | 0;
        } else {
          nonDeadCount++;
        }
        const newMix = Math.imul(
          (s + 1) ^ Math.imul(newTarget + 2, 0x9e3779b1),
          0x85ebca6b,
        );
        runningHash = (runningHash + newMix) | 0;
        targets[s] = newTarget;
      }

      const start = usedBoundaries[index];
      const end = usedBoundaries[index + 1] - 1;
      if (start > end) continue;
      const uhash = (runningHash ^ Math.imul(nonDeadCount, 0x27d4eb2d)) >>> 0;
      let bucket = uhash & bucketMask;
      let matched = -1;
      for (let cid = bucketHead[bucket]; cid >= 0; cid = classNext[cid]) {
        if (
          classHashes[cid] !== uhash || classNonDead[cid] !== nonDeadCount
        ) {
          continue;
        }
        const vecBase = cid * stateCount;
        let equal = true;
        for (let s = 0; s < stateCount; s++) {
          if (classVectors[vecBase + s] !== targets[s]) {
            equal = false;
            break;
          }
        }
        if (equal) {
          matched = cid;
          break;
        }
      }
      if (matched < 0) {
        matched = classCount;
        if (matched >= classCapacity) {
          const nextCapacity = classCapacity * 2;
          const nextVectors = new Int32Array(nextCapacity * stateCount);
          nextVectors.set(classVectors, 0);
          classVectors = nextVectors;
          const nextHashes = new Uint32Array(nextCapacity);
          nextHashes.set(classHashes, 0);
          classHashes = nextHashes;
          const nextNonDead = new Int32Array(nextCapacity);
          nextNonDead.set(classNonDead, 0);
          classNonDead = nextNonDead;
          const nextLinks = new Int32Array(nextCapacity);
          nextLinks.set(classNext, 0);
          classNext = nextLinks;
          classCapacity = nextCapacity;
          if (classCapacity > bucketCount) {
            bucketCount *= 2;
            bucketMask = bucketCount - 1;
            bucketHead = new Int32Array(bucketCount);
            bucketHead.fill(-1);
            for (let c = 0; c < classCount; c++) {
              const b = classHashes[c] & bucketMask;
              classNext[c] = bucketHead[b];
              bucketHead[b] = c;
            }
            bucket = uhash & bucketMask;
          }
        }
        classVectors.set(targets, matched * stateCount);
        classHashes[matched] = uhash;
        classNonDead[matched] = nonDeadCount;
        classNext[matched] = bucketHead[bucket];
        bucketHead[bucket] = matched;
        classCount++;
      }
      segStarts[segmentCount] = start;
      segEnds[segmentCount] = end;
      segClassIds[segmentCount] = matched;
      segmentCount++;
    }
  } else {
    const transitionIndexByState = new Uint32Array(stateCount);

    for (let index = 0; index + 1 < cutCount; index++) {
      const start = usedBoundaries[index];
      const end = usedBoundaries[index + 1] - 1;
      if (start > end) continue;
      let hash = 2166136261;
      for (let stateIndex = 0; stateIndex < stateCount; stateIndex++) {
        const state = states[stateIndex];
        let target = -1;
        if (orderedTransitionsByState[stateIndex] === 0) {
          target = transitionTargetAt(state, start);
        } else {
          const transitions = state.transitions;
          let transitionIndex = transitionIndexByState[stateIndex];
          let transition = transitions[transitionIndex];
          while (transition !== undefined && transition.end < start) {
            transitionIndex++;
            transition = transitions[transitionIndex];
          }
          transitionIndexByState[stateIndex] = transitionIndex;
          if (transition !== undefined && transition.start <= start) {
            target = transition.target;
          }
        }
        targets[stateIndex] = target;
        hash = Math.imul(hash ^ (target + 2), 16777619);
      }
      const uhash = hash >>> 0;
      let bucket = uhash & bucketMask;
      let matched = -1;
      for (let cid = bucketHead[bucket]; cid >= 0; cid = classNext[cid]) {
        if (classHashes[cid] !== uhash) {
          continue;
        }
        const vecBase = cid * stateCount;
        let equal = true;
        for (let s = 0; s < stateCount; s++) {
          if (classVectors[vecBase + s] !== targets[s]) {
            equal = false;
            break;
          }
        }
        if (equal) {
          matched = cid;
          break;
        }
      }
      if (matched < 0) {
        matched = classCount;
        if (matched >= classCapacity) {
          const nextCapacity = classCapacity * 2;
          const nextVectors = new Int32Array(nextCapacity * stateCount);
          nextVectors.set(classVectors, 0);
          classVectors = nextVectors;
          const nextHashes = new Uint32Array(nextCapacity);
          nextHashes.set(classHashes, 0);
          classHashes = nextHashes;
          const nextLinks = new Int32Array(nextCapacity);
          nextLinks.set(classNext, 0);
          classNext = nextLinks;
          classCapacity = nextCapacity;
          if (classCapacity > bucketCount) {
            bucketCount *= 2;
            bucketMask = bucketCount - 1;
            bucketHead = new Int32Array(bucketCount);
            bucketHead.fill(-1);
            for (let c = 0; c < classCount; c++) {
              const b = classHashes[c] & bucketMask;
              classNext[c] = bucketHead[b];
              bucketHead[b] = c;
            }
            bucket = uhash & bucketMask;
          }
        }
        classVectors.set(targets, matched * stateCount);
        classHashes[matched] = uhash;
        classNext[matched] = bucketHead[bucket];
        bucketHead[bucket] = matched;
        classCount++;
      }
      segStarts[segmentCount] = start;
      segEnds[segmentCount] = end;
      segClassIds[segmentCount] = matched;
      segmentCount++;
    }
  }
  if (classCount === 0) {
    throw new Error("DFA alphabet partition produced zero classes.");
  }

  const asciiClasses = new Array<number>(ASCII_CLASS_LIMIT).fill(-1);
  for (let index = 0; index < segmentCount; index++) {
    const start = segStarts[index];
    if (start >= ASCII_CLASS_LIMIT) break;
    const end = Math.min(segEnds[index], ASCII_CLASS_LIMIT - 1);
    const classId = segClassIds[index];
    for (let codePoint = start; codePoint <= end; codePoint++) {
      asciiClasses[codePoint] = classId;
    }
  }
  for (let codePoint = 0; codePoint < ASCII_CLASS_LIMIT; codePoint++) {
    if (asciiClasses[codePoint] < 0) {
      throw new Error(
        `DFA alphabet ASCII table has a hole at code point ${codePoint}.`,
      );
    }
  }

  const aboveAsciiRanges: DfaClassRange[] = [];
  for (let index = 0; index < segmentCount; index++) {
    const segEnd = segEnds[index];
    if (segEnd < ASCII_CLASS_LIMIT) continue;
    const start = Math.max(segStarts[index], ASCII_CLASS_LIMIT);
    const classId = segClassIds[index];
    const previous = aboveAsciiRanges[aboveAsciiRanges.length - 1];
    if (
      previous !== undefined && previous.classId === classId &&
      previous.end + 1 === start
    ) {
      previous.end = segEnd;
      continue;
    }
    aboveAsciiRanges.push({ start, end: segEnd, classId });
  }
  if (aboveAsciiRanges.length === 0) {
    throw new Error("DFA alphabet range list above ASCII is empty.");
  }
  return { classCount, asciiClasses, aboveAsciiRanges };
}

function transitionTargetAt(state: DfaState, codePoint: number): number {
  for (const transition of state.transitions) {
    if (transition.start <= codePoint && codePoint <= transition.end) {
      return transition.target;
    }
  }
  return -1;
}

function alphabetRepresentatives(alphabet: DfaAlphabet): number[] {
  const representatives = new Array<number>(alphabet.classCount).fill(-1);
  for (
    let codePoint = 0;
    codePoint < alphabet.asciiClasses.length;
    codePoint += 1
  ) {
    const classId = alphabet.asciiClasses[codePoint];
    if (representatives[classId] < 0) {
      representatives[classId] = codePoint;
    }
  }
  for (const range of alphabet.aboveAsciiRanges) {
    if (representatives[range.classId] < 0) {
      representatives[range.classId] = range.start;
    }
  }
  for (let classId = 0; classId < representatives.length; classId += 1) {
    if (representatives[classId] < 0) {
      throw new Error(`DFA alphabet class ${classId} has no representative.`);
    }
  }
  return representatives;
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

  // Every distinct code point in a literal has a unique transition vector,
  // while all other code points share a single dead class. Assign class ids in
  // ascending code point order to match computeDfaAlphabet identically.
  const sortedCps = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    sortedCps[i] = codePoints[i];
  }
  if (count > 1) {
    if (count <= 24) {
      for (let i = 1; i < count; i++) {
        const key = sortedCps[i];
        let j = i - 1;
        while (j >= 0 && sortedCps[j] > key) {
          sortedCps[j + 1] = sortedCps[j];
          j--;
        }
        sortedCps[j + 1] = key;
      }
    } else {
      sortedCps.sort();
    }
  }
  let uniqueCount = 0;
  for (let i = 0; i < count; i++) {
    const cp = sortedCps[i];
    if (uniqueCount === 0 || sortedCps[uniqueCount - 1] !== cp) {
      sortedCps[uniqueCount] = cp;
      uniqueCount++;
    }
  }
  const uniqueClassIds = new Int32Array(uniqueCount);
  let nextClassId = 0;
  let deadClassId = -1;
  let cursor = 0;
  for (let i = 0; i < uniqueCount; i++) {
    const cp = sortedCps[i];
    if (cursor < cp && deadClassId < 0) {
      deadClassId = nextClassId;
      nextClassId++;
    }
    uniqueClassIds[i] = nextClassId;
    nextClassId++;
    cursor = cp + 1;
  }
  if (cursor <= MAX_CODE_POINT && deadClassId < 0) {
    deadClassId = nextClassId;
    nextClassId++;
  }
  const asciiClasses = new Array<number>(ASCII_CLASS_LIMIT).fill(deadClassId);
  let firstAboveAscii = uniqueCount;
  for (let i = 0; i < uniqueCount; i++) {
    const cp = sortedCps[i];
    if (cp >= ASCII_CLASS_LIMIT) {
      firstAboveAscii = i;
      break;
    }
    asciiClasses[cp] = uniqueClassIds[i];
  }
  const aboveAsciiRanges: DfaClassRange[] = [];
  let rangeCursor = ASCII_CLASS_LIMIT;
  for (let i = firstAboveAscii; i < uniqueCount; i++) {
    const cp = sortedCps[i];
    if (rangeCursor < cp) {
      aboveAsciiRanges.push({
        start: rangeCursor,
        end: cp - 1,
        classId: deadClassId,
      });
    }
    aboveAsciiRanges.push({ start: cp, end: cp, classId: uniqueClassIds[i] });
    rangeCursor = cp + 1;
  }
  if (rangeCursor <= MAX_CODE_POINT) {
    aboveAsciiRanges.push({
      start: rangeCursor,
      end: MAX_CODE_POINT,
      classId: deadClassId,
    });
  }
  return {
    start: 0,
    states,
    alphabet: {
      classCount: nextClassId,
      asciiClasses,
      aboveAsciiRanges,
    },
  };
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
