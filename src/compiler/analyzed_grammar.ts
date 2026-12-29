import { isError } from "../errors.ts";
import type { Diagnostic } from "../ast.ts";
import { matchingRules } from "./grammar_analysis.ts";
import type {
  AnalyzedExpression,
  AnalyzedGrammar,
  AnalyzedRule,
  RuleId,
} from "./ir.ts";
import type { RegexAst } from "./regex/ast.ts";
import {
  type RegexCompilerLimits,
  RegexResourceLimitError,
} from "./regex/limits.ts";
import { isRegexNullable } from "./regex/nullable.ts";
import { parsePortableRegex } from "./regex/parser.ts";

export const DEFAULT_GRAMMAR_EXPRESSION_DEPTH_LIMIT = 1_024;

export function analyzeRuntimeRules(
  rules: readonly AnalyzedRule[],
  dependents: readonly (readonly RuleId[])[],
  reachableRules: ReadonlySet<RuleId>,
  rootRule: RuleId,
  diagnostics: Diagnostic[],
) {
  const { members: productiveRules, iterations: productiveIterations } =
    matchingRules(rules, dependents, isExpressionProductive);
  const { members: nullableRules, iterations: nullableIterations } =
    matchingRules(rules, dependents, isExpressionNullable);
  const facts = { nullableRules, productiveIterations, nullableIterations };
  if (diagnostics.some(isError)) return facts;
  const { members: nonemptyRules } = matchingRules(
    rules,
    dependents,
    canExpressionDeriveNonempty,
  );
  for (const rule of rules) {
    if (!reachableRules.has(rule.id)) {
      continue;
    }
    if (!productiveRules.has(rule.id)) {
      let code = "NONPRODUCTIVE_RULE";
      let message = `Rule '${rule.name}' cannot derive any sentence.`;
      if (rule.id === rootRule) {
        code = "NONPRODUCTIVE_ROOT";
        message = `Root rule '${rule.name}' cannot derive any sentence.`;
      }
      diagnostics.push({
        code,
        severity: "error",
        message,
        span: rule.span,
      });
      continue;
    }
    if (!nonemptyRules.has(rule.id)) {
      let message = `Rule '${rule.name}' can only derive empty text.`;
      if (rule.id === rootRule) {
        message = `Root rule '${rule.name}' can only derive empty text.`;
      }
      diagnostics.push({
        code: "EMPTY_ONLY_RULE",
        severity: "warning",
        message,
        span: rule.span,
      });
    }
  }
  diagnostics.push(
    ...collectNullableRecursiveCycleDiagnostics(
      rules,
      reachableRules,
      nullableRules,
    ),
  );
  return facts;
}

export function parseTokenRegex(
  patternSource: string,
  tokenName: string,
  span: Diagnostic["span"],
  limits: RegexCompilerLimits = {},
): {
  pattern: RegexAst;
  nullable: boolean;
  diagnostics: readonly Diagnostic[];
} {
  try {
    const pattern = parsePortableRegex(patternSource, limits);
    const nullable = isRegexNullable(pattern);
    const diagnostics: Diagnostic[] = [];
    if (nullable) {
      diagnostics.push({
        code: "INVALID_TOKEN_REGEX",
        severity: "error",
        message:
          `Invalid regex for token '${tokenName}': must not match empty text`,
        span,
      });
    }
    return { pattern, nullable, diagnostics };
  } catch (error) {
    let code = "INVALID_TOKEN_REGEX";
    if (error instanceof RegexResourceLimitError) {
      code = `PORTABLE_${error.code}`;
    }
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    return {
      pattern: { kind: "empty" },
      nullable: true,
      diagnostics: [{
        code,
        severity: "error",
        message: `Invalid regex for token '${tokenName}': ${message}`,
        span,
      }],
    };
  }
}

export function visitAnalyzedExpression(
  expression: AnalyzedExpression,
  visit: (expression: AnalyzedExpression) => void,
): void {
  visit(expression);
  switch (expression.kind) {
    case "field":
    case "optional":
    case "repeat":
    case "repeat1":
      visitAnalyzedExpression(expression.expression, visit);
      return;
    case "sequence":
      for (const child of expression.items) {
        visitAnalyzedExpression(child, visit);
      }
      return;
    case "choice":
      for (const child of expression.options) {
        visitAnalyzedExpression(child, visit);
      }
      return;
    case "separated":
      visitAnalyzedExpression(expression.item, visit);
      visitAnalyzedExpression(expression.separator, visit);
      return;
    case "ref":
    case "literal":
      return;
  }
}

export function grammarAnalysisStatistics({
  rules,
  reachableRules,
  productiveIterations,
  nullableIterations,
}: AnalyzedGrammar) {
  return {
    stronglyConnectedComponents: ruleComponents(rules, reachableRules).length,
    productiveIterations,
    nullableIterations,
  };
}

export function isExpressionNullable(
  expression: AnalyzedExpression,
  nullableRules: ReadonlySet<RuleId>,
): boolean {
  switch (expression.kind) {
    case "field":
      return isExpressionNullable(expression.expression, nullableRules);
    case "ref":
      return expression.reference.kind === "rule" &&
        nullableRules.has(expression.reference.ruleId);
    case "literal":
      return expression.value.length === 0;
    case "sequence":
      return expression.items.every((child) =>
        isExpressionNullable(child, nullableRules)
      );
    case "choice":
      return expression.options.some((child) =>
        isExpressionNullable(child, nullableRules)
      );
    case "optional":
    case "repeat":
      return true;
    case "repeat1":
      return isExpressionNullable(expression.expression, nullableRules);
    case "separated":
      return isExpressionNullable(expression.item, nullableRules);
  }
}

