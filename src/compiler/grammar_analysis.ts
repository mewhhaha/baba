import type {
  Diagnostic,
  GrammarDeclaration,
  GrammarDocument,
  GrammarExpression,
  GrammarExpressionOperator,
  GrammarRule,
  GrammarTerminalPattern,
  GrammarTokenDeclaration,
  SourceSpan,
} from "../ast.ts";
import type {
  AnalyzedGrammarConstructor,
  AnalyzedGrammarExpression,
  AnalyzedGrammarExpressionIsland,
  AnalyzedGrammarExtension,
  AnalyzedGrammarField,
  AnalyzedGrammarLiteral,
  AnalyzedGrammarMode,
  AnalyzedGrammarToken,
  GrammarConstructorId,
  GrammarExpressionId,
  GrammarExpressionIslandId,
  GrammarFieldId,
  GrammarLiteralId,
  GrammarModeId,
  GrammarResolvedReference,
  GrammarRuleId,
  GrammarTokenId,
  ResolvedGrammarRule,
} from "./grammar_ir.ts";

export interface AnalyzerContext {
  readonly diagnostics: Diagnostic[];
  readonly modes: AnalyzedGrammarMode[];
  readonly tokens: AnalyzedGrammarToken[];
  readonly rules: ResolvedGrammarRule[];
  readonly ruleDependents: GrammarRuleId[][];
  readonly literals: AnalyzedGrammarLiteral[];
  readonly expressionIslands: AnalyzedGrammarExpressionIsland[];
  readonly constructors: AnalyzedGrammarConstructor[];
  readonly fields: AnalyzedGrammarField[];
  readonly modulesByName: Map<string, SourceSpan>;
  readonly exportsByName: Map<string, SourceSpan>;
  readonly tokenSpansByMode: Map<string, SourceSpan>[];
  readonly tokensByName: Map<string, GrammarTokenId>;
  readonly modesByName: Map<string, GrammarModeId>;
  readonly rulesByName: Map<string, GrammarRuleId>;
  readonly syncByRuleName: Map<string, GrammarExpression>;
  readonly literalsByValue: Map<string, GrammarLiteralId>;
  readonly constructorIdsByShape: Map<string, GrammarConstructorId>;
  readonly fieldIdsByName: Map<string, GrammarFieldId>;
  readonly name: string;
  readonly extensions: AnalyzedGrammarExtension[];
  /** Forward edges and terminals in source order, excluding sync annotations. */
  readonly references: GrammarResolvedReference[][];
  readonly expressionDepthLimit: number;
  depthExceeded?: SourceSpan;
  nextExpressionId: GrammarExpressionId;
  currentRuleId: GrammarRuleId | undefined;
}

/** Resolve names and lower expressions once for both planning paths. */
export function resolveGrammar(
  grammar: GrammarDocument,
  expressionDepthLimit = Infinity,
): AnalyzerContext {
  const context = createAnalyzerContext(grammar, expressionDepthLimit);
  const rules: GrammarRule[] = [];
  const defaultMode = addMode(context, "default", grammar.span);

  for (const declaration of grammar.declarations) {
    collectTopLevelName(context, declaration, rules);
  }
  for (const declaration of grammar.declarations) {
    if (
      declaration.kind === "token" || declaration.kind === "skip" ||
      declaration.kind === "contextual"
    ) {
      collectToken(context, declaration, defaultMode);
    } else if (declaration.kind === "mode") {
      const modeId = addMode(context, declaration.name, declaration.span);
      for (const token of declaration.declarations) {
        collectToken(context, token, modeId);
      }
    }
  }
  // Source expression IDs reserve one leading slot per rule.
  context.nextExpressionId = rules.length;
  for (const rule of rules) collectRule(context, rule);

  for (const declaration of grammar.declarations) {
    if (declaration.kind === "extend") {
      const expression = analyzeExpression(context, declaration.expression);
      context.extensions.push({
        target: declaration.target,
        expression,
        span: declaration.span,
      });
      if (!context.rulesByName.has(declaration.target)) {
        diagnostic(
          context,
          "GRAMMAR_UNKNOWN_EXTENSION_TARGET",
          `Unknown extension target '${declaration.target}'.`,
          declaration.span,
        );
      }
    }
  }

  return context;
}

