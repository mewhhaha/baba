import { isError } from "../../errors.ts";
import type { Diagnostic, WasmRuntimePlanningOptions } from "../../ast.ts";
import type {
  AnalyzedGrammar,
  AnalyzedLiteral,
  AnalyzedToken,
} from "../../compiler/ir.ts";
import type { RegexAst } from "../../compiler/regex/ast.ts";
import {
  buildDfa,
  buildLiteralDfa,
  type Dfa,
  literalDfaStateCount,
} from "../../compiler/regex/dfa.ts";
import { dfaMatchesLiteral } from "../../compiler/regex/intersect.ts";
import {
  DEFAULT_REGEX_NESTING_LIMIT,
  enforceRegexAstNodeLimit,
  type RegexCompilerLimits,
  RegexResourceLimitError,
} from "../../compiler/regex/limits.ts";
import {
  buildLexerDfa,
  type LexerRegexSpec,
} from "../../compiler/regex/lexer.ts";
import {
  dfaOverlapWitness,
  dfaUncoveredWitness,
} from "../../compiler/regex/overlap.ts";
import { buildRegexNfa } from "../../compiler/regex/nfa.ts";
import {
  collectRuntimeTerminals,
  type RuntimeTerminals,
  type TerminalInfo,
} from "../../compiler/runtime_plan/terminals.ts";
import {
  type ContextualTrailingContextPlan,
  createRuntimeLexerPlan,
  type LexerPlan,
} from "./lexer_plan.ts";
import {
  collectRuleFieldSchemas,
  collectRuntimeFieldSymbols,
  type RuleFieldSchema,
  type RuntimeFieldSymbol,
} from "./field_schema.ts";

interface ParserContext {
  readonly actions: ReadonlyMap<number, ReadonlyMap<number, unknown>>;
  readonly diagnostics: readonly Diagnostic[];
}

export interface RuntimeLexerPlan {
  analyzed: AnalyzedGrammar;
  terminals: readonly TerminalInfo[];
  schemas: readonly RuleFieldSchema[];
  dfa: Dfa;
  lexer: LexerPlan;
  fields: readonly RuntimeFieldSymbol[];
  analysisStats: RuntimeParserAnalysisStatistics;
  diagnostics: readonly Diagnostic[];
}

export interface RuntimeParserAnalysisStatistics {
  readonly regexAstNodes: number;
  readonly regexNfaStates: number;
  readonly regexDfaStates: number;
  readonly regexDfaTransitions: number;
  readonly combinedLexerDfaStates: number;
  readonly combinedLexerDfaTransitions: number;
  readonly tokenOverlapPairsCompared: number;
  readonly literalOverlapPairsCompared: number;
  readonly shadowingAnalyses: number;
  readonly diagnosticsEmitted: number;
  readonly diagnosticsSuppressed: number;
}

export interface RuntimeParserPlanningOptions
  extends WasmRuntimePlanningOptions {
  parserStateLimit?: number;
  parserItemLimit?: number;
  lrClosureWorkLimit?: number;
  parserTableEntryLimit?: number;
}

export interface RuntimeParserTargetConfig {
  backend: string;
  codePrefix: string;
  label: string;
}

export type RuntimePlanningStage =
  | "regex-automata"
  | "literal-overlap"
  | "combined-lexer-dfa"
  | "terminal-lowering"
  | "bnf-lowering"
  | "lr-table"
  | "token-overlap"
  | "token-shadowing"
  | "unused-skips"
  | "lexer-encoding"
  | "portable-encoding"
  | "portable-metadata";

export interface RuntimePlanningMeasurement {
  readonly stage: RuntimePlanningStage;
  readonly durationMs: number;
}

export type RuntimePlanningObserver = (
  measurement: RuntimePlanningMeasurement,
) => void;

export const WASM_RUNTIME_TARGET_CONFIG: RuntimeParserTargetConfig = {
  backend: "wasm",
  codePrefix: "WASM",
  label: "Wasm runtime",
};

const DEFAULT_LEXER_STATE_LIMIT = 50_000;
const DEFAULT_REGEX_AST_NODE_LIMIT = 100_000;
const DEFAULT_REGEX_BOUNDED_REPEAT_LIMIT = 10_000;
const DEFAULT_REGEX_NFA_STATE_LIMIT = 100_000;
const DEFAULT_REGEX_DFA_STATE_LIMIT = 50_000;
const DEFAULT_REGEX_OVERLAP_STATE_LIMIT = 250_000;

type PlanningDiagnostics = ReturnType<typeof runtimeDiagnostics>;

type LexerTables = Pick<RuntimeLexerPlan, "dfa" | "lexer" | "analysisStats">;