function isExpressionProductive(
  expression: AnalyzedExpression,
  productiveRules: ReadonlySet<RuleId>,
): boolean {
  switch (expression.kind) {
    case "field":
      return isExpressionProductive(expression.expression, productiveRules);
    case "ref":
      if (expression.reference.kind === "token") {
        return true;
      }
      return expression.reference.kind === "rule" &&
        productiveRules.has(expression.reference.ruleId);
    case "literal":
      return true;
    case "sequence":
      return expression.items.every((child) =>
        isExpressionProductive(child, productiveRules)
      );
    case "choice":
      return expression.options.some((child) =>
        isExpressionProductive(child, productiveRules)
      );
    case "optional":
    case "repeat":
      return true;
    case "repeat1":
      return isExpressionProductive(expression.expression, productiveRules);
    case "separated":
      return isExpressionProductive(expression.item, productiveRules);
  }
}

function canExpressionDeriveNonempty(
  expression: AnalyzedExpression,
  nonemptyRules: ReadonlySet<RuleId>,
): boolean {
  switch (expression.kind) {
    case "field":
      return canExpressionDeriveNonempty(expression.expression, nonemptyRules);
    case "ref":
      if (expression.reference.kind === "token") {
        return true;
      }
      return expression.reference.kind === "rule" &&
        nonemptyRules.has(expression.reference.ruleId);
    case "literal":
      return expression.value.length > 0;
    case "sequence":
      return expression.items.some((child) =>
        canExpressionDeriveNonempty(child, nonemptyRules)
      );
    case "choice":
      return expression.options.some((child) =>
        canExpressionDeriveNonempty(child, nonemptyRules)
      );
    case "optional":
    case "repeat":
    case "repeat1":
      return canExpressionDeriveNonempty(expression.expression, nonemptyRules);
    case "separated":
      return canExpressionDeriveNonempty(expression.item, nonemptyRules) ||
        canExpressionDeriveNonempty(expression.separator, nonemptyRules);
  }
}

function collectNullableRecursiveCycleDiagnostics(
  rules: readonly AnalyzedRule[],
  reachableRules: ReadonlySet<RuleId>,
  nullableRules: ReadonlySet<RuleId>,
): readonly Diagnostic[] {
  if (nullableRules.size === 0) return [];
  const diagnostics: Diagnostic[] = [];
  for (
    const component of ruleComponents(rules, reachableRules, nullableRules)
  ) {
    const firstRuleId = component[0];
    const names = component.map((ruleId) => rules[ruleId].name).sort();
    diagnostics.push({
      code: "NULLABLE_RECURSIVE_CYCLE",
      severity: "warning",
      message:
        `Nullable recursive rule cycle can derive empty text indefinitely: ${
          names.join(", ")
        }.`,
      span: rules[firstRuleId].span,
      related: component.slice(1).map((ruleId) => ({
        message: `Cycle member '${rules[ruleId].name}'.`,
        span: rules[ruleId].span,
      })),
    });
  }
  return diagnostics;
}

/**
 * Iterative Tarjan traversal. Grammar reference chains can be much longer
 * than the host call stack. With a nullable filter, emit only actual cycles.
 */
function ruleComponents(
  rules: readonly AnalyzedRule[],
  reachable: ReadonlySet<RuleId>,
  nullable?: ReadonlySet<RuleId>,
): RuleId[][] {
  const components: RuleId[][] = [];
  const index = new Uint32Array(rules.length);
  const low = new Uint32Array(rules.length);
  const active = new Uint8Array(rules.length);
  const stack: RuleId[] = [];
  const frames: { id: RuleId; edges: RuleId[]; next: number }[] = [];
  let serial = 0;

  function enter(id: RuleId) {
    const edges: RuleId[] = [];
    visitAnalyzedExpression(rules[id].expression, (expression) => {
      if (expression.kind !== "ref" || expression.reference.kind !== "rule") {
        return;
      }
      const target = expression.reference.ruleId;
      if (!nullable || nullable.has(target)) edges.push(target);
    });
    index[id] = low[id] = ++serial;
    active[id] = 1;
    stack.push(id);
    frames.push({ id, edges, next: 0 });
  }

  for (const rule of rules) {
    if (
      index[rule.id] || !reachable.has(rule.id) ||
      (nullable && !nullable.has(rule.id))
    ) continue;
    enter(rule.id);
    while (frames.length) {
      const frame = frames[frames.length - 1];
      const { id, edges } = frame;
      if (frame.next < edges.length) {
        const target = edges[frame.next++];
        if (!index[target]) enter(target);
        else if (active[target]) low[id] = Math.min(low[id], index[target]);
        continue;
      }

      frames.pop();
      if (frames.length) {
        const parent = frames[frames.length - 1].id;
        low[parent] = Math.min(low[parent], low[id]);
      }
      if (low[id] !== index[id]) continue;
      const component = stack.splice(stack.lastIndexOf(id)).reverse();
      for (const member of component) active[member] = 0;
      if (!nullable || component.length > 1 || edges.includes(id)) {
        components.push(component);
      }
    }
  }
  return components;
}