export function analyzeReachability(
  context: AnalyzerContext,
  requestedRoot: string | undefined,
  nullable?: ReadonlySet<GrammarRuleId>,
) {
  if (context.expressionIslands.length > 0) {
    if (!nullable) {
      nullable =
        matchingRules(context.rules, context.ruleDependents, expressionNullable)
          .members;
    }
    detectPrattLeftRecursion(context, nullable);
  }
  const rootRule = selectRootRule(context, requestedRoot);
  const reachableRules = new Set<GrammarRuleId>();
  if (rootRule !== undefined) reachableRules.add(rootRule);
  for (const id of reachableRules) {
    for (const ref of context.references[id]) {
      if (ref.kind === "rule") reachableRules.add(ref.ruleId);
    }
  }
  // Terminals keep declaration order, independent of the selected root.
  const reachableTokens = new Set<GrammarTokenId>();
  const reachableLiterals = new Set<GrammarLiteralId>();
  for (const rule of context.rules) {
    if (!reachableRules.has(rule.id)) continue;
    for (const ref of context.references[rule.id]) {
      if (ref.kind === "token") reachableTokens.add(ref.tokenId);
      else if (ref.kind === "literal") reachableLiterals.add(ref.literalId);
    }
  }
  return { rootRule, reachableRules, reachableTokens, reachableLiterals };
}

function createAnalyzerContext(
  grammar: GrammarDocument,
  expressionDepthLimit: number,
): AnalyzerContext {
  return {
    expressionDepthLimit,
    name: grammarName(grammar),
    extensions: [],
    references: [],
    diagnostics: [],
    modes: [],
    tokens: [],
    rules: [],
    ruleDependents: [],
    literals: [],
    expressionIslands: [],
    constructors: [],
    fields: [],
    modulesByName: new Map(),
    exportsByName: new Map(),
    tokenSpansByMode: [],
    tokensByName: new Map(),
    modesByName: new Map(),
    rulesByName: new Map(),
    syncByRuleName: new Map(),
    literalsByValue: new Map(),
    constructorIdsByShape: new Map(),
    fieldIdsByName: new Map(),
    nextExpressionId: 0,
    currentRuleId: undefined,
  };
}

function grammarName(grammar: GrammarDocument): string {
  if (grammar.name !== undefined) {
    return grammar.name;
  }
  return "";
}

function collectTopLevelName(
  context: AnalyzerContext,
  declaration: GrammarDeclaration,
  rules: GrammarRule[],
): void {
  if (declaration.kind === "rule") {
    if (isSyncOnlyRule(declaration)) {
      context.syncByRuleName.set(
        declaration.name,
        declaration.annotations[0].expression,
      );
      return;
    }
    const existing = context.rulesByName.get(declaration.name);
    if (existing !== undefined) {
      diagnostic(
        context,
        "GRAMMAR_DUPLICATE_RULE",
        `Duplicate rule '${declaration.name}'.`,
        declaration.span,
        rules[existing].span,
      );
      return;
    }
    context.rulesByName.set(declaration.name, rules.length);
    context.ruleDependents.push([]);
    context.references.push([]);
    rules.push(declaration);
  } else if (declaration.kind === "module") {
    collectNamedSpan(
      context,
      context.modulesByName,
      declaration.name,
      declaration.span,
      "GRAMMAR_DUPLICATE_MODULE",
    );
  } else if (declaration.kind === "export") {
    collectNamedSpan(
      context,
      context.exportsByName,
      declaration.name,
      declaration.span,
      "GRAMMAR_DUPLICATE_EXPORT",
    );
  }
}

function addMode(
  context: AnalyzerContext,
  name: string,
  span: SourceSpan,
): GrammarModeId {
  const existing = context.modesByName.get(name);
  if (existing !== undefined) {
    diagnostic(
      context,
      "GRAMMAR_DUPLICATE_MODE",
      `Duplicate lexer mode '${name}'.`,
      span,
      context.modes[existing].span,
    );
    return existing;
  }
  const id = context.modes.length;
  context.modesByName.set(name, id);
  context.modes.push({ id, name, span });
  context.tokenSpansByMode.push(new Map());
  return id;
}

