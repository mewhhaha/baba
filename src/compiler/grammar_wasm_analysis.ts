import type {
  Diagnostic,
  GrammarDeclaration,
  GrammarDocument,
  GrammarExpression,
  GrammarTerminalPattern,
} from "../ast.ts";
import {
  analyzeRuntimeRules,
  DEFAULT_GRAMMAR_EXPRESSION_DEPTH_LIMIT,
} from "./analyzed_grammar.ts";
import {
  type AnalyzerContext,
  analyzeReachability,
  resolveGrammar,
} from "./grammar_analysis.ts";
import type {
  AnalyzedGrammarExpression as AnalyzedSourceGrammarExpression,
  AnalyzedGrammarToken as AnalyzedSourceGrammarToken,
  GrammarRuleId as SourceGrammarRuleId,
  ResolvedGrammarRule,
} from "./grammar_ir.ts";
import type {
  AnalyzedExpression,
  AnalyzedGrammar,
  AnalyzedRule,
  AnalyzedToken,
  ResolvedReference,
  RuleId,
} from "./ir.ts";
import { isRegexNullable, type RegexAst } from "./regex/ast.ts";
import { parsePortableRegex } from "./regex/parser.ts";
import { parseContextualRegex } from "./regex/contextual.ts";
import {
  type RegexCompilerLimits,
  RegexResourceLimitError,
} from "./regex/limits.ts";

export interface AnalyzeGrammarDocumentForWasmOptions {
  readonly name?: string;
  readonly rootRule?: string;
  readonly regexLimits?: RegexCompilerLimits;
  readonly grammarExpressionDepthLimit?: number;
}

interface ConversionContext {
  readonly diagnostics: Diagnostic[];
  readonly regexLimits: RegexCompilerLimits | undefined;
}

export function analyzeGrammarDocumentForWasm(
  document: GrammarDocument,
  options: AnalyzeGrammarDocumentForWasmOptions = {},
): AnalyzedGrammar {
  const {
    grammarExpressionDepthLimit = DEFAULT_GRAMMAR_EXPRESSION_DEPTH_LIMIT,
  } = options;
  const source = resolveGrammar(document, grammarExpressionDepthLimit);
  const {
    rootRule: selected,
    reachableRules,
    reachableTokens,
    reachableLiterals,
  } = analyzeReachability(source, options.rootRule);
  const { diagnostics, literals } = source;
  collectWasmSubsetDiagnostics(document, source, diagnostics);

  const context: ConversionContext = {
    diagnostics,
    regexLimits: options.regexLimits,
  };
  const tokens = source.tokens.map((token) => convertToken(context, token));
  if (source.depthExceeded) {
    diagnostics.push({
      code: "PORTABLE_GRAMMAR_EXPRESSION_DEPTH_LIMIT",
      severity: "error",
      message:
        `Grammar expression depth exceeded the configured limit (${grammarExpressionDepthLimit}).`,
      span: source.depthExceeded,
    });
  }
  const rules = source.rules.map((rule): AnalyzedRule => {
    const { id, name, span } = rule;
    if (usesRuntimeExpressions(source, rule)) {
      return { id, name, expression: rule.expression, span };
    }
    return {
      id,
      name,
      expression: convertExpression(context, rule.expression),
      span,
    };
  });
  const rootRule = selectedRootRule(selected, rules);
  const facts = analyzeRuntimeRules(
    rules,
    source.ruleDependents,
    reachableRules,
    rootRule,
    diagnostics,
  );

  const { name = source.name } = options;
  return {
    name,
    rootRule,
    rules,
    tokens,
    literals,
    ...facts,
    reachableRules,
    reachableTokens,
    reachableLiterals,
    diagnostics,
  };
}

function convertToken(
  context: ConversionContext,
  token: AnalyzedSourceGrammarToken,
): AnalyzedToken {
  const patternSource = terminalPatternSource(token.pattern);
  let pattern: RegexAst;
  let trailingContext;
  let nullable: boolean;
  try {
    if (token.kind === "contextual" && token.pattern.kind === "regex") {
      ({ pattern, trailingContext } = parseContextualRegex(
        patternSource,
        context.regexLimits,
      ));
    } else {
      pattern = parsePortableRegex(patternSource, context.regexLimits);
    }
    nullable = isRegexNullable(pattern);
    if (nullable) {
      context.diagnostics.push({
        code: "INVALID_TOKEN_REGEX",
        severity: "error",
        message:
          `Invalid regex for token '${token.name}': must not match empty text`,
        span: token.pattern.span,
      });
    }
  } catch (error) {
    let code = "INVALID_TOKEN_REGEX";
    if (error instanceof RegexResourceLimitError) {
      code = `PORTABLE_${error.code}`;
    }
    let message = String(error);
    if (error instanceof Error) message = error.message;
    context.diagnostics.push({
      code,
      severity: "error",
      message: `Invalid regex for token '${token.name}': ${message}`,
      span: token.pattern.span,
    });
    pattern = { kind: "empty" };
    nullable = true;
  }
  return {
    id: token.id,
    name: token.name,
    kind: token.kind,
    patternSource,
    pattern,
    nullable,
    priority: token.priority,
    declarationOrder: token.id,
    trailingContext,
    span: token.span,
  };
}