export interface RuntimeLexerCache {
  entry?: {
    key: ReturnType<typeof lexerKey>;
    tables: LexerTables;
    regexAnalysis?: ReturnType<typeof analyzeRuntimeRegexes>;
  };
}

// The key retains only primitives. The complete pattern source includes
// contextual assertions. Rule and span data must always come from this revision.
function lexerKey(
  analyzed: AnalyzedGrammar,
  options: RuntimeParserPlanningOptions,
) {
  const tokens: unknown[] = [];
  for (const [name] of runtimeLimits) tokens.push(options[name]);
  for (const token of analyzed.tokens) {
    tokens.push(
      token.id,
      token.name,
      token.kind,
      token.patternSource,
      token.priority,
      token.declarationOrder,
      analyzed.reachableTokens.has(token.id),
    );
  }
  const literals: unknown[] = [];
  for (const literal of analyzed.literals) {
    literals.push(
      literal.id,
      literal.value,
      literal.sourceOrder,
      analyzed.reachableLiterals.has(literal.id),
    );
  }
  return { tokens, literals };
}

function sameKey(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Only the portable target supplies parser states for contextual overlap analysis. */
export function planRuntimeLexer<T extends { lr: ParserContext }>(
  analyzed: AnalyzedGrammar,
  options: RuntimeParserPlanningOptions = {},
  {
    observe,
    config = WASM_RUNTIME_TARGET_CONFIG,
    buildParser,
    cache,
    diagnosticsOnly,
  }: {
    diagnosticsOnly?: boolean;
    observe?: RuntimePlanningObserver;
    config?: RuntimeParserTargetConfig;
    buildParser?: (terminals: RuntimeTerminals) => T;
    cache?: RuntimeLexerCache;
  } = {},
): (RuntimeLexerPlan & { parser: T | undefined }) | {
  diagnostics: readonly Diagnostic[];
} {
  const diagnostics = runtimeDiagnostics(options, config);
  runtimeOptionsDiagnostics(options, diagnostics);
  if (diagnostics.failed) return { diagnostics: diagnostics.finish() };
  let key;
  let regexAnalysis: ReturnType<typeof analyzeRuntimeRegexes> | undefined;
  if (cache && !buildParser) {
    key = lexerKey(analyzed, options);
    const previous = cache.entry;
    const sameTokens = previous && sameKey(key.tokens, previous.key.tokens);
    if (sameTokens) regexAnalysis = previous.regexAnalysis;
    if (sameTokens && sameKey(key.literals, previous.key.literals)) {
      const { terminals, diagnostics: errors } = collectRuntimeTerminals(
        analyzed,
      );
      if (errors.length || diagnosticsOnly) {
        for (const error of errors) {
          diagnostics.push(retargetRuntimeDiagnostic(error, config));
        }
        return { diagnostics: diagnostics.finish() };
      }
      return materialize(previous.tables, terminals, undefined, errors);
    }
    cache.entry = undefined;
  }
  const regexLimits = runtimeRegexLimits(options);
  let stageStarted = 0;
  function mark(stage?: RuntimePlanningStage) {
    if (!observe) return;
    if (stage) observe({ stage, durationMs: performance.now() - stageStarted });
    stageStarted = performance.now();
  }

  mark();
  const tokens = analyzed.tokens.filter((token) =>
    token.kind === "skip" || analyzed.reachableTokens.has(token.id)
  );
  if (regexAnalysis === undefined) {
    regexAnalysis = analyzeRuntimeRegexes(tokens, regexLimits, diagnostics);
  }
  mark("regex-automata");
  const { dfaStateLimit, overlapProductStateLimit } = regexLimits;
  const useCombined = overlapProductStateLimit === undefined ||
    (dfaStateLimit !== undefined && overlapProductStateLimit >= dfaStateLimit);
  const literalAnalysis = analyzeRuntimeLiterals(
    diagnostics,
    analyzed,
    regexLimits,
    useCombined,
  );
  const { literals } = literalAnalysis;
  const overlapBudget = createOverlapPairBudget(options, config);
  runtimeLiteralOverlapDiagnostics(
    diagnostics,
    tokens,
    literals,
    regexAnalysis.dfaByTokenId,
    regexLimits,
    overlapBudget,
  );
  const literalOverlapPairsCompared = overlapBudget.pairs;
  mark("literal-overlap");
  if (diagnostics.failed) {
    return { diagnostics: diagnostics.finish() };
  }

  mark();
  const dfaAnalysis = compileLexer(
    diagnostics,
    tokens,
    literals,
    options,
    regexLimits,
  );
  mark("combined-lexer-dfa");
  if (!dfaAnalysis) return { diagnostics: diagnostics.finish() };
  const { dfa, combinedLexerDfaTransitions } = dfaAnalysis;

  mark();
  const terminalIndex = collectRuntimeTerminals(analyzed);
  if (!buildParser) mark("terminal-lowering");
  for (const diagnostic of terminalIndex.diagnostics) {
    diagnostics.push(retargetRuntimeDiagnostic(diagnostic, config));
  }
  if (diagnostics.failed) {
    return { diagnostics: diagnostics.finish() };
  }

  const parser = buildParser?.(terminalIndex);
  const lr = parser?.lr;
  if (lr) {
    for (const diagnostic of lr.diagnostics) {
      diagnostics.push(retargetRuntimeDiagnostic(diagnostic, config));
    }
  }
  mark();
  const matches = lexerMatches(tokens, dfa, useCombined);
  runtimeTokenOverlapDiagnostics(
    diagnostics,
    tokens,
    matches.overlaps,
    regexAnalysis.dfaByTokenId,
    regexLimits,
    overlapBudget,
    terminalIndex,
    lr,
  );
  mark("token-overlap");
  if (overlapBudget.exhausted) {
    return { diagnostics: diagnostics.finish() };
  }
  const checkCoverage = (skip: boolean) =>
    runtimeShadowedTokenDiagnostics(
      diagnostics,
      tokens,
      literalAnalysis,
      matches,
      skip,
      regexAnalysis.dfaByTokenId,
      regexLimits,
      terminalIndex,
      lr,
    );
  let shadowingAnalyses = checkCoverage(false);
  mark("token-shadowing");
  shadowingAnalyses += checkCoverage(true);
  mark("unused-skips");
  if (diagnostics.failed || (diagnosticsOnly && !cache)) {
    return { diagnostics: diagnostics.finish() };
  }

  mark();
  const lexer = createRuntimeLexerPlan(
    analyzed,
    terminalIndex,
    dfa,
    regexAnalysis.trailingContextByTokenId,
  );
  const cappedDiagnostics = diagnostics.finish();
  const tables = {
    dfa,
    lexer,
    analysisStats: {
      ...regexAnalysis.stats,
      combinedLexerDfaStates: dfa.states.length,
      combinedLexerDfaTransitions,
      tokenOverlapPairsCompared: overlapBudget.pairs -
        literalOverlapPairsCompared,
      literalOverlapPairsCompared,
      shadowingAnalyses,
      diagnosticsEmitted: cappedDiagnostics.length,
      diagnosticsSuppressed: diagnostics.suppressed,
    },
  };
  if (cache && key !== undefined && cappedDiagnostics.length === 0) {
    cache.entry = { key, tables };
    // Small token DFAs can survive keyword edits. Bound their combined
    // transitions and worst-case NFA membership lists independently of input.
    const { regexNfaStates, regexDfaStates, regexDfaTransitions } =
      regexAnalysis.stats;
    if (regexNfaStates * regexDfaStates + regexDfaTransitions <= 16_384) {
      cache.entry.regexAnalysis = regexAnalysis;
    }
  }
  if (diagnosticsOnly) return { diagnostics: cappedDiagnostics };
  const result = materialize(
    tables,
    terminalIndex.terminals,
    parser,
    cappedDiagnostics,
  );
  if (!parser) mark("lexer-encoding");
  return result;

  function materialize(
    tables: LexerTables,
    terminals: readonly TerminalInfo[],
    parser: T | undefined,
    diagnostics: readonly Diagnostic[],
  ) {
    const schemas = collectRuleFieldSchemas(analyzed);
    return {
      analyzed,
      terminals,
      schemas,
      parser,
      ...tables,
      fields: collectRuntimeFieldSymbols(schemas),
      diagnostics,
    };
  }
}

function retargetRuntimeDiagnostic(
  diagnostic: Diagnostic,
  config: RuntimeParserTargetConfig,
): Diagnostic {
  let { code } = diagnostic;
  if (code.startsWith("TS_")) code = config.codePrefix + code.slice(2);
  return { ...diagnostic, backend: config.backend, code };
}

function runtimeLexerSpecs(
  tokens: readonly AnalyzedToken[],
  literals: readonly AnalyzedLiteral[],
): LexerRegexSpec[] {
  const specs: LexerRegexSpec[] = [];
  for (const token of tokens) {
    specs.push({
      ast: token.pattern,
      type: "named",
      priority: token.priority,
      order: token.declarationOrder,
      contextual: token.kind === "contextual",
    });
  }
  for (const literal of literals) {
    specs.push({
      ast: literal.value,
      type: "literal",
      priority: 0,
      order: literal.sourceOrder,
      contextual: false,
    });
  }
  return specs;
}

function analyzeRuntimeRegexes(
  tokens: readonly AnalyzedToken[],
  limits: RegexCompilerLimits,
  diagnostics: PlanningDiagnostics,
) {
  const dfaByTokenId = new Map<number, Dfa>();
  const trailingContextByTokenId = new Map<
    number,
    ContextualTrailingContextPlan
  >();
  let regexAstNodes = 0;
  let regexNfaStates = 0;
  let regexDfaStates = 0;
  let regexDfaTransitions = 0;
  function compile(ast: RegexAst): Dfa {
    regexAstNodes += enforceRegexAstNodeLimit(ast, limits);
    const nfa = buildRegexNfa(ast, 0, limits);
    regexNfaStates += nfa.states.length;
    const dfa = buildDfa(nfa, undefined, limits);
    regexDfaStates += dfa.states.length;
    regexDfaTransitions += countDfaTransitions(dfa);
    return dfa;
  }
  for (const token of tokens) {
    try {
      dfaByTokenId.set(token.id, compile(token.pattern));
      if (token.trailingContext !== undefined) {
        const { followedBy, followedByEof, notFollowedBy, excludedWords } =
          token.trailingContext;
        trailingContextByTokenId.set(token.id, {
          followedBy: followedBy && compile(followedBy),
          followedByEof,
          notFollowedBy: notFollowedBy && compile(notFollowedBy),
          excludedWords,
        });
      }
    } catch (error) {
      diagnostics.push(
        regexLimitDiagnostic(error, diagnostics.config, token.span),
      );
    }
  }
  return {
    dfaByTokenId,
    trailingContextByTokenId,
    stats: {
      regexAstNodes,
      regexNfaStates,
      regexDfaStates,
      regexDfaTransitions,
    },
  };
}

// Every product state visited by an overlap or coverage check is a
// projection of a reachable combined DFA state before minimization. A
// smaller overlap budget still needs the individual searches to preserve
// the exact point where the limit is reached.
function lexerMatches(
  tokens: readonly AnalyzedToken[],
  dfa: Dfa,
  useCombined: boolean,
) {
  let first = tokens[0];
  for (const token of tokens) {
    if (compareNamedTokenToToken(token, first) < 0) first = token;
  }
  if (!useCombined || !tokens.length) return { first };
  const selected = new Uint8Array(tokens.length);
  const low = new Uint32Array(tokens.length).fill(tokens.length);
  const high = new Uint32Array(tokens.length);
  for (const { accepts, selectedAccept } of dfa.states) {
    if (selectedAccept !== null && selectedAccept < tokens.length) {
      selected[selectedAccept] = 1;
    }
    // Accepts are sorted by specification index, with all literals last.
    // Bound the possible partners of each left token. A shared
    // identifier pattern can precede or follow thousands of keywords.
    let next = -1;
    let last = -1;
    for (let i = accepts.length - 1; i >= 0; i--) {
      const index = accepts[i];
      if (index >= tokens.length || tokens[index].kind === "contextual") {
        continue;
      }
      if (next === -1) {
        last = index;
      } else {
        low[index] = Math.min(low[index], next);
        high[index] = Math.max(high[index], last + 1);
      }
      next = index;
    }
  }
  return { first, selected, overlaps: { low, high } };
}

function runtimeTokenOverlapDiagnostics(
  diagnostics: PlanningDiagnostics,
  tokens: readonly AnalyzedToken[],
  overlaps: ReturnType<typeof lexerMatches>["overlaps"],
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  limits: RegexCompilerLimits,
  overlapBudget: ReturnType<typeof createOverlapPairBudget>,
  terminalIndex: RuntimeTerminals,
  lr: ParserContext | undefined,
): void {
  const { config } = diagnostics;
  for (let leftIndex = 0; leftIndex < tokens.length; leftIndex++) {
    // All pairs count against the budget, even ones proven disjoint.
    let start = leftIndex + 1;
    const stop = start + overlapBudget.take(tokens.length - start);
    let end = stop;
    if (overlaps) {
      start = overlaps.low[leftIndex];
      end = Math.min(end, overlaps.high[leftIndex]);
    }
    const left = tokens[leftIndex];
    const leftDfa = dfaByTokenId.get(left.id);
    if (!leftDfa) throw new Error("Missing token DFA for " + left.name);
    for (let rightIndex = start; rightIndex < end; rightIndex++) {
      const right = tokens[rightIndex];
      if (overlaps && right.kind === "contextual") continue;
      const rightDfa = dfaByTokenId.get(right.id);
      if (!rightDfa) throw new Error("Missing token DFA for " + right.name);
      let witness: string | null;
      try {
        witness = dfaOverlapWitness(leftDfa, rightDfa, limits);
      } catch (error) {
        diagnostics.push(regexLimitDiagnostic(error, config, right.span));
        continue;
      }
      if (!witness) continue;
      if (left.kind === "contextual" || right.kind === "contextual") {
        continue;
      }
      if (diagnostics.omit()) continue;
      let selected = right;
      if (compareNamedTokenToToken(left, right) < 0) selected = left;
      let shadowed = left;
      if (selected === left) shadowed = right;
      const skipOnly = left.kind === "skip" && right.kind === "skip";
      const mainTokenOnly = left.kind !== "skip" && right.kind !== "skip";
      const distinguishable = mainTokenOnly &&
        terminalsAreContextuallyDistinguishable(
          terminalIndex.byTokenId.get(left.id),
          terminalIndex.byTokenId.get(right.id),
          lr,
        );
      const overlap = `${tokenLabel(left)} and ${
        tokenLabel(right)
      } can both match ${JSON.stringify(witness)}.`;
      const selection = `${tokenLabel(selected)} before ${
        tokenLabel(shadowed)
      }`;
      const related = overlapRelated(left, right);
      if (left.priority !== right.priority) {
        let span = shadowed.span;
        let severity: "error" | "warning" = "warning";
        let reason: string;
        if (skipOnly) {
          reason = " for this trivia input.";
        } else if (selected.kind === "skip") {
          severity = "error";
          span = selected.span;
          reason = `, so ${
            tokenLabel(shadowed)
          } cannot reach the parser for this input.`;
        } else if (shadowed.kind === "skip") {
          reason =
            `; the parser token remains reachable, but this input is not trivia for the ${config.label}.`;
        } else {
          let context =
            "The lexer priority is the only distinction for this witness.";
          if (distinguishable) {
            context = `Contextual parse() can still select ${
              tokenLabel(shadowed)
            } when the LR parser state expects it separately.`;
          } else if (lr) {
            context =
              "The LR table has no state pair that expects these tokens separately; the explicit priority is the only portable distinction for this witness.";
          }
          reason = " with standalone lex(). " + context;
        }
        diagnostics.push(targetDiagnostic(
          config,
          "LEXER_TOKEN_OVERLAP",
          severity,
          `${overlap} Priority ${selected.priority} selects ${selection}${reason}`,
          { span, related },
        ));
        continue;
      }
      let severity: "error" | "warning" = "error";
      if (skipOnly || distinguishable) severity = "warning";
      let selectionReason = "";
      if (distinguishable) {
        selectionReason =
          "; contextual parse() may choose another main token when the parser state expects it separately";
      } else if (mainTokenOnly && lr !== undefined) {
        selectionReason =
          ". The LR table has no state pair that expects these tokens separately, so contextual parse() cannot distinguish them. Add an explicit priority if one token should win, merge the tokens, or change the grammar so each token is expected in a distinct parser context";
      } else if (mainTokenOnly) {
        selectionReason =
          ". Add an explicit priority if one token should win, merge the tokens, or make their languages disjoint";
      }
      diagnostics.push(targetDiagnostic(
        config,
        "LEXER_TOKEN_OVERLAP",
        severity,
        `${overlap} The standalone lexer would select ${selection} for this input by declaration order${selectionReason}.`,
        { span: right.span, related },
      ));
    }
    if (stop < tokens.length) {
      diagnostics.push(overlapBudget.reject(tokens[stop].span));
      return;
    }
  }
}

function runtimeShadowedTokenDiagnostics(
  diagnostics: PlanningDiagnostics,
  tokens: readonly AnalyzedToken[],
  { literals, dfaByLiteralId }: ReturnType<typeof analyzeRuntimeLiterals>,
  { first, selected }: ReturnType<typeof lexerMatches>,
  skip: boolean,
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  limits: RegexCompilerLimits,
  terminalIndex: RuntimeTerminals,
  lr: ParserContext | undefined,
): number {
  const { config } = diagnostics;
  let analyses = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind === "contextual" || (token.kind === "skip") !== skip) {
      continue;
    }
    if (token === first && (token.priority > 0 || !literals.length)) {
      continue;
    }
    analyses++;
    if (selected && selected[i]) continue;
    const candidates: (AnalyzedToken | AnalyzedLiteral)[] = tokens.filter(
      (other) => compareNamedTokenToToken(other, token) < 0,
    );
    if (token.priority <= 0) {
      for (const literal of literals) candidates.push(literal);
    }
    if (!selected) {
      const tokenDfa = dfaByTokenId.get(token.id);
      if (!tokenDfa) throw new Error("Missing token DFA for " + token.name);
      const covering = candidates.map((candidate) => {
        let dfa;
        if ("kind" in candidate) dfa = dfaByTokenId.get(candidate.id);
        else dfa = dfaByLiteralId.get(candidate.id);
        if (!dfa) {
          throw new Error("Missing covering DFA for candidate " + candidate.id);
        }
        return dfa;
      });
      try {
        if (dfaUncoveredWitness(tokenDfa, covering, limits) !== null) continue;
      } catch (error) {
        diagnostics.push(regexLimitDiagnostic(error, config, token.span));
        continue;
      }
    }
    const related = candidates.slice(0, 5).map((candidate) => {
      let label;
      if ("kind" in candidate) label = tokenLabel(candidate);
      else label = `literal ${JSON.stringify(candidate.value)}`;
      return { message: `Covering candidate: ${label}`, span: candidate.span };
    });
    if (skip) {
      diagnostics.push(targetDiagnostic(
        config,
        "UNUSED_SKIP_DECLARATION",
        "warning",
        `${
          tokenLabel(token)
        } is completely shadowed by higher-precedence lexer candidates and is never emitted as ${config.label} trivia.`,
        { span: token.span, related },
      ));
      continue;
    }
    const tokenTerminal = terminalIndex.byTokenId.get(token.id);
    const contextual = lr && candidates.some((candidate) => {
      let terminal;
      if ("kind" in candidate) {
        terminal = terminalIndex.byTokenId.get(candidate.id);
      } else terminal = terminalIndex.byLiteralId.get(candidate.id);
      return terminalsAreContextuallyDistinguishable(
        tokenTerminal,
        terminal,
        lr,
      );
    });
    let recoveryMessage =
      " The standalone lexer cannot recover it from the covering candidates.";
    if (contextual) {
      recoveryMessage =
        " Contextual parse() can still recover it in parser states that expect the shadowed token separately.";
    } else if (lr !== undefined) {
      recoveryMessage =
        " No parser context can recover it from the covering candidates.";
    }
    diagnostics.push(targetDiagnostic(
      config,
      "SHADOWED_TOKEN_LANGUAGE",
      "warning",
      `${
        tokenLabel(token)
      } is completely shadowed by higher-precedence lexer candidates under standalone lex() and cannot be emitted globally.${recoveryMessage}`,
      { span: token.span, related },
    ));
  }
  return analyses;
}