function collectToken(
  context: AnalyzerContext,
  declaration: GrammarTokenDeclaration,
  fallbackModeId: GrammarModeId,
): void {
  let modeId = fallbackModeId;
  if (declaration.mode !== undefined) {
    const namedMode = context.modesByName.get(declaration.mode);
    if (namedMode === undefined) {
      diagnostic(
        context,
        "GRAMMAR_UNKNOWN_MODE",
        `Unknown lexer mode '${declaration.mode}'.`,
        declaration.span,
      );
    } else {
      modeId = namedMode;
    }
  }
  const spans = context.tokenSpansByMode[modeId];
  const existing = spans.get(declaration.name);
  if (existing !== undefined) {
    diagnostic(
      context,
      "GRAMMAR_DUPLICATE_TOKEN",
      `Duplicate token '${declaration.name}'.`,
      declaration.span,
      existing,
    );
    return;
  }
  spans.set(declaration.name, declaration.span);
  if (declaration.transition && declaration.transition.kind !== "pop") {
    const targetMode = context.modesByName.get(declaration.transition.mode);
    if (targetMode === undefined) {
      diagnostic(
        context,
        "GRAMMAR_UNKNOWN_MODE",
        `Unknown lexer mode '${declaration.transition.mode}'.`,
        declaration.transition.span,
      );
    }
  }
  const id = context.tokens.length;
  if (!context.tokensByName.has(declaration.name)) {
    context.tokensByName.set(declaration.name, id);
  }
  let priority = 0;
  if (declaration.priority !== undefined) {
    priority = declaration.priority;
  }
  context.tokens.push({
    id,
    name: declaration.name,
    kind: declaration.kind,
    pattern: declaration.pattern,
    priority,
    modeId,
    channel: declaration.channel,
    transition: declaration.transition,
    span: declaration.span,
  });
}

function collectRule(
  context: AnalyzerContext,
  declaration: GrammarRule,
): void {
  const ruleId = context.rules.length;
  let sync: AnalyzedGrammarExpression | undefined;
  if (declaration.annotations.length > 0) {
    sync = analyzeExpression(context, declaration.annotations[0].expression);
    validateSyncExpression(context, sync);
  } else {
    const syncExpression = context.syncByRuleName.get(declaration.name);
    if (syncExpression !== undefined) {
      sync = analyzeExpression(context, syncExpression);
      validateSyncExpression(context, sync);
    }
  }
  context.currentRuleId = ruleId;
  const expression = analyzeExpression(context, declaration.expression);
  context.currentRuleId = undefined;
  context.rules.push({
    id: ruleId,
    name: declaration.name,
    expression,
    sync,
    span: declaration.span,
  });
}

function isSyncOnlyRule(rule: GrammarRule): boolean {
  if (rule.annotations.length === 0) {
    return false;
  }
  if (rule.expression.kind !== "sequence") {
    return false;
  }
  return rule.expression.items.length === 0;
}