// The resolver already built the exact runtime shape unless a constructor,
// expression island or non-parser reference needs lowering or a diagnostic.
function usesRuntimeExpressions(
  source: AnalyzerContext,
  rule: ResolvedGrammarRule,
): rule is ResolvedGrammarRule & AnalyzedRule {
  if (source.constructors.length || source.expressionIslands.length) {
    return false;
  }
  for (const reference of source.references[rule.id]) {
    if (reference.kind === "skip" || reference.kind === "literal") return false;
  }
  return true;
}

function convertExpression(
  context: ConversionContext,
  expression: AnalyzedSourceGrammarExpression,
): AnalyzedExpression {
  switch (expression.kind) {
    case "literal":
      return expression;
    case "ref":
      return {
        ...expression,
        reference: convertReference(context, expression),
      };
    case "sequence":
      return {
        ...expression,
        items: expression.items.map((item) => convertExpression(context, item)),
      };
    case "choice":
      return {
        ...expression,
        options: expression.options.map((item) =>
          convertExpression(context, item)
        ),
      };
    case "field":
    case "optional":
    case "repeat":
    case "repeat1":
      return {
        ...expression,
        expression: convertExpression(context, expression.expression),
      };
    case "separated":
      return {
        ...expression,
        item: convertExpression(context, expression.item),
        separator: convertExpression(context, expression.separator),
      };
    case "constructor":
      return convertExpression(context, expression.expression);
    case "expressionIsland":
      return convertExpression(context, expression.atom);
  }
}

function convertReference(
  context: ConversionContext,
  expression: Extract<AnalyzedSourceGrammarExpression, { kind: "ref" }>,
): ResolvedReference {
  if (expression.reference.kind === "skip") {
    context.diagnostics.push({
      code: "SKIP_TOKEN_REFERENCE",
      severity: "error",
      message:
        `Rule references skip declaration '${expression.name}'. Skip declarations are consumed as trivia and cannot appear in parser rules. Use a token declaration if ${expression.name} must be syntactically significant.`,
      span: expression.span,
    });
  }
  if (expression.reference.kind === "literal") {
    context.diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_EOF_REFERENCE",
      severity: "error",
      message:
        `Reference '${expression.name}' resolves to a grammar literal that the current Wasm parser plan does not encode as a named reference.`,
      span: expression.span,
    });
    return { kind: "unknown", name: expression.name };
  }
  return expression.reference;
}

function collectWasmSubsetDiagnostics(
  document: GrammarDocument,
  source: AnalyzerContext,
  diagnostics: Diagnostic[],
): void {
  const defaultMode = source.modes.find((mode) => mode.name === "default");
  if (defaultMode === undefined) {
    diagnostics.push({
      code: "GRAMMAR_INTERNAL_MISSING_DEFAULT_MODE",
      severity: "error",
      message: "Grammar analysis did not produce a default lexer mode.",
      span: document.span,
    });
  }
  const defaultModeId = defaultMode?.id;
  const checkExpressions = !source.depthExceeded &&
    (diagnostics.length > 0 || source.constructors.length > 0 ||
      source.expressionIslands.length > 0);
  for (const declaration of document.declarations) {
    if (declaration.kind !== "rule") {
      collectUnsupportedDeclarationDiagnostic(declaration, diagnostics);
      continue;
    }
    for (const annotation of declaration.annotations) {
      diagnostics.push({
        code: "GRAMMAR_UNSUPPORTED_SYNC_ANNOTATION",
        severity: "error",
        message:
          `Rule '${declaration.name}' declares sync recovery, but the current Wasm parser plan does not encode sync sets.`,
        span: annotation.span,
      });
    }
    if (checkExpressions) {
      collectExpressionSubsetDiagnostics(declaration.expression, diagnostics);
    }
  }
  for (const token of source.tokens) {
    collectTokenSubsetDiagnostics(token, defaultModeId, diagnostics);
  }
}