function analyzeRuntimeLiterals(
  diagnostics: PlanningDiagnostics,
  analyzed: AnalyzedGrammar,
  limits: RegexCompilerLimits,
  useCombined: boolean,
) {
  const { config } = diagnostics;
  const failures: Diagnostic[] = [];
  const literals: AnalyzedLiteral[] = [];
  const dfaByLiteralId = new Map<number, Dfa>();
  for (const literal of analyzed.literals) {
    if (!analyzed.reachableLiterals.has(literal.id)) continue;
    if (literal.value.length === 0) {
      diagnostics.push(targetDiagnostic(
        config,
        "LEXER_GENERATION_ERROR",
        "error",
        `The ${config.label} target cannot generate a zero-length literal token.`,
        { span: literal.span },
      ));
    }
    try {
      if (useCombined) {
        literalDfaStateCount(literal.value, limits);
      } else {
        dfaByLiteralId.set(literal.id, buildLiteralDfa(literal.value, limits));
      }
      literals.push(literal);
    } catch (error) {
      failures.push(regexLimitDiagnostic(error, config, literal.span));
    }
  }
  for (const failure of failures) diagnostics.push(failure);
  return { literals, dfaByLiteralId };
}

function terminalsAreContextuallyDistinguishable(
  leftTerminal: number | undefined,
  rightTerminal: number | undefined,
  lr: ParserContext | undefined,
): boolean {
  if (leftTerminal === undefined || rightTerminal === undefined || !lr) {
    return false;
  }
  let leftOnly = false;
  let rightOnly = false;
  for (const row of lr.actions.values()) {
    const hasLeft = row.has(leftTerminal);
    const hasRight = row.has(rightTerminal);
    leftOnly ||= hasLeft && !hasRight;
    rightOnly ||= hasRight && !hasLeft;
    if (leftOnly && rightOnly) return true;
  }
  return false;
}

