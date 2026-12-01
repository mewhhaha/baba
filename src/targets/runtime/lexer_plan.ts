import type { AnalyzedGrammar } from "../../compiler/ir.ts";
import type { Dfa } from "../../compiler/regex/dfa.ts";
import type { BnfGrammar } from "../../compiler/runtime_plan/bnf.ts";

const RUNTIME_UNICODE_SEMANTICS = "unicode-code-point-v1";

export interface LexerPlan {
  readonly unicodeSemantics: "unicode-code-point-v1";
  readonly startState: number;
  readonly specifications: readonly LexerSpecificationPlan[];
  readonly states: readonly LexerStatePlan[];
}

export type LexerSpecificationPlan =
  | {
    readonly id: number;
    readonly type: "named";
    readonly tokenId: number;
    readonly terminalId: number | null;
    readonly channel: "main" | "trivia";
    readonly priority: number;
    readonly order: number;
    readonly literal: false;
    readonly contextual: boolean;
    readonly trailingContext: ContextualTrailingContextPlan | undefined;
  }
  | {
    readonly id: number;
    readonly type: "literal";
    readonly literalId: number;
    readonly terminalId: number;
    readonly channel: "main";
    readonly priority: number;
    readonly order: number;
    readonly literal: true;
    readonly contextual: false;
    readonly trailingContext: undefined;
  };

export interface ContextualTrailingContextPlan {
  readonly followedBy: Dfa | undefined;
  readonly followedByEof: boolean;
  readonly notFollowedBy: Dfa | undefined;
  readonly excludedWords: readonly string[];
}

export interface LexerStatePlan {
  readonly id: number;
  readonly transitions: readonly LexerTransitionPlan[];
  readonly accepts: readonly number[];
  readonly selectedAccept: number | null;
}

export interface LexerTransitionPlan {
  readonly start: number;
  readonly end: number;
  readonly target: number;
}

export function createRuntimeLexerPlan(
  analyzed: AnalyzedGrammar,
  bnf: BnfGrammar,
  dfa: Dfa,
  trailingContextByTokenId: ReadonlyMap<
    number,
    ContextualTrailingContextPlan
  > = new Map(),
): LexerPlan {
  const states: LexerStatePlan[] = new Array<LexerStatePlan>(dfa.states.length);
  for (let i = 0; i < dfa.states.length; i++) {
    const state = dfa.states[i];
    const sourceTransitions = state.transitions;
    const transitions: LexerTransitionPlan[] = new Array<LexerTransitionPlan>(
      sourceTransitions.length,
    );
    for (let t = 0; t < sourceTransitions.length; t++) {
      const transition = sourceTransitions[t];
      transitions[t] = {
        start: transition.start,
        end: transition.end,
        target: transition.target,
      };
    }
    states[i] = {
      id: state.id,
      transitions,
      accepts: [...state.accepts],
      selectedAccept: state.selectedAccept,
    };
  }
  return {
    unicodeSemantics: RUNTIME_UNICODE_SEMANTICS,
    startState: dfa.start,
    specifications: lexerSpecifications(
      analyzed,
      bnf,
      trailingContextByTokenId,
    ),
    states,
  };
}

function lexerSpecifications(
  analyzed: AnalyzedGrammar,
  bnf: BnfGrammar,
  trailingContextByTokenId: ReadonlyMap<
    number,
    ContextualTrailingContextPlan
  >,
): LexerSpecificationPlan[] {
  const tokenTerminalIds = new Map<number, number>();
  const literalTerminalIds = new Map<number, number>();
  for (let i = 0; i < bnf.terminals.length; i++) {
    const terminal = bnf.terminals[i];
    if (terminal.kind === "named" && terminal.tokenId !== undefined) {
      if (!tokenTerminalIds.has(terminal.tokenId)) {
        tokenTerminalIds.set(terminal.tokenId, terminal.id);
      }
    } else if (
      terminal.kind === "literal" && terminal.literalId !== undefined
    ) {
      if (!literalTerminalIds.has(terminal.literalId)) {
        literalTerminalIds.set(terminal.literalId, terminal.id);
      }
    }
  }
  const specifications: LexerSpecificationPlan[] = [];
  for (const token of analyzed.tokens) {
    if (
      token.kind !== "skip" &&
      !analyzed.reachableTokens.has(token.id)
    ) {
      continue;
    }
    let trailingContext: ContextualTrailingContextPlan | undefined;
    if (token.trailingContext !== undefined) {
      trailingContext = trailingContextByTokenId.get(token.id);
      if (trailingContext === undefined) {
        throw new Error(
          `Missing compiled trailing context for token '${token.name}' (${token.id}).`,
        );
      }
    }
    let terminalId: number | null = null;
    let channel: "main" | "trivia" = "trivia";
    if (token.kind !== "skip") {
      const found = tokenTerminalIds.get(token.id);
      if (found !== undefined) {
        terminalId = found;
      }
      channel = "main";
    }
    specifications.push({
      id: specifications.length,
      type: "named",
      tokenId: token.id,
      terminalId,
      channel,
      priority: token.priority,
      order: token.declarationOrder,
      literal: false,
      contextual: token.kind === "contextual",
      trailingContext,
    });
  }
  for (const literal of analyzed.literals) {
    if (!analyzed.reachableLiterals.has(literal.id)) continue;
    const terminalId = literalTerminalIds.get(literal.id);
    if (terminalId === undefined) {
      throw new Error(`No terminal found for literal ${literal.id}.`);
    }
    specifications.push({
      id: specifications.length,
      type: "literal",
      literalId: literal.id,
      terminalId,
      channel: "main",
      priority: 0,
      order: literal.sourceOrder,
      literal: true,
      contextual: false,
      trailingContext: undefined,
    });
  }
  return specifications;
}
