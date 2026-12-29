// The portable reference implementation checks source-level productivity
// and token overlaps. The Wasm planner performs its own checks after lowering.
import type { GrammarDocument } from "../ast.ts";
import type {
  AnalyzedGrammar,
  AnalyzedGrammarExpression,
  AnalyzedGrammarRule,
  AnalyzedGrammarToken,
  GrammarRuleId,
  GrammarTokenId,
} from "./grammar_ir.ts";
import {
  type AnalyzerContext,
  analyzeReachability,
  diagnostic,
  diagnosticWithRelated,
  expressionNullable,
  matchingRules,
  resolveGrammar,
} from "./grammar_analysis.ts";
import type { RegexAst } from "./regex/ast.ts";
import { parseContextualRegex } from "./regex/contextual.ts";
import { buildDfa, type Dfa } from "./regex/dfa.ts";
import { buildRegexNfa } from "./regex/nfa.ts";
import { parsePortableRegex } from "./regex/parser.ts";
import { dfaOverlapWitness, dfaUncoveredWitness } from "./regex/overlap.ts";

interface AnalyzeGrammarOptions {
  readonly rootRule?: string;
  readonly skipTokenPatternAnalysis?: boolean;
}

export function analyzeGrammar(
  grammar: GrammarDocument,
  options: AnalyzeGrammarOptions = {},
): AnalyzedGrammar & {
  readonly ruleDependents: readonly (readonly GrammarRuleId[])[];
} {
  const context = resolveGrammar(grammar);
  const { rules, nullable } = analyzeRuleFacts(context);
  const { rootRule, reachableRules, reachableTokens, reachableLiterals } =
    analyzeReachability(context, options.rootRule, nullable);
  if (options.skipTokenPatternAnalysis !== true) {
    analyzeTokenPatterns(context, reachableTokens);
  }
  for (const rule of context.rules) {
    if (reachableRules.has(rule.id)) {
      continue;
    }
    diagnostic(
      context,
      "GRAMMAR_UNREACHABLE_RULE",
      `Rule '${rule.name}' is unreachable from the selected root.`,
      rule.span,
    );
  }
  for (const token of context.tokens) {
    if (token.kind === "skip") {
      continue;
    }
    if (reachableTokens.has(token.id)) {
      continue;
    }
    diagnostic(
      context,
      "GRAMMAR_UNUSED_TOKEN",
      `Token '${token.name}' is not referenced by any reachable rule.`,
      token.span,
    );
  }

  return {
    name: context.name,
    rootRule,
    tokens: context.tokens,
    modes: context.modes,
    rules,
    ruleDependents: context.ruleDependents,
    literals: context.literals,
    expressionIslands: context.expressionIslands,
    constructors: context.constructors,
    fields: context.fields,
    modules: [...context.modulesByName.entries()].map((entry, id) => ({
      id,
      name: entry[0],
      span: entry[1],
    })),
    exports: [...context.exportsByName.entries()].map((entry, id) => ({
      id,
      name: entry[0],
      span: entry[1],
    })),
    extensions: context.extensions,
    reachableRules,
    reachableTokens,
    reachableLiterals,
    diagnostics: context.diagnostics,
  };
}

function analyzeRuleFacts(
  context: AnalyzerContext,
) {
  const { rules, ruleDependents } = context;
  const nullable =
    matchingRules(rules, ruleDependents, expressionNullable).members;
  const productive =
    matchingRules(rules, ruleDependents, expressionProductive).members;
  const analyzed = rules.map((rule): AnalyzedGrammarRule => {
    const isNullable = nullable.has(rule.id);
    const isProductive = productive.has(rule.id);
    if (!isProductive) {
      diagnostic(
        context,
        "GRAMMAR_NONPRODUCTIVE_RULE",
        `Rule '${rule.name}' cannot produce a token or literal.`,
        rule.span,
      );
    }
    if (isNullable) {
      diagnostic(
        context,
        "GRAMMAR_EMPTY_ONLY_RULE",
        `Rule '${rule.name}' can match empty input.`,
        rule.span,
      );
    }
    const { id, name, expression, sync, span } = rule;
    return {
      id,
      name,
      expression,
      sync,
      nullable: isNullable,
      productive: isProductive,
      span,
    };
  });
  return { rules: analyzed, nullable };
}

function expressionProductive(
  expression: AnalyzedGrammarExpression,
  productiveRules: ReadonlySet<GrammarRuleId>,
): boolean {
  if (expression.kind === "literal") {
    return expression.value.length > 0;
  }
  if (expression.kind === "ref") {
    if (expression.reference.kind === "token") {
      return true;
    }
    if (expression.reference.kind === "rule") {
      return productiveRules.has(expression.reference.ruleId);
    }
    if (expression.reference.kind === "literal") {
      return true;
    }
    return false;
  }
  if (expression.kind === "sequence") {
    return expression.items.some((item) =>
      expressionProductive(item, productiveRules)
    );
  }
  if (expression.kind === "choice") {
    return expression.options.some((option) =>
      expressionProductive(option, productiveRules)
    );
  }
  if (
    expression.kind === "optional" || expression.kind === "repeat" ||
    expression.kind === "repeat1" || expression.kind === "field" ||
    expression.kind === "constructor"
  ) {
    return expressionProductive(expression.expression, productiveRules);
  }
  if (expression.kind === "separated") {
    return expressionProductive(expression.item, productiveRules);
  }
  if (expression.kind === "expressionIsland") {
    return expressionProductive(expression.atom, productiveRules);
  }
  return false;
}

