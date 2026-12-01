import type { Dfa, DfaTransition } from "./dfa.ts";
import type { RegexCompilerLimits } from "./limits.ts";
import { RegexResourceLimitError } from "./limits.ts";

export interface DfaIntersectionWitness {
  text: string;
  leftState: number;
  rightState: number;
}

export interface DfaDifferenceWitness {
  text: string;
  leftState: number;
  rightStates: readonly (number | null)[];
}

export function dfaMatchesLiteral(
  dfa: Dfa,
  literal: string,
  limits: RegexCompilerLimits = {},
): string | null {
  const limit = limits.overlapProductStateLimit;
  let stateId = dfa.start;
  let visited = 0;
  for (let index = 0; index < literal.length;) {
    if (limit !== undefined && visited >= limit) {
      throw new RegexResourceLimitError(
        "REGEX_OVERLAP_WORK_LIMIT",
        `Regex overlap product-state limit exceeded (${limit}).`,
        limit,
      );
    }
    visited++;
    const codePoint = literal.codePointAt(index);
    if (codePoint === undefined) {
      break;
    }
    if (codePoint > 0xffff) {
      index += 2;
    } else {
      index += 1;
    }
    const target = transitionTarget(dfa.states[stateId].transitions, codePoint);
    if (target === null) {
      return null;
    }
    stateId = target;
  }
  if (limit !== undefined && visited >= limit) {
    throw new RegexResourceLimitError(
      "REGEX_OVERLAP_WORK_LIMIT",
      `Regex overlap product-state limit exceeded (${limit}).`,
      limit,
    );
  }
  if (dfa.states[stateId].accepts.length > 0) {
    return literal;
  }
  return null;
}

export function dfaIntersectionWitness(
  left: Dfa,
  right: Dfa,
  limits: RegexCompilerLimits = {},
): DfaIntersectionWitness | null {
  const leftStates = left.states;
  const rightStates = right.states;
  const leftCount = leftStates.length;
  const rightCount = rightStates.length;
  const limit = limits.overlapProductStateLimit;

  const totalPairs = leftCount * rightCount;
  let denseVisited: Uint8Array | undefined;
  let sparseVisited: Set<number> | undefined;
  if (totalPairs <= 8192) {
    denseVisited = new Uint8Array(totalPairs);
  } else {
    sparseVisited = new Set<number>();
  }
  let visitedCount = 0;

  const leftOrdered = new Uint8Array(leftCount);
  const rightOrdered = new Uint8Array(rightCount);

  const qLeft: number[] = [left.start];
  const qRight: number[] = [right.start];
  const qParent: number[] = [-1];
  const qCp: number[] = [-1];
  let depthEnd = 1;
  let witnessInCurrentDepth = false;
  let witnessInNextDepth = false;

  for (let index = 0; index < qLeft.length; index++) {
    if (index === depthEnd) {
      depthEnd = qLeft.length;
      witnessInCurrentDepth = witnessInNextDepth;
      witnessInNextDepth = false;
    }
    const leftId = qLeft[index];
    const rightId = qRight[index];
    const pairKey = leftId * rightCount + rightId;
    if (denseVisited !== undefined) {
      if (denseVisited[pairKey] !== 0) {
        continue;
      }
      if (limit !== undefined && visitedCount >= limit) {
        throw new RegexResourceLimitError(
          "REGEX_OVERLAP_WORK_LIMIT",
          `Regex overlap product-state limit exceeded (${limit}).`,
          limit,
        );
      }
      denseVisited[pairKey] = 1;
      visitedCount++;
    } else {
      if (sparseVisited!.has(pairKey)) {
        continue;
      }
      if (limit !== undefined && visitedCount >= limit) {
        throw new RegexResourceLimitError(
          "REGEX_OVERLAP_WORK_LIMIT",
          `Regex overlap product-state limit exceeded (${limit}).`,
          limit,
        );
      }
      sparseVisited!.add(pairKey);
      visitedCount++;
    }

    const leftState = leftStates[leftId];
    const rightState = rightStates[rightId];
    if (leftState.accepts.length > 0 && rightState.accepts.length > 0) {
      return {
        text: reconstructWitness(qParent, qCp, index),
        leftState: leftId,
        rightState: rightId,
      };
    }

    if (witnessInCurrentDepth || witnessInNextDepth) {
      continue;
    }

    const leftTransitions = leftState.transitions;
    const rightTransitions = rightState.transitions;
    if (leftTransitions.length === 0 || rightTransitions.length === 0) {
      continue;
    }

    let lOrd = leftOrdered[leftId];
    if (lOrd === 0) {
      if (hasOrderedDisjointTransitions(leftTransitions)) {
        lOrd = 1;
      } else {
        lOrd = 2;
      }
      leftOrdered[leftId] = lOrd;
    }
    let rOrd = rightOrdered[rightId];
    if (rOrd === 0) {
      if (hasOrderedDisjointTransitions(rightTransitions)) {
        rOrd = 1;
      } else {
        rOrd = 2;
      }
      rightOrdered[rightId] = rOrd;
    }

    if (lOrd === 1 && rOrd === 1) {
      let leftIndex = 0;
      let rightIndex = 0;
      while (
        leftIndex < leftTransitions.length &&
        rightIndex < rightTransitions.length
      ) {
        const leftTransition = leftTransitions[leftIndex];
        const rightTransition = rightTransitions[rightIndex];
        let start = leftTransition.start;
        if (rightTransition.start > start) {
          start = rightTransition.start;
        }
        let end = leftTransition.end;
        if (rightTransition.end < end) {
          end = rightTransition.end;
        }
        if (start <= end) {
          const lt = leftTransition.target;
          const rt = rightTransition.target;
          qLeft.push(lt);
          qRight.push(rt);
          qParent.push(index);
          qCp.push(start);
          if (
            leftStates[lt].accepts.length > 0 &&
            rightStates[rt].accepts.length > 0
          ) {
            witnessInNextDepth = true;
            break;
          }
        }
        if (leftTransition.end <= rightTransition.end) {
          leftIndex++;
        }
        if (rightTransition.end <= leftTransition.end) {
          rightIndex++;
        }
      }
    } else {
      const transitions = overlappingUnorderedTransitions(
        leftTransitions,
        rightTransitions,
      );
      for (let t = 0; t < transitions.length; t++) {
        const transition = transitions[t];
        const lt = transition.leftTarget;
        const rt = transition.rightTarget;
        qLeft.push(lt);
        qRight.push(rt);
        qParent.push(index);
        qCp.push(transition.codePoint);
        if (
          leftStates[lt].accepts.length > 0 &&
          rightStates[rt].accepts.length > 0
        ) {
          witnessInNextDepth = true;
          break;
        }
      }
    }
  }
  return null;
}