function analyzeExpression(
  context: AnalyzerContext,
  expression: GrammarExpression,
  depth = 1,
): AnalyzedGrammarExpression {
  const id = context.nextExpressionId++;
  if (context.depthExceeded || depth > context.expressionDepthLimit) {
    // Stop at the first out-of-budget node. The caller reports
    // the first such span and rejects the grammar before planning.
    if (!context.depthExceeded) context.depthExceeded = expression.span;
    return { id, kind: "sequence", items: [], span: expression.span };
  }
  if (expression.kind === "field") {
    collectField(context, expression.name, expression.span);
    return {
      id,
      kind: "field",
      name: expression.name,
      expression: analyzeExpression(context, expression.expression, depth + 1),
      span: expression.span,
    };
  }
  if (expression.kind === "ref") {
    const reference = resolveReference(
      context,
      expression.name,
      expression.span,
    );
    if (context.currentRuleId !== undefined) {
      context.references[context.currentRuleId].push(reference);
    }
    return {
      id,
      kind: "ref",
      name: expression.name,
      reference,
      span: expression.span,
    };
  }
  if (expression.kind === "literal") {
    const literalId = literalIdFor(context, expression.value, expression.span);
    const literal: AnalyzedGrammarExpression = {
      id,
      kind: "literal",
      value: expression.value,
      literalId,
      span: expression.span,
    };
    if (context.currentRuleId !== undefined) {
      context.references[context.currentRuleId].push(literal);
    }
    return literal;
  }
  if (expression.kind === "sequence") {
    return {
      id,
      kind: "sequence",
      items: expression.items.map((item) =>
        analyzeExpression(context, item, depth + 1)
      ),
      span: expression.span,
    };
  }
  if (expression.kind === "choice") {
    return {
      id,
      kind: "choice",
      options: expression.options.map((option) =>
        analyzeExpression(context, option, depth + 1)
      ),
      span: expression.span,
    };
  }
  if (
    expression.kind === "optional" || expression.kind === "repeat" ||
    expression.kind === "repeat1"
  ) {
    return {
      id,
      kind: expression.kind,
      expression: analyzeExpression(context, expression.expression, depth + 1),
      span: expression.span,
    };
  }
  if (expression.kind === "separated") {
    return {
      id,
      kind: "separated",
      item: analyzeExpression(context, expression.item, depth + 1),
      separator: analyzeExpression(context, expression.separator, depth + 1),
      span: expression.span,
    };
  }
  if (expression.kind === "constructor") {
    const innerExpression = analyzeExpression(
      context,
      expression.expression,
      depth + 1,
    );
    validateConstructorFields(
      context,
      expression.name,
      expression.arguments,
      innerExpression,
      expression.span,
    );
    const constructorId = constructorIdFor(
      context,
      expression.name,
      expression.arguments,
      expression.span,
    );
    return {
      id,
      kind: "constructor",
      expression: innerExpression,
      constructorId,
      span: expression.span,
    };
  }
  const atom = analyzeExpression(context, expression.atom, depth + 1);
  validateExpressionOperators(context, expression.operators);
  const islandId: GrammarExpressionIslandId = context.expressionIslands.length;
  let ruleId: GrammarRuleId = -1;
  if (context.currentRuleId !== undefined) {
    ruleId = context.currentRuleId;
  }
  context.expressionIslands.push({
    id: islandId,
    ruleId,
    atom,
    operators: expression.operators,
    span: expression.span,
  });
  return {
    id,
    kind: "expressionIsland",
    islandId,
    atom,
    span: expression.span,
  };
}

function resolveReference(
  context: AnalyzerContext,
  name: string,
  span: SourceSpan,
): GrammarResolvedReference {
  const ruleId = context.rulesByName.get(name);
  if (ruleId !== undefined) {
    const parent = context.currentRuleId;
    if (parent !== undefined) {
      const dependents = context.ruleDependents[ruleId];
      if (dependents.at(-1) !== parent) dependents.push(parent);
    }
    return { kind: "rule", ruleId };
  }
  const tokenId = context.tokensByName.get(name);
  if (tokenId !== undefined) {
    const token = context.tokens[tokenId];
    if (token.kind === "skip") {
      return { kind: "skip", tokenId };
    }
    return { kind: "token", tokenId };
  }
  if (name === "EOF") {
    const literalId = literalIdFor(context, "<EOF>", span);
    return { kind: "literal", literalId };
  }
  diagnostic(
    context,
    "GRAMMAR_UNKNOWN_REFERENCE",
    `Unknown reference '${name}'.`,
    span,
  );
  return { kind: "unknown", name };
}

function validateSyncExpression(
  context: AnalyzerContext,
  expression: AnalyzedGrammarExpression,
): void {
  if (expression.kind === "literal") {
    return;
  }
  if (expression.kind === "ref") {
    if (expression.reference.kind === "token") {
      return;
    }
    if (expression.reference.kind === "skip") {
      return;
    }
    if (expression.reference.kind === "literal") {
      return;
    }
    if (expression.reference.kind === "rule") {
      diagnostic(
        context,
        "GRAMMAR_INVALID_SYNC_REFERENCE",
        `Sync reference '${expression.name}' must resolve to a token, skip, literal, or EOF.`,
        expression.span,
      );
    }
    return;
  }
  if (expression.kind === "choice") {
    for (const option of expression.options) {
      validateSyncExpression(context, option);
    }
    return;
  }
  diagnostic(
    context,
    "GRAMMAR_INVALID_SYNC_DECLARATION",
    "Sync declarations must be a token, skip, literal, EOF, or a choice of those terminals.",
    expression.span,
  );
}