function runtimeLiteralOverlapDiagnostics(
  diagnostics: PlanningDiagnostics,
  tokens: readonly AnalyzedToken[],
  literals: readonly AnalyzedLiteral[],
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  limits: RegexCompilerLimits,
  overlapBudget: ReturnType<typeof createOverlapPairBudget>,
): void {
  const { config } = diagnostics;
  for (const token of tokens) {
    if (
      token.kind !== "skip" && (token.kind !== "token" || token.priority <= 0)
    ) continue;
    const tokenDfa = dfaByTokenId.get(token.id);
    if (!tokenDfa) continue;
    for (const literal of literals) {
      if (!overlapBudget.take(1)) {
        diagnostics.push(overlapBudget.reject(literal.span));
        return;
      }
      let witness: string | null;
      try {
        witness = dfaMatchesLiteral(tokenDfa, literal.value, limits);
      } catch (error) {
        diagnostics.push(regexLimitDiagnostic(error, config, token.span));
        continue;
      }
      if (!witness || diagnostics.omit()) continue;
      let reason: string;
      if (token.kind === "skip") {
        reason =
          "Trivia cannot overlap a reachable literal because that literal may be skipped before the parser can consume it.";
      } else {
        reason = `Priority ${token.priority} would select ${
          tokenLabel(token)
        } before the literal, making the literal unavailable for this input.`;
      }
      diagnostics.push(targetDiagnostic(
        config,
        "LEXER_TOKEN_OVERLAP",
        "error",
        `${tokenLabel(token)} and literal ${
          JSON.stringify(literal.value)
        } can both match ${JSON.stringify(witness)}. ${reason}`,
        {
          span: token.span,
          related: tokenLiteralOverlapRelated(token, literal),
        },
      ));
    }
  }
}