export function dfaDifferenceWitness(
  left: Dfa,
  right: readonly Dfa[],
  limits: RegexCompilerLimits = {},
): DfaDifferenceWitness | null {
  const leftStates = left.states;
  const rightCount = right.length;
  const limit = limits.overlapProductStateLimit;

  const leftOrdered = new Uint8Array(leftStates.length);
  const rightOrderedByDfa: Uint8Array[] = new Array<Uint8Array>(rightCount);
  for (let i = 0; i < rightCount; i++) {
    rightOrderedByDfa[i] = new Uint8Array(right[i].states.length);
  }

  let poolCapacity = Math.max(64, rightCount * 4);
  let poolRightIdx = new Int32Array(poolCapacity);
  let poolRightState = new Int32Array(poolCapacity);
  let poolCursor = 0;

  for (let i = 0; i < rightCount; i++) {
    poolRightIdx[poolCursor] = i;
    poolRightState[poolCursor] = right[i].start;
    poolCursor++;
  }

  const qLeft: number[] = [left.start];
  const qLiveStart: number[] = [0];
  const qLiveLen: number[] = [rightCount];
  const qParent: number[] = [-1];
  const qCp: number[] = [-1];

  let bucketCount = 64;
  let bucketMask = bucketCount - 1;
  let bucketHead = new Int32Array(bucketCount);
  bucketHead.fill(-1);

  let visitedCapacity = 64;
  let visitedQueueIdx = new Int32Array(visitedCapacity);
  let visitedHash = new Uint32Array(visitedCapacity);
  let visitedNext = new Int32Array(visitedCapacity);
  let visitedCount = 0;

  const rPtr = new Int32Array(rightCount);
  const nextTargets = new Int32Array(rightCount);
  const activeTransitions: (readonly DfaTransition[])[] = new Array<
    readonly DfaTransition[]
  >(rightCount);

  let depthEnd = 1;
  let witnessInCurrentDepth = false;
  let witnessInNextDepth = false;

  for (let index = 0; index < qLeft.length; index++) {
    if (index === depthEnd) {
      depthEnd = qLeft.length;
      witnessInCurrentDepth = witnessInNextDepth;
      witnessInNextDepth = false;
    }

    const leftId = qLeft[index];
    const liveStart = qLiveStart[index];
    const liveLen = qLiveLen[index];

    let hash = Math.imul((leftId + 1) ^ 2166136261, 16777619);
    hash = Math.imul(hash ^ liveLen, 16777619);
    for (let k = 0; k < liveLen; k++) {
      const p = liveStart + k;
      hash = Math.imul(hash ^ (poolRightIdx[p] + 1), 16777619);
      hash = Math.imul(hash ^ (poolRightState[p] + 1), 16777619);
    }
    const uhash = hash >>> 0;
    let bucket = uhash & bucketMask;
    let seen = false;
    for (let v = bucketHead[bucket]; v >= 0; v = visitedNext[v]) {
      if (visitedHash[v] !== uhash) {
        continue;
      }
      const otherIdx = visitedQueueIdx[v];
      if (qLeft[otherIdx] !== leftId || qLiveLen[otherIdx] !== liveLen) {
        continue;
      }
      const otherStart = qLiveStart[otherIdx];
      let equal = true;
      for (let k = 0; k < liveLen; k++) {
        if (
          poolRightIdx[otherStart + k] !== poolRightIdx[liveStart + k] ||
          poolRightState[otherStart + k] !== poolRightState[liveStart + k]
        ) {
          equal = false;
          break;
        }
      }
      if (equal) {
        seen = true;
        break;
      }
    }
    if (seen) {
      continue;
    }

    if (limit !== undefined && visitedCount >= limit) {
      throw new RegexResourceLimitError(
        "REGEX_OVERLAP_WORK_LIMIT",
        `Regex overlap product-state limit exceeded (${limit}).`,
        limit,
      );
    }

    if (visitedCount >= visitedCapacity) {
      const nextCap = visitedCapacity * 2;
      const nextQIdx = new Int32Array(nextCap);
      nextQIdx.set(visitedQueueIdx, 0);
      visitedQueueIdx = nextQIdx;
      const nextHash = new Uint32Array(nextCap);
      nextHash.set(visitedHash, 0);
      visitedHash = nextHash;
      const nextLinks = new Int32Array(nextCap);
      nextLinks.set(visitedNext, 0);
      visitedNext = nextLinks;
      visitedCapacity = nextCap;
      if (visitedCapacity > bucketCount) {
        bucketCount *= 2;
        bucketMask = bucketCount - 1;
        bucketHead = new Int32Array(bucketCount);
        bucketHead.fill(-1);
        for (let v = 0; v < visitedCount; v++) {
          const b = visitedHash[v] & bucketMask;
          visitedNext[v] = bucketHead[b];
          bucketHead[b] = v;
        }
        bucket = uhash & bucketMask;
      }
    }
    visitedQueueIdx[visitedCount] = index;
    visitedHash[visitedCount] = uhash;
    visitedNext[visitedCount] = bucketHead[bucket];
    bucketHead[bucket] = visitedCount;
    visitedCount++;

    const leftState = leftStates[leftId];
    let anyRightAccepts = false;
    for (let k = 0; k < liveLen; k++) {
      const rIdx = poolRightIdx[liveStart + k];
      const rStateId = poolRightState[liveStart + k];
      if (right[rIdx].states[rStateId].accepts.length > 0) {
        anyRightAccepts = true;
        break;
      }
    }
    if (leftState.accepts.length > 0 && !anyRightAccepts) {
      const rightStatesOut = new Array<number | null>(rightCount).fill(null);
      for (let k = 0; k < liveLen; k++) {
        rightStatesOut[poolRightIdx[liveStart + k]] =
          poolRightState[liveStart + k];
      }
      return {
        text: reconstructWitness(qParent, qCp, index),
        leftState: leftId,
        rightStates: rightStatesOut,
      };
    }

    if (witnessInCurrentDepth || witnessInNextDepth) {
      continue;
    }

    const leftTransitions = leftState.transitions;
    if (leftTransitions.length === 0) {
      continue;
    }

    let allOrdered = true;
    let lOrd = leftOrdered[leftId];
    if (lOrd === 0) {
      if (hasOrderedDisjointTransitions(leftTransitions)) {
        lOrd = 1;
      } else {
        lOrd = 2;
      }
      leftOrdered[leftId] = lOrd;
    }
    if (lOrd !== 1) {
      allOrdered = false;
    }
    for (let k = 0; k < liveLen; k++) {
      const rIdx = poolRightIdx[liveStart + k];
      const rStateId = poolRightState[liveStart + k];
      const rTrans = right[rIdx].states[rStateId].transitions;
      activeTransitions[k] = rTrans;
      if (allOrdered) {
        const ordArr = rightOrderedByDfa[rIdx];
        let rOrd = ordArr[rStateId];
        if (rOrd === 0) {
          if (hasOrderedDisjointTransitions(rTrans)) {
            rOrd = 1;
          } else {
            rOrd = 2;
          }
          ordArr[rStateId] = rOrd;
        }
        if (rOrd !== 1) {
          allOrdered = false;
        }
      }
    }

    if (allOrdered) {
      for (let k = 0; k < liveLen; k++) {
        rPtr[k] = 0;
      }
      for (let ltIdx = 0; ltIdx < leftTransitions.length; ltIdx++) {
        const leftTransition = leftTransitions[ltIdx];
        let pos = leftTransition.start;
        const lEnd = leftTransition.end;
        const lTarget = leftTransition.target;
        const lTargetAccepts = leftStates[lTarget].accepts.length > 0;
        while (pos <= lEnd) {
          let segEnd = lEnd;
          let nextLiveCount = 0;
          let childRightAccepts = false;
          for (let k = 0; k < liveLen; k++) {
            const rTrans = activeTransitions[k];
            let p = rPtr[k];
            const rLen = rTrans.length;
            while (p < rLen && rTrans[p].end < pos) {
              p++;
            }
            rPtr[k] = p;
            if (p < rLen) {
              const rt = rTrans[p];
              if (rt.start <= pos) {
                const target = rt.target;
                nextTargets[k] = target;
                nextLiveCount++;
                if (rt.end < segEnd) {
                  segEnd = rt.end;
                }
                if (
                  lTargetAccepts && !childRightAccepts &&
                  right[poolRightIdx[liveStart + k]].states[target].accepts
                      .length > 0
                ) {
                  childRightAccepts = true;
                }
              } else {
                nextTargets[k] = -1;
                const beforeStart = rt.start - 1;
                if (beforeStart < segEnd) {
                  segEnd = beforeStart;
                }
              }
            } else {
              nextTargets[k] = -1;
            }
          }

          if (poolCursor + nextLiveCount > poolCapacity) {
            let nextCap = poolCapacity * 2;
            while (nextCap < poolCursor + nextLiveCount) {
              nextCap *= 2;
            }
            const nextIdx = new Int32Array(nextCap);
            nextIdx.set(poolRightIdx, 0);
            poolRightIdx = nextIdx;
            const nextSt = new Int32Array(nextCap);
            nextSt.set(poolRightState, 0);
            poolRightState = nextSt;
            poolCapacity = nextCap;
          }
          const childStart = poolCursor;
          for (let k = 0; k < liveLen; k++) {
            const t = nextTargets[k];
            if (t >= 0) {
              poolRightIdx[poolCursor] = poolRightIdx[liveStart + k];
              poolRightState[poolCursor] = t;
              poolCursor++;
            }
          }
          qLeft.push(lTarget);
          qLiveStart.push(childStart);
          qLiveLen.push(nextLiveCount);
          qParent.push(index);
          qCp.push(pos);

          if (lTargetAccepts && !childRightAccepts) {
            witnessInNextDepth = true;
            break;
          }
          pos = segEnd + 1;
        }
        if (witnessInNextDepth) {
          break;
        }
      }
    } else {
      const rightTransList: (readonly DfaTransition[])[] = [];
      for (let k = 0; k < liveLen; k++) {
        rightTransList.push(activeTransitions[k]);
      }
      const transitions = differenceTransitions(
        leftTransitions,
        rightTransList,
      );
      for (let t = 0; t < transitions.length; t++) {
        const transition = transitions[t];
        const lTarget = transition.leftTarget;
        const lTargetAccepts = leftStates[lTarget].accepts.length > 0;
        let nextLiveCount = 0;
        let childRightAccepts = false;
        for (let k = 0; k < liveLen; k++) {
          const target = transitionTarget(
            activeTransitions[k],
            transition.codePoint,
          );
          if (target === null) {
            nextTargets[k] = -1;
          } else {
            nextTargets[k] = target;
            nextLiveCount++;
            if (
              lTargetAccepts && !childRightAccepts &&
              right[poolRightIdx[liveStart + k]].states[target].accepts
                  .length > 0
            ) {
              childRightAccepts = true;
            }
          }
        }
        if (poolCursor + nextLiveCount > poolCapacity) {
          let nextCap = poolCapacity * 2;
          while (nextCap < poolCursor + nextLiveCount) {
            nextCap *= 2;
          }
          const nextIdx = new Int32Array(nextCap);
          nextIdx.set(poolRightIdx, 0);
          poolRightIdx = nextIdx;
          const nextSt = new Int32Array(nextCap);
          nextSt.set(poolRightState, 0);
          poolRightState = nextSt;
          poolCapacity = nextCap;
        }
        const childStart = poolCursor;
        for (let k = 0; k < liveLen; k++) {
          const target = nextTargets[k];
          if (target >= 0) {
            poolRightIdx[poolCursor] = poolRightIdx[liveStart + k];
            poolRightState[poolCursor] = target;
            poolCursor++;
          }
        }
        qLeft.push(lTarget);
        qLiveStart.push(childStart);
        qLiveLen.push(nextLiveCount);
        qParent.push(index);
        qCp.push(transition.codePoint);
        if (lTargetAccepts && !childRightAccepts) {
          witnessInNextDepth = true;
          break;
        }
      }
    }
  }
  return null;
}