function validateConstructorFields(
  context: AnalyzerContext,
  constructorName: string,
  fields: readonly string[],
  expression: AnalyzedGrammarExpression,
  span: SourceSpan,
): void {
  const available = new Set<string>();
  collectConstructorFieldNames(expression, available);
  const seen = new Map<string, SourceSpan>();
  for (const field of fields) {
    const existing = seen.get(field);
    if (existing !== undefined) {
      diagnostic(
        context,
        "GRAMMAR_DUPLICATE_CONSTRUCTOR_FIELD",
        `Constructor '${constructorName}' lists field '${field}' more than once.`,
        span,
        existing,
      );
      continue;
    }
    seen.set(field, span);
    if (field === "text") {
      continue;
    }
    if (available.has(field)) {
      continue;
    }
    diagnostic(
      context,
      "GRAMMAR_INVALID_CONSTRUCTOR_FIELD",
      `Constructor '${constructorName}' references unknown field '${field}'.`,
      span,
    );
  }
}

function collectConstructorFieldNames(
  expression: AnalyzedGrammarExpression,
  fields: Set<string>,
): void {
  if (expression.kind === "field") {
    fields.add(expression.name);
    collectConstructorFieldNames(expression.expression, fields);
  } else if (expression.kind === "ref") {
    if (expression.reference.kind !== "unknown") {
      fields.add(expression.name);
    }
  } else if (expression.kind === "sequence") {
    for (const item of expression.items) {
      collectConstructorFieldNames(item, fields);
    }
  } else if (expression.kind === "choice") {
    for (const option of expression.options) {
      collectConstructorFieldNames(option, fields);
    }
  } else if (
    expression.kind === "optional" || expression.kind === "repeat" ||
    expression.kind === "repeat1" || expression.kind === "constructor"
  ) {
    collectConstructorFieldNames(expression.expression, fields);
  } else if (expression.kind === "separated") {
    collectConstructorFieldNames(expression.item, fields);
    collectConstructorFieldNames(expression.separator, fields);
  } else if (expression.kind === "expressionIsland") {
    collectConstructorFieldNames(expression.atom, fields);
  }
}

function validateExpressionOperators(
  context: AnalyzerContext,
  operators: readonly GrammarExpressionOperator[],
): void {
  const operatorsByShape = new Map<string, SourceSpan>();
  const precedenceByToken = new Map<string, GrammarExpressionOperator>();
  for (const operator of operators) {
    const tokenKey = terminalPatternKey(operator.token);
    const associativity = operator.associativity;
    let associativityKey = "";
    if (associativity !== undefined) {
      associativityKey = associativity;
    }
    const shapeKey =
      `${operator.kind}:${associativityKey}:${operator.precedence}:${tokenKey}`;
    const existing = operatorsByShape.get(shapeKey);
    if (existing !== undefined) {
      diagnostic(
        context,
        "GRAMMAR_DUPLICATE_PRECEDENCE",
        "Duplicate expression operator precedence declaration.",
        operator.span,
        existing,
      );
    } else {
      operatorsByShape.set(shapeKey, operator.span);
    }
    const tokenConflictKey = `${operator.kind}:${tokenKey}`;
    const conflicting = precedenceByToken.get(tokenConflictKey);
    if (conflicting === undefined) {
      precedenceByToken.set(tokenConflictKey, operator);
      continue;
    }
    if (conflicting.precedence !== operator.precedence) {
      diagnostic(
        context,
        "GRAMMAR_PRECEDENCE_CONFLICT",
        "Expression operator has conflicting precedence declarations.",
        operator.span,
        conflicting.span,
      );
    }
  }
}

function terminalPatternKey(pattern: GrammarTerminalPattern): string {
  if (pattern.kind === "literal") {
    return `literal:${pattern.value}`;
  }
  return `regex:${pattern.pattern}`;
}

/** Determine a monotone rule property. Only revisit parents of newly proven rules. */
export function matchingRules<E>(
  rules: readonly { id: GrammarRuleId; expression: E }[],
  dependents: readonly (readonly GrammarRuleId[])[],
  matches: (expression: E, known: ReadonlySet<GrammarRuleId>) => boolean,
) {
  const members = new Set<GrammarRuleId>();
  const queue = rules.map((rule) => rule.id);
  const queued = new Uint8Array(rules.length).fill(1);
  let iterations = 1;
  let head = 0;
  while (head < queue.length) {
    const end = queue.length;
    const before = members.size;
    while (head < end) {
      const id = queue[head++];
      queued[id] = 0;
      if (!matches(rules[id].expression, members)) continue;
      members.add(id);
      for (const parent of dependents[id]) {
        if (queued[parent] || members.has(parent)) continue;
        queued[parent] = 1;
        queue.push(parent);
      }
    }
    if (members.size !== before) iterations++;
  }
  return { members, iterations };
}

