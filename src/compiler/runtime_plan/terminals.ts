import type { Diagnostic } from "../../ast.ts";
import {
  isExpressionNullable,
  visitAnalyzedExpression,
} from "../analyzed_grammar.ts";
import type { AnalyzedGrammar } from "../ir.ts";

export type TerminalKind = "eof" | "named" | "literal";

export interface TerminalInfo {
  id: number;
  kind: TerminalKind;
  key: string;
  display: string;
  tokenId?: number;
  literalId?: number;
}

export interface RuntimeTerminals {
  readonly terminals: readonly TerminalInfo[];
  readonly byTokenId: ReadonlyMap<number, number>;
  readonly byLiteralId: ReadonlyMap<number, number>;
  readonly diagnostics: readonly Diagnostic[];
}

/** Shared terminal IDs and progress checks. Only the reference parser needs productions. */
export function collectRuntimeTerminals(
  analyzed: AnalyzedGrammar,
): RuntimeTerminals {
  const terminals: TerminalInfo[] = [{
    id: 0,
    kind: "eof",
    key: "eof",
    display: "EOF",
  }];
  const byTokenId = new Map<number, number>();
  const byLiteralId = new Map<number, number>();
  for (const token of analyzed.tokens) {
    if (token.kind === "skip" || !analyzed.reachableTokens.has(token.id)) {
      continue;
    }
    const id = terminals.length;
    byTokenId.set(token.id, id);
    terminals.push({
      id,
      kind: "named",
      key: "named:" + token.id,
      display: token.name,
      tokenId: token.id,
    });
  }
  for (const literal of analyzed.literals) {
    if (!analyzed.reachableLiterals.has(literal.id)) continue;
    const id = terminals.length;
    byLiteralId.set(literal.id, id);
    terminals.push({
      id,
      kind: "literal",
      key: "literal:" + literal.id,
      display: JSON.stringify(literal.value),
      literalId: literal.id,
    });
  }
  const { nullableRules } = analyzed;
  const diagnostics: Diagnostic[] = [];
  for (const rule of analyzed.rules) {
    if (!analyzed.reachableRules.has(rule.id)) continue;
    visitAnalyzedExpression(rule.expression, (expression) => {
      if (
        (expression.kind === "repeat" || expression.kind === "repeat1") &&
        isExpressionNullable(expression.expression, nullableRules)
      ) {
        diagnostics.push({
          code: "RUNTIME_PARSER_NULLABLE_REPETITION",
          severity: "error",
          backend: "runtime",
          message:
            "The portable parser cannot lower repetition whose body is nullable.",
          span: expression.span,
        });
      }
      if (
        expression.kind === "separated" &&
        isExpressionNullable(expression.item, nullableRules)
      ) {
        diagnostics.push({
          code: "RUNTIME_PARSER_NULLABLE_LIST_ITEM",
          severity: "error",
          backend: "runtime",
          message:
            "The portable parser cannot lower a separated list whose item is nullable.",
          span: expression.item.span,
        });
      }
      if (
        expression.kind === "separated" &&
        isExpressionNullable(expression.separator, nullableRules)
      ) {
        diagnostics.push({
          code: "RUNTIME_PARSER_NULLABLE_LIST_SEPARATOR",
          severity: "error",
          backend: "runtime",
          message:
            "The portable parser cannot lower a separated list whose separator is nullable.",
          span: expression.separator.span,
        });
      }
    });
  }
  return { terminals, byTokenId, byLiteralId, diagnostics };
}