function compileLexer(
  diagnostics: PlanningDiagnostics,
  tokens: readonly AnalyzedToken[],
  literals: readonly AnalyzedLiteral[],
  { lexerStateLimit: limit = DEFAULT_LEXER_STATE_LIMIT }:
    RuntimeParserPlanningOptions,
  limits: RegexCompilerLimits,
) {
  const { config } = diagnostics;
  let dfa: Dfa;
  try {
    dfa = buildLexerDfa(runtimeLexerSpecs(tokens, literals), limits);
  } catch (error) {
    diagnostics.push(regexLimitDiagnostic(error, config));
    return;
  }
  if (dfa.states.length > limit) {
    diagnostics.push(targetDiagnostic(
      config,
      "LEXER_STATE_LIMIT",
      "error",
      `The ${config.label} lexer generated ${dfa.states.length} DFA states, exceeding the configured limit (${limit}).`,
    ));
    return;
  }
  return { dfa, combinedLexerDfaTransitions: countDfaTransitions(dfa) };
}

const runtimeLimits: readonly [keyof RuntimeParserPlanningOptions, string][] = [
  ["lexerStateLimit", "LEXER_STATE_LIMIT"],
  ["regexSourceLengthLimit", "REGEX_SOURCE_LIMIT"],
  ["regexNestingLimit", "REGEX_NESTING_LIMIT"],
  ["regexAstNodeLimit", "REGEX_AST_NODE_LIMIT"],
  ["regexBoundedRepeatLimit", "REGEX_REPEAT_EXPANSION_LIMIT"],
  ["regexNfaStateLimit", "REGEX_NFA_STATE_LIMIT"],
  ["regexDfaStateLimit", "REGEX_DFA_STATE_LIMIT"],
  ["regexOverlapStateLimit", "REGEX_OVERLAP_WORK_LIMIT"],
  ["regexOverlapPairLimit", "REGEX_OVERLAP_WORK_LIMIT"],
  ["grammarExpressionDepthLimit", "GRAMMAR_EXPRESSION_DEPTH_LIMIT"],
  ["lrClosureWorkLimit", "LR_CLOSURE_WORK_LIMIT"],
  ["parserStateLimit", "PARSER_STATE_LIMIT"],
  ["parserItemLimit", "PARSER_ITEM_LIMIT"],
  ["parserTableEntryLimit", "PARSER_TABLE_ENTRY_LIMIT"],
  ["diagnosticLimit", "DIAGNOSTIC_LIMIT_REACHED"],
];