function collectUnsupportedDeclarationDiagnostic(
  declaration: GrammarDeclaration,
  diagnostics: Diagnostic[],
): void {
  if (declaration.kind === "mode") {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_LEXER_MODE_DECLARATION",
      severity: "error",
      message:
        `Lexer mode '${declaration.name}' cannot be encoded in the current Wasm parser plan.`,
      span: declaration.span,
    });
    return;
  }
  if (declaration.kind === "layout") {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_LAYOUT_DECLARATION",
      severity: "error",
      message:
        `Layout declaration '${declaration.name}' cannot be encoded in the current Wasm parser plan.`,
      span: declaration.span,
    });
    return;
  }
  if (declaration.kind === "import") {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_IMPORT_DECLARATION",
      severity: "error",
      message:
        `Import '${declaration.source}' must be composed before Wasm generation.`,
      span: declaration.span,
    });
    return;
  }
  if (declaration.kind === "extend") {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_EXTENSION_DECLARATION",
      severity: "error",
      message:
        `Extension for '${declaration.target}' must be composed before Wasm generation.`,
      span: declaration.span,
    });
  }
}

function collectTokenSubsetDiagnostics(
  token: AnalyzedSourceGrammarToken,
  defaultModeId: number | undefined,
  diagnostics: Diagnostic[],
): void {
  if (token.channel !== undefined) {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_TOKEN_CHANNEL",
      severity: "error",
      message:
        `Token '${token.name}' declares channel '${token.channel}', but the current Wasm parser plan has no channel model.`,
      span: token.span,
    });
  }
  if (defaultModeId !== undefined && token.modeId !== defaultModeId) {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_LEXER_MODE",
      severity: "error",
      message:
        `Token '${token.name}' is scoped to a non-default lexer mode, but the current Wasm parser plan is single-mode.`,
      span: token.span,
    });
  }
  if (token.transition !== undefined) {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_LEXER_MODE_TRANSITION",
      severity: "error",
      message:
        `Token '${token.name}' declares a lexer mode transition, but the current Wasm parser plan is single-mode.`,
      span: token.transition.span,
    });
  }
}

function collectExpressionSubsetDiagnostics(
  expression: GrammarExpression,
  diagnostics: Diagnostic[],
): void {
  if (expression.kind === "field") {
    collectExpressionSubsetDiagnostics(expression.expression, diagnostics);
    return;
  }
  if (expression.kind === "sequence") {
    for (const item of expression.items) {
      collectExpressionSubsetDiagnostics(item, diagnostics);
    }
    return;
  }
  if (expression.kind === "choice") {
    for (const option of expression.options) {
      collectExpressionSubsetDiagnostics(option, diagnostics);
    }
    return;
  }
  if (
    expression.kind === "optional" || expression.kind === "repeat" ||
    expression.kind === "repeat1"
  ) {
    collectExpressionSubsetDiagnostics(expression.expression, diagnostics);
    return;
  }
  if (expression.kind === "separated") {
    collectExpressionSubsetDiagnostics(expression.item, diagnostics);
    collectExpressionSubsetDiagnostics(expression.separator, diagnostics);
    return;
  }
  if (expression.kind === "constructor") {
    diagnostics.push({
      code: "GRAMMAR_AST_CONSTRUCTOR_IGNORED",
      severity: "warning",
      message:
        `AST constructor '${expression.name}' is accepted by the grammar frontend, but the current Wasm bundle only emits cursor-shaped parse results.`,
      span: expression.span,
    });
    collectExpressionSubsetDiagnostics(expression.expression, diagnostics);
    return;
  }
  if (expression.kind === "expressionIsland") {
    diagnostics.push({
      code: "GRAMMAR_UNSUPPORTED_EXPRESSION_ISLAND",
      severity: "error",
      message:
        "Pratt expression islands cannot be encoded in the current Wasm parser plan.",
      span: expression.span,
    });
  }
}

function selectedRootRule(
  sourceRootRule: SourceGrammarRuleId | undefined,
  rules: readonly AnalyzedRule[],
): RuleId {
  if (sourceRootRule !== undefined) {
    return sourceRootRule;
  }
  if (rules.length > 0) {
    return rules[0].id;
  }
  return 0;
}

function terminalPatternSource(pattern: GrammarTerminalPattern): string {
  if (pattern.kind === "regex") return pattern.pattern;
  return pattern.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
