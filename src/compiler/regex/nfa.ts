import {
  type CharRange,
  invertRanges,
  MAX_CODE_POINT,
  normalizeRanges,
  type RegexAst,
} from "./ast.ts";
import type { RegexCompilerLimits } from "./limits.ts";
import { RegexResourceLimitError } from "./limits.ts";

export interface NfaTransition {
  ranges: readonly CharRange[];
  target: number;
}

export interface NfaState {
  epsilon: number[];
  transitions: NfaTransition[];
  accepts: number[];
}

export interface Nfa {
  start: number;
  states: NfaState[];
}

// Every fragment has an unconnected exit. Wire it once, using exact-size
// arrays for the common one- and two-edge transitions.
interface Fragment {
  start: number;
  end: number;
}

export function buildRegexNfa(
  ast: RegexAst,
  accept = 0,
  limits: RegexCompilerLimits = {},
): Nfa {
  const builder = new NfaBuilder(limits);
  const fragment = builder.build(ast);
  builder.states[fragment.end].accepts = [accept];
  return { start: fragment.start, states: builder.states };
}

/** Accept ids are the input indices. Only the trailing literal chains
 * have state ids at or above literalStart. */
export function buildCombinedNfa(
  specs: readonly { ast: RegexAst | string }[],
  limits: RegexCompilerLimits = {},
): Nfa & { literalStart: number } {
  const builder = new NfaBuilder(limits);
  const start = builder.state();
  let literalStart = builder.states.length;
  for (let accept = 0; accept < specs.length; accept++) {
    let { ast } = specs[accept];
    if (ast === "") ast = { kind: "empty" };
    if (typeof ast !== "string") {
      const fragment = builder.build(ast);
      builder.states[start].epsilon.push(fragment.start);
      builder.states[fragment.end].accepts = [accept];
      literalStart = builder.states.length;
      continue;
    }
    let from = start;
    for (const char of ast) {
      // Link code points directly while charging the same two NFA states
      // per character as a sequence of literal regex nodes.
      const target = builder.state(2);
      const cp = char.codePointAt(0)!;
      const edge = { ranges: [{ start: cp, end: cp }], target };
      if (from === start) builder.states[from].transitions.push(edge);
      else builder.states[from].transitions = [edge];
      from = target;
    }
    builder.states[from].accepts = [accept];
  }
  return { start, states: builder.states, literalStart };
}

class NfaBuilder {
  readonly states: NfaState[] = [];
  private charged = 0;

  constructor(private readonly limits: RegexCompilerLimits) {}

  state(cost = 1): number {
    const limit = this.limits.nfaStateLimit;
    this.charged += cost;
    if (limit !== undefined && this.charged > limit) {
      throw new RegexResourceLimitError(
        "REGEX_NFA_STATE_LIMIT",
        `Regex NFA state limit exceeded (${limit}).`,
        limit,
      );
    }
    const id = this.states.length;
    this.states.push({ epsilon: [], transitions: [], accepts: [] });
    return id;
  }

  build(ast: RegexAst): Fragment {
    switch (ast.kind) {
      case "empty":
        return this.empty();
      case "literal":
        return this.transition([{ start: ast.codePoint, end: ast.codePoint }]);
      case "dot":
        return this.transition(dotRanges);
      case "class":
        if (ast.negated) return this.transition(invertRanges(ast.ranges));
        return this.transition(ast.ranges);
      case "sequence":
        return this.sequence(ast.items.length, (index) => ast.items[index]);
      case "choice":
        return this.choice(ast.options.map((option) => this.build(option)));
      case "repeat":
        return this.repeat(ast.expression, ast.min, ast.max);
    }
  }

  private empty(): Fragment {
    const start = this.state();
    const end = this.state();
    this.states[start].epsilon = [end];
    return { start, end };
  }

  private transition(ranges: readonly CharRange[]): Fragment {
    const start = this.state();
    const end = this.state();
    // Parsed classes and literals are already normalized. Also accept
    // manually assembled ASTs with unsorted, adjacent or invalid ranges.
    let previous = -2;
    for (const range of ranges) {
      if (
        range.start < 0 || range.start <= previous + 1 ||
        range.start > range.end ||
        range.end > MAX_CODE_POINT
      ) {
        ranges = normalizeRanges(ranges);
        break;
      }
      previous = range.end;
    }
    this.states[start].transitions = [{ ranges, target: end }];
    return { start, end };
  }

  private sequence(
    length: number,
    item: (index: number) => RegexAst,
  ): Fragment {
    if (length <= 0) return this.empty();
    const result = this.build(item(0));
    for (let i = 1; i < length; i++) {
      const next = this.build(item(i));
      this.states[result.end].epsilon = [next.start];
      result.end = next.end;
    }
    return result;
  }

  private choice(fragments: readonly Fragment[]): Fragment {
    const start = this.state();
    const end = this.state();
    for (const fragment of fragments) {
      this.states[start].epsilon.push(fragment.start);
      this.states[fragment.end].epsilon = [end];
    }
    return { start, end };
  }

  private repeat(
    expression: RegexAst,
    min: number,
    max: number | null,
  ): Fragment {
    const repeatLimit = this.limits.boundedRepeatLimit;
    let finiteExpansion = min;
    if (max !== null) finiteExpansion = max;
    if (repeatLimit !== undefined && finiteExpansion > repeatLimit) {
      throw new RegexResourceLimitError(
        "REGEX_REPEAT_EXPANSION_LIMIT",
        `Regex bounded repeat expands ${finiteExpansion} copies, exceeding the configured limit (${repeatLimit}).`,
        repeatLimit,
      );
    }
    const requiredFragment = this.sequence(min, () => expression);
    if (max === min) return requiredFragment;

    const start = this.state();
    const end = this.state();
    this.states[start].epsilon = [requiredFragment.start];

    let tailStart = requiredFragment.end;
    if (max === null) {
      const loop = this.build(expression);
      this.states[tailStart].epsilon = [end, loop.start];
      this.states[loop.end].epsilon = [end, loop.start];
      return { start, end };
    }

    for (let index = min; index < max; index++) {
      const optional = this.build(expression);
      this.states[tailStart].epsilon = [end, optional.start];
      tailStart = optional.end;
    }
    this.states[tailStart].epsilon = [end];
    return { start, end };
  }
}

const dotRanges = normalizeRanges([
  { start: 0, end: 9 },
  { start: 11, end: 12 },
  { start: 14, end: 0x2027 },
  { start: 0x202a, end: 0x10ffff },
]);