function runtimeOptionsDiagnostics(
  options: RuntimeParserPlanningOptions,
  diagnostics: PlanningDiagnostics,
): void {
  const { config } = diagnostics;
  for (const [name, code] of runtimeLimits) {
    const value = options[name];
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    ) {
      diagnostics.push(
        targetDiagnostic(
          config,
          code,
          "error",
          name + " must be a positive integer.",
        ),
      );
    }
  }
}

function createOverlapPairBudget(
  { regexOverlapPairLimit: limit }: RuntimeParserPlanningOptions,
  config: RuntimeParserTargetConfig,
) {
  return {
    pairs: 0,
    exhausted: false,
    take(count: number) {
      if (limit !== undefined) count = Math.min(limit - this.pairs, count);
      this.pairs += count;
      return count;
    },
    reject(span: Diagnostic["span"]): Diagnostic {
      this.exhausted = true;
      return targetDiagnostic(
        config,
        "REGEX_OVERLAP_WORK_LIMIT",
        "error",
        `${config.label} overlap analysis compared ${this.pairs} token/literal pairs, reaching regexOverlapPairLimit (${limit}).`,
        { span },
      );
    },
  };
}

function runtimeDiagnostics(
  { diagnosticLimit: limit }: RuntimeParserPlanningOptions,
  config: RuntimeParserTargetConfig,
) {
  const visible: Diagnostic[] = [];
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    limit = undefined;
  }
  return {
    config,
    failed: false,
    suppressed: 0,
    // Once a full set includes the first error, subsequent overlap
    // messages can be counted without formatting their witnesses.
    omit(): boolean {
      if (!this.failed || !this.suppressed) return false;
      this.suppressed++;
      return true;
    },
    push(diagnostic: Diagnostic) {
      const error = isError(diagnostic);
      if (limit === undefined || visible.length < limit) {
        visible.push(diagnostic);
      } else {
        this.suppressed++;
        // Keep the first error even if earlier warnings filled the cap.
        if (error && !this.failed) visible[limit - 1] = diagnostic;
      }
      this.failed ||= error;
    },
    finish(): Diagnostic[] {
      if (!this.suppressed) return visible;
      let noun = "diagnostics";
      if (this.suppressed === 1) noun = "diagnostic";
      return [
        ...visible,
        targetDiagnostic(
          config,
          "DIAGNOSTIC_LIMIT_REACHED",
          "warning",
          `The ${config.label} target suppressed ${this.suppressed} additional ${noun} after reaching diagnosticLimit (${limit}).`,
        ),
      ];
    },
  };
}

