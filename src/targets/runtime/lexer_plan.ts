import type { AnalyzedGrammar } from "../../compiler/ir.ts";
import type { Dfa } from "../../compiler/regex/dfa.ts";
import type { RuntimeTerminals } from "../../compiler/runtime_plan/terminals.ts";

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
  { byTokenId, byLiteralId }: RuntimeTerminals,
  dfa: Dfa,
  trailingContextByTokenId: ReadonlyMap<number, ContextualTrailingContextPlan>,
): LexerPlan {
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
      const found = byTokenId.get(token.id);
      if (found === undefined) {
        throw new Error("Missing terminal for token " + token.name);
      }
      terminalId = found;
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
    const terminalId = byLiteralId.get(literal.id);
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
  return {
    unicodeSemantics: RUNTIME_UNICODE_SEMANTICS,
    startState: dfa.start,
    specifications,
    // Preserve the wire shape while sharing the read-only transition rows.
    states: dfa.states.map(({ id, transitions, accepts, selectedAccept }) => ({
      id,
      transitions,
      accepts,
      selectedAccept,
    })),
  };
}