function reconstructWitness(
  parents: readonly number[],
  codePoints: readonly number[],
  nodeIndex: number,
): string {
  const reversed: number[] = [];
  let cursor = nodeIndex;
  while (cursor >= 0 && parents[cursor] >= 0) {
    reversed.push(codePoints[cursor]);
    cursor = parents[cursor];
  }
  if (reversed.length === 0) {
    return "";
  }
  let text = "";
  for (let i = reversed.length - 1; i >= 0; i--) {
    text += String.fromCodePoint(reversed[i]);
  }
  return text;
}

function hasOrderedDisjointTransitions(
  transitions: readonly DfaTransition[],
): boolean {
  let previousEnd = -Infinity;
  for (let i = 0; i < transitions.length; i++) {
    const transition = transitions[i];
    if (transition.start <= previousEnd) {
      return false;
    }
    previousEnd = transition.end;
  }
  return true;
}

function overlappingUnorderedTransitions(
  left: readonly DfaTransition[],
  right: readonly DfaTransition[],
): Array<{ codePoint: number; leftTarget: number; rightTarget: number }> {
  const result: Array<{
    codePoint: number;
    leftTarget: number;
    rightTarget: number;
  }> = [];
  for (let i = 0; i < left.length; i++) {
    const leftTransition = left[i];
    for (let j = 0; j < right.length; j++) {
      const rightTransition = right[j];
      let start = leftTransition.start;
      if (rightTransition.start > start) {
        start = rightTransition.start;
      }
      let end = leftTransition.end;
      if (rightTransition.end < end) {
        end = rightTransition.end;
      }
      if (start <= end) {
        result.push({
          codePoint: start,
          leftTarget: leftTransition.target,
          rightTarget: rightTransition.target,
        });
      }
    }
  }
  return result.sort((leftTransition, rightTransition) =>
    leftTransition.codePoint - rightTransition.codePoint ||
    leftTransition.leftTarget - rightTransition.leftTarget ||
    leftTransition.rightTarget - rightTransition.rightTarget
  );
}