function targetDiagnostic(
  config: RuntimeParserTargetConfig,
  codeSuffix: string,
  severity: "error" | "warning",
  message: string,
  details: {
    readonly span?: Diagnostic["span"];
    readonly path?: string;
    readonly related?: Diagnostic["related"];
  } = {},
): Diagnostic {
  const diagnostic: Diagnostic = {
    code: `${config.codePrefix}_${codeSuffix}`,
    severity,
    backend: config.backend,
    message,
  };
  if (details.span !== undefined) diagnostic.span = details.span;
  if (details.path !== undefined) diagnostic.path = details.path;
  if (details.related !== undefined) diagnostic.related = details.related;
  return diagnostic;
}

export function runtimeRegexLimits({
  regexSourceLengthLimit: sourceLengthLimit,
  regexNestingLimit: nestingLimit = DEFAULT_REGEX_NESTING_LIMIT,
  regexAstNodeLimit: astNodeLimit = DEFAULT_REGEX_AST_NODE_LIMIT,
  regexBoundedRepeatLimit: boundedRepeatLimit =
    DEFAULT_REGEX_BOUNDED_REPEAT_LIMIT,
  regexNfaStateLimit: nfaStateLimit = DEFAULT_REGEX_NFA_STATE_LIMIT,
  regexDfaStateLimit: dfaStateLimit = DEFAULT_REGEX_DFA_STATE_LIMIT,
  regexOverlapStateLimit: overlapProductStateLimit =
    DEFAULT_REGEX_OVERLAP_STATE_LIMIT,
}: WasmRuntimePlanningOptions): RegexCompilerLimits {
  return {
    sourceLengthLimit,
    nestingLimit,
    astNodeLimit,
    boundedRepeatLimit,
    nfaStateLimit,
    dfaStateLimit,
    overlapProductStateLimit,
  };
}