function detectPrattLeftRecursion(
  context: AnalyzerContext,
  nullableRules: ReadonlySet<GrammarRuleId>,
): void {
  const firstRefsByRule = new Map<
    GrammarRuleId,
    readonly GrammarRuleId[]
  >();
  for (const rule of context.rules) {
    firstRefsByRule.set(
      rule.id,
      firstRuleRefs(rule.expression, nullableRules),
    );
  }
  for (const island of context.expressionIslands) {
    if (island.ruleId < 0) {
      continue;
    }
    const roots = firstRuleRefs(island.atom, nullableRules);
    for (const root of roots) {
      const cycle = findRuleCycle(
        root,
        island.ruleId,
        firstRefsByRule,
        new Set(),
      );
      if (cycle === undefined) {
        continue;
      }
      const names = [context.rules[island.ruleId].name];
      for (const ruleId of cycle) {
        names.push(context.rules[ruleId].name);
      }
      diagnosticWithRelated(
        context,
        "EXPR_LEFT_RECURSION",
        `Expression atom rule is left-recursive through ${names.join(" -> ")}.`,
        island.span,
        cycle.map((ruleId) => context.rules[ruleId].span),
      );
      break;
    }
  }
}

function firstRuleRefs(
  expression: AnalyzedGrammarExpression,
  nullableRules: ReadonlySet<GrammarRuleId>,
): readonly GrammarRuleId[] {
  const refs = new Set<GrammarRuleId>();
  collectFirstRuleRefs(expression, nullableRules, refs);
  return [...refs];
}

function collectFirstRuleRefs(
  expression: AnalyzedGrammarExpression,
  nullableRules: ReadonlySet<GrammarRuleId>,
  refs: Set<GrammarRuleId>,
): void {
  if (expression.kind === "ref") {
    if (expression.reference.kind === "rule") {
      refs.add(expression.reference.ruleId);
    }
  } else if (expression.kind === "field" || expression.kind === "constructor") {
    collectFirstRuleRefs(expression.expression, nullableRules, refs);
  } else if (expression.kind === "choice") {
    for (const option of expression.options) {
      collectFirstRuleRefs(option, nullableRules, refs);
    }
  } else if (expression.kind === "sequence") {
    for (const item of expression.items) {
      collectFirstRuleRefs(item, nullableRules, refs);
      if (!expressionNullable(item, nullableRules)) {
        break;
      }
    }
  } else if (
    expression.kind === "optional" || expression.kind === "repeat" ||
    expression.kind === "repeat1"
  ) {
    collectFirstRuleRefs(expression.expression, nullableRules, refs);
  } else if (expression.kind === "separated") {
    collectFirstRuleRefs(expression.item, nullableRules, refs);
  } else if (expression.kind === "expressionIsland") {
    collectFirstRuleRefs(expression.atom, nullableRules, refs);
  }
}

function findRuleCycle(
  ruleId: GrammarRuleId,
  targetRuleId: GrammarRuleId,
  firstRefsByRule: ReadonlyMap<GrammarRuleId, readonly GrammarRuleId[]>,
  visited: Set<GrammarRuleId>,
): readonly GrammarRuleId[] | undefined {
  if (visited.has(ruleId)) {
    return undefined;
  }
  if (ruleId === targetRuleId) {
    return [ruleId];
  }
  visited.add(ruleId);
  const refs = firstRefsByRule.get(ruleId);
  if (refs === undefined) {
    throw new Error(`Missing first-reference graph for rule ${ruleId}.`);
  }
  for (const ref of refs) {
    const cycle = findRuleCycle(
      ref,
      targetRuleId,
      firstRefsByRule,
      visited,
    );
    if (cycle !== undefined) {
      return [ruleId, ...cycle];
    }
  }
  visited.delete(ruleId);
  return undefined;
}