interface TokenPatternAnalysis {
  readonly token: AnalyzedGrammarToken;
  readonly dfa: Dfa;
}

function analyzeTokenPatterns(
  context: AnalyzerContext,
  reachableTokens: ReadonlySet<GrammarTokenId>,
): void {
  const patterns: TokenPatternAnalysis[] = [];
  for (const token of context.tokens) {
    if (token.kind !== "skip" && !reachableTokens.has(token.id)) {
      continue;
    }
    const ast = tokenPatternAst(context, token);
    if (ast === undefined) {
      continue;
    }
    try {
      patterns.push({ token, dfa: buildDfa(buildRegexNfa(ast, 0)) });
    } catch (error) {
      diagnostic(
        context,
        "GRAMMAR_INVALID_TOKEN_PATTERN",
        tokenPatternErrorMessage(token, error),
        token.span,
      );
    }
  }
  for (let leftIndex = 0; leftIndex < patterns.length; leftIndex++) {
    const left = patterns[leftIndex];
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < patterns.length;
      rightIndex++
    ) {
      const right = patterns[rightIndex];
      let witness: string | null;
      try {
        witness = dfaOverlapWitness(left.dfa, right.dfa);
      } catch (error) {
        diagnostic(
          context,
          "GRAMMAR_TOKEN_OVERLAP_LIMIT",
          tokenPatternErrorMessage(right.token, error),
          right.token.span,
          left.token.span,
        );
        continue;
      }
      if (witness === null) {
        continue;
      }
      if (left.token.priority !== right.token.priority) {
        continue;
      }
      diagnostic(
        context,
        "GRAMMAR_TOKEN_OVERLAP",
        `${tokenLabel(left.token)} and ${
          tokenLabel(right.token)
        } can both match ${JSON.stringify(witness)}.`,
        right.token.span,
        left.token.span,
      );
    }
  }
  for (let tokenIndex = 0; tokenIndex < patterns.length; tokenIndex++) {
    const token = patterns[tokenIndex];
    if (token.token.kind === "skip") {
      continue;
    }
    const previousDfas = patterns
      .slice(0, tokenIndex)
      .filter((pattern) => pattern.token.priority === token.token.priority)
      .map((pattern) => pattern.dfa);
    if (previousDfas.length === 0) {
      continue;
    }
    let uncovered: string | null;
    try {
      uncovered = dfaUncoveredWitness(token.dfa, previousDfas);
    } catch (error) {
      diagnostic(
        context,
        "GRAMMAR_TOKEN_SHADOW_LIMIT",
        tokenPatternErrorMessage(token.token, error),
        token.token.span,
      );
      continue;
    }
    if (uncovered !== null) {
      continue;
    }
    const related = patterns
      .slice(0, tokenIndex)
      .filter((pattern) => pattern.token.priority === token.token.priority)
      .slice(0, 5)
      .map((pattern) => pattern.token.span);
    diagnosticWithRelated(
      context,
      "GRAMMAR_TOKEN_SHADOWED",
      `${
        tokenLabel(token.token)
      } is completely shadowed by earlier lexer candidates.`,
      token.token.span,
      related,
    );
  }
}

function tokenPatternAst(
  context: AnalyzerContext,
  token: AnalyzedGrammarToken,
): RegexAst | undefined {
  if (token.pattern.kind === "literal") {
    return literalAst(token.pattern.value);
  }
  try {
    if (token.kind === "contextual") {
      return parseContextualRegex(token.pattern.pattern).pattern;
    }
    return parsePortableRegex(token.pattern.pattern);
  } catch (error) {
    diagnostic(
      context,
      "GRAMMAR_INVALID_TOKEN_PATTERN",
      tokenPatternErrorMessage(token, error),
      token.pattern.span,
    );
    return undefined;
  }
}

function literalAst(value: string): RegexAst {
  const items: RegexAst[] = [];
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) {
      throw new Error("Expected literal code point.");
    }
    items.push({ kind: "literal", codePoint });
    if (codePoint > 0xffff) {
      index += 2;
    } else {
      index++;
    }
  }
  if (items.length === 0) {
    return { kind: "empty" };
  }
  if (items.length === 1) {
    return items[0];
  }
  return { kind: "sequence", items };
}

function tokenPatternErrorMessage(
  token: AnalyzedGrammarToken,
  error: unknown,
): string {
  if (error instanceof Error) {
    return `${
      tokenLabel(token)
    } has an invalid token pattern: ${error.message}`;
  }
  return `${tokenLabel(token)} has an invalid token pattern.`;
}

function tokenLabel(token: AnalyzedGrammarToken): string {
  return `${token.kind} '${token.name}'`;
}