function regexLimitDiagnostic(
  error: unknown,
  config: RuntimeParserTargetConfig,
  span?: Diagnostic["span"],
): Diagnostic {
  if (!(error instanceof RegexResourceLimitError)) throw error;
  return {
    code: `${config.codePrefix}_${error.code}`,
    severity: "error",
    backend: config.backend,
    message:
      `${config.label} regex planning exceeded a resource limit: ${error.message}`,
    span,
  };
}

function countDfaTransitions(dfa: Dfa): number {
  let count = 0;
  for (const state of dfa.states) count += state.transitions.length;
  return count;
}

function tokenLabel(token: AnalyzedToken): string {
  return `${token.kind} ${token.name}`;
}

function overlapRelated(
  left: AnalyzedToken,
  right: AnalyzedToken,
): NonNullable<Diagnostic["related"]> {
  return [
    { message: `Left declaration: ${tokenLabel(left)}`, span: left.span },
    { message: `Right declaration: ${tokenLabel(right)}`, span: right.span },
  ];
}

function tokenLiteralOverlapRelated(
  token: AnalyzedToken,
  literal: AnalyzedLiteral,
): NonNullable<Diagnostic["related"]> {
  return [
    { message: `Token declaration: ${tokenLabel(token)}`, span: token.span },
    {
      message: `Literal occurrence: ${JSON.stringify(literal.value)}`,
      span: literal.span,
    },
  ];
}

function compareNamedTokenToToken(
  candidate: AnalyzedToken,
  token: AnalyzedToken,
): number {
  let contextualOrder = 0;
  if (candidate.kind !== token.kind) {
    if (candidate.kind === "contextual") {
      contextualOrder = 1;
    } else if (token.kind === "contextual") {
      contextualOrder = -1;
    }
  }
  return contextualOrder ||
    token.priority - candidate.priority ||
    candidate.declarationOrder - token.declarationOrder;
}