function differenceTransitions(
  left: readonly DfaTransition[],
  right: readonly (readonly DfaTransition[])[],
): Array<{ codePoint: number; leftTarget: number }> {
  const result: Array<{ codePoint: number; leftTarget: number }> = [];
  for (const leftTransition of left) {
    const boundaries = new Set([leftTransition.start]);
    for (const transitions of right) {
      for (const rightTransition of transitions) {
        if (
          leftTransition.start < rightTransition.start &&
          rightTransition.start <= leftTransition.end
        ) {
          boundaries.add(rightTransition.start);
        }
        const afterRight = rightTransition.end + 1;
        if (
          leftTransition.start < afterRight &&
          afterRight <= leftTransition.end
        ) {
          boundaries.add(afterRight);
        }
      }
    }
    for (const codePoint of boundaries) {
      result.push({ codePoint, leftTarget: leftTransition.target });
    }
  }
  return result.sort((leftTransition, rightTransition) =>
    leftTransition.codePoint - rightTransition.codePoint ||
    leftTransition.leftTarget - rightTransition.leftTarget
  );
}

function transitionTarget(
  transitions: readonly DfaTransition[],
  codePoint: number,
): number | null {
  for (let i = 0; i < transitions.length; i++) {
    const transition = transitions[i];
    if (transition.start <= codePoint && codePoint <= transition.end) {
      return transition.target;
    }
  }
  return null;
}