export function expressionNullable(
  expression: AnalyzedGrammarExpression,
  nullableRules: ReadonlySet<GrammarRuleId>,
): boolean {
  if (expression.kind === "sequence") {
    return expression.items.every((item) =>
      expressionNullable(item, nullableRules)
    );
  }
  if (expression.kind === "choice") {
    return expression.options.some((option) =>
      expressionNullable(option, nullableRules)
    );
  }
  if (expression.kind === "optional" || expression.kind === "repeat") {
    return true;
  }
  if (expression.kind === "field" || expression.kind === "constructor") {
    return expressionNullable(expression.expression, nullableRules);
  }
  if (expression.kind === "ref" && expression.reference.kind === "rule") {
    return nullableRules.has(expression.reference.ruleId);
  }
  return false;
}

function selectRootRule(
  context: AnalyzerContext,
  requested: string | undefined,
): GrammarRuleId | undefined {
  if (requested !== undefined) {
    const root = context.rulesByName.get(requested);
    if (root === undefined) {
      diagnostic(
        context,
        "GRAMMAR_UNKNOWN_ROOT",
        `Unknown root rule '${requested}'.`,
        fallbackRootDiagnosticSpan(context),
      );
      return undefined;
    }
    return root;
  }
  if (context.rules.length === 0) {
    diagnostic(
      context,
      "GRAMMAR_MISSING_ROOT",
      "Grammar analysis requires at least one rule.",
      context.modes[0].span,
    );
    return undefined;
  }
  return context.rules[0].id;
}

function fallbackRootDiagnosticSpan(context: AnalyzerContext): SourceSpan {
  if (context.rules.length > 0) {
    return context.rules[0].span;
  }
  return context.modes[0].span;
}

function collectField(
  context: AnalyzerContext,
  name: string,
  span: SourceSpan,
): GrammarFieldId {
  const existing = context.fieldIdsByName.get(name);
  if (existing !== undefined) {
    return existing;
  }
  const id = context.fields.length;
  context.fieldIdsByName.set(name, id);
  context.fields.push({ id, name, span });
  return id;
}

function constructorIdFor(
  context: AnalyzerContext,
  name: string,
  fields: readonly string[],
  span: SourceSpan,
): GrammarConstructorId {
  const key = `${name}(${fields.join(",")})`;
  const existing = context.constructorIdsByShape.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const id = context.constructors.length;
  context.constructorIdsByShape.set(key, id);
  context.constructors.push({ id, name, fields, span });
  return id;
}

function literalIdFor(
  context: AnalyzerContext,
  value: string,
  span: SourceSpan,
): GrammarLiteralId {
  const existing = context.literalsByValue.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const id = context.literals.length;
  context.literalsByValue.set(value, id);
  context.literals.push({
    id,
    value,
    sourceOrder: id,
    span,
  });
  return id;
}

function collectNamedSpan(
  context: AnalyzerContext,
  map: Map<string, SourceSpan>,
  name: string,
  span: SourceSpan,
  duplicateCode: string,
): void {
  const existing = map.get(name);
  if (existing !== undefined) {
    diagnostic(
      context,
      duplicateCode,
      `Duplicate declaration '${name}'.`,
      span,
      existing,
    );
    return;
  }
  map.set(name, span);
}

export function diagnostic(
  context: AnalyzerContext,
  code: string,
  message: string,
  span: SourceSpan,
  relatedSpan?: SourceSpan,
): void {
  const diagnostic: Diagnostic = {
    code,
    severity: "error",
    message,
    span,
  };
  if (relatedSpan !== undefined) {
    diagnostic.related = [{
      message: "Original declaration.",
      span: relatedSpan,
    }];
  }
  context.diagnostics.push(diagnostic);
}

export function diagnosticWithRelated(
  context: AnalyzerContext,
  code: string,
  message: string,
  span: SourceSpan,
  relatedSpans: readonly SourceSpan[],
): void {
  const diagnostic: Diagnostic = {
    code,
    severity: "error",
    message,
    span,
  };
  if (relatedSpans.length > 0) {
    diagnostic.related = relatedSpans.map((relatedSpan) => ({
      message: "Related declaration.",
      span: relatedSpan,
    }));
  }
  context.diagnostics.push(diagnostic);
}
