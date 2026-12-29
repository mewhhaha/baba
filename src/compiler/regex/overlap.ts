import type { Dfa } from "./dfa.ts";
import { dfaDifferenceWitness, dfaIntersectionWitness } from "./intersect.ts";
import type { RegexCompilerLimits } from "./limits.ts";

export function dfaOverlapWitness(
  leftDfa: Dfa,
  rightDfa: Dfa,
  limits: RegexCompilerLimits = {},
): string | null {
  return dfaIntersectionWitness(leftDfa, rightDfa, limits)?.text ?? null;
}

export function dfaUncoveredWitness(
  leftDfa: Dfa,
  rightDfas: readonly Dfa[],
  limits: RegexCompilerLimits = {},
): string | null {
  return dfaDifferenceWitness(leftDfa, rightDfas, limits)?.text ?? null;
}
