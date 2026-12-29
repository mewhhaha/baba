import { isError } from "../../errors.ts";
import type { Diagnostic, WasmRuntimePlanningOptions } from "../../ast.ts";
import type { AnalyzedGrammar } from "../../compiler/ir.ts";
import type { RegexAst } from "../../compiler/regex/ast.ts";
import {
  buildDfa,
  buildLiteralDfa,
  type Dfa,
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

interface RuntimeRegexAnalysis {
  diagnostics: readonly Diagnostic[];
  dfaByTokenId: ReadonlyMap<number, Dfa>;
  trailingContextByTokenId: ReadonlyMap<number, ContextualTrailingContextPlan>;
  stats: Pick<
    RuntimeParserAnalysisStatistics,
    | "regexAstNodes"
    | "regexNfaStates"
    | "regexDfaStates"
    | "regexDfaTransitions"
  >;
}

interface RuntimeDfaAnalysis {
  diagnostics: readonly Diagnostic[];
  dfa?: Dfa;
  stats: Pick<
    RuntimeParserAnalysisStatistics,
    "combinedLexerDfaStates" | "combinedLexerDfaTransitions"
  >;
}

type LexerTables = Pick<RuntimeLexerPlan, "dfa" | "lexer" | "analysisStats">;

export interface RuntimeLexerCache {
  entry?: { key: readonly unknown[]; tables: LexerTables };
}

// Only primitive values are retained. The complete pattern source includes
// contextual assertions. Rule and span data must always come from this revision.
function lexerKey(
  analyzed: AnalyzedGrammar,
  options: RuntimeParserPlanningOptions,
) {
  const key: unknown[] = [analyzed.tokens.length];
  for (const [name] of runtimeLimits) key.push(options[name]);
  for (const token of analyzed.tokens) {
    key.push(
      token.id,
      token.name,
      token.kind,
      token.patternSource,
      token.priority,
      token.declarationOrder,
      analyzed.reachableTokens.has(token.id),
    );
  }
  for (const literal of analyzed.literals) {
    key.push(
      literal.id,
      literal.value,
      literal.sourceOrder,
      analyzed.reachableLiterals.has(literal.id),
    );
  }
  return key;
}

/** Only the portable target supplies parser states for contextual overlap analysis. */
export function planRuntimeLexer<T extends { lr: ParserContext }>(
  analyzed: AnalyzedGrammar,
  options: RuntimeParserPlanningOptions = {},
  { observe, config = WASM_RUNTIME_TARGET_CONFIG, buildParser, cache }: {
    observe?: RuntimePlanningObserver;
    config?: RuntimeParserTargetConfig;
    buildParser?: (terminals: RuntimeTerminals) => T;
    cache?: RuntimeLexerCache;
  } = {},
): (RuntimeLexerPlan & { parser: T | undefined }) | {
  diagnostics: readonly Diagnostic[];
} {
  const optionDiagnostics = runtimeOptionsDiagnostics(options, config);
  if (optionDiagnostics.some(isError)) {
    return { diagnostics: capDiagnostics(optionDiagnostics, options, config) };
  }
  let key;
  if (cache && !buildParser) {
    key = lexerKey(analyzed, options);
    const previous = cache.entry;
    if (
      previous && key.length === previous.key.length &&
      key.every((part, i) => part === previous.key[i])
    ) {
      const { terminals, diagnostics } = collectRuntimeTerminals(analyzed);
      if (diagnostics.length) {
        return {
          diagnostics: capDiagnostics(
            diagnostics.map((d) => retargetRuntimeDiagnostic(d, config)),
            options,
            config,
          ),
        };
      }
      const schemas = collectRuleFieldSchemas(analyzed);
      return {
        ...previous.tables,
        analyzed,
        terminals,
        schemas,
        fields: collectRuntimeFieldSymbols(schemas),
        parser: undefined,
        diagnostics,
      };
    }
  }
  const regexLimits = runtimeRegexLimits(options);
  let stageStarted = 0;
  function mark(stage?: RuntimePlanningStage) {
    if (!observe) return;
    if (stage) observe({ stage, durationMs: performance.now() - stageStarted });
    stageStarted = performance.now();
  }

  mark();
  const regexAnalysis = analyzeRuntimeRegexes(analyzed, regexLimits, config);
  mark("regex-automata");
  const literalDfas = buildReachableLiteralDfas(analyzed, regexLimits, config);
  const overlapBudget = createOverlapPairBudget(options, config);
  const literalOverlapDiagnostics = runtimeLiteralOverlapDiagnostics(
    analyzed,
    regexAnalysis.dfaByTokenId,
    literalDfas.dfaByLiteralId,
    regexLimits,
    overlapBudget,
    config,
  );
  const literalOverlapPairsCompared = overlapBudget.pairs;
  mark("literal-overlap");
  const diagnostics: Diagnostic[] = [
    ...optionDiagnostics,
    ...regexAnalysis.diagnostics,
    ...runtimeLiteralDiagnostics(analyzed, config),
    ...literalDfas.diagnostics,
    ...literalOverlapDiagnostics,
  ];
  if (diagnostics.some(isError)) {
    return { diagnostics: capDiagnostics(diagnostics, options, config) };
  }

  mark();
  const dfaAnalysis = runtimeLexerDfaDiagnostics(
    analyzed,
    options,
    regexLimits,
    config,
  );
  mark("combined-lexer-dfa");
  diagnostics.push(...dfaAnalysis.diagnostics);
  if (diagnostics.some(isError) || dfaAnalysis.dfa === undefined) {
    return { diagnostics: capDiagnostics(diagnostics, options, config) };
  }

  mark();
  const terminalIndex = collectRuntimeTerminals(analyzed);
  if (!buildParser) mark("terminal-lowering");
  diagnostics.push(
    ...terminalIndex.diagnostics.map((diagnostic) =>
      retargetRuntimeDiagnostic(diagnostic, config)
    ),
  );
  if (diagnostics.some(isError)) {
    return { diagnostics: capDiagnostics(diagnostics, options, config) };
  }

  const parser = buildParser?.(terminalIndex);
  const lr = parser?.lr;
  if (lr) {
    for (const diagnostic of lr.diagnostics) {
      diagnostics.push(retargetRuntimeDiagnostic(diagnostic, config));
    }
  }
  mark();
  const tokenOverlapDiagnostics = runtimeTokenOverlapDiagnostics(
    analyzed,
    regexAnalysis.dfaByTokenId,
    regexLimits,
    overlapBudget,
    config,
    terminalIndex,
    lr,
  );
  mark("token-overlap");
  diagnostics.push(...tokenOverlapDiagnostics);
  if (overlapBudget.exhausted) {
    return { diagnostics: capDiagnostics(diagnostics, options, config) };
  }
  const shadowingAnalysis = runtimeShadowedTokenDiagnostics(
    analyzed,
    regexAnalysis.dfaByTokenId,
    literalDfas.dfaByLiteralId,
    regexLimits,
    config,
    terminalIndex,
    lr,
  );
  mark("token-shadowing");
  diagnostics.push(...shadowingAnalysis.diagnostics);
  const unusedSkipAnalysis = runtimeUnusedSkipDiagnostics(
    analyzed,
    regexAnalysis.dfaByTokenId,
    literalDfas.dfaByLiteralId,
    regexLimits,
    config,
    terminalIndex,
  );
  mark("unused-skips");
  diagnostics.push(...unusedSkipAnalysis.diagnostics);
  if (diagnostics.some(isError)) {
    return { diagnostics: capDiagnostics(diagnostics, options, config) };
  }

  mark();
  const lexer = createRuntimeLexerPlan(
    analyzed,
    terminalIndex,
    dfaAnalysis.dfa,
    regexAnalysis.trailingContextByTokenId,
  );
  const schemas = collectRuleFieldSchemas(analyzed);
  const fields = collectRuntimeFieldSymbols(schemas);
  if (!parser) mark("lexer-encoding");

  const cappedDiagnostics = capDiagnostics(diagnostics, options, config);
  let diagnosticsSuppressed = 0;
  if (diagnostics !== cappedDiagnostics) {
    diagnosticsSuppressed = diagnostics.length - cappedDiagnostics.length + 1;
  }
  const tables = {
    dfa: dfaAnalysis.dfa,
    lexer,
    analysisStats: {
      ...regexAnalysis.stats,
      ...dfaAnalysis.stats,
      tokenOverlapPairsCompared: overlapBudget.pairs -
        literalOverlapPairsCompared,
      literalOverlapPairsCompared,
      shadowingAnalyses: shadowingAnalysis.analyses +
        unusedSkipAnalysis.analyses,
      diagnosticsEmitted: cappedDiagnostics.length,
      diagnosticsSuppressed,
    },
  };
  if (cache && key !== undefined && diagnostics.length === 0) {
    cache.entry = { key, tables };
  }
  return {
    analyzed,
    terminals: terminalIndex.terminals,
    schemas,
    parser,
    ...tables,
    fields,
    diagnostics: cappedDiagnostics,
  };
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
  analyzed: AnalyzedGrammar,
): LexerRegexSpec[] {
  const specs: LexerRegexSpec[] = [];
  for (const token of analyzed.tokens) {
    if (
      token.kind !== "skip" &&
      !analyzed.reachableTokens.has(token.id)
    ) {
      continue;
    }
    specs.push({
      ast: token.pattern,
      type: "named",
      priority: token.priority,
      order: token.declarationOrder,
      contextual: token.kind === "contextual",
    });
  }
  for (const literal of analyzed.literals) {
    if (!analyzed.reachableLiterals.has(literal.id)) continue;
    specs.push({
      ast: literalAst(literal.value),
      type: "literal",
      priority: 0,
      order: literal.sourceOrder,
      contextual: false,
    });
  }
  return specs;
}

function analyzeRuntimeRegexes(
  analyzed: AnalyzedGrammar,
  limits: RegexCompilerLimits,
  config: RuntimeParserTargetConfig,
): RuntimeRegexAnalysis {
  const diagnostics: Diagnostic[] = [];
  const dfaByTokenId = new Map<number, Dfa>();
  const trailingContextByTokenId = new Map<
    number,
    ContextualTrailingContextPlan
  >();
  let regexAstNodes = 0;
  let regexNfaStates = 0;
  let regexDfaStates = 0;
  let regexDfaTransitions = 0;
  for (const token of analyzed.tokens) {
    if (token.kind !== "skip" && !analyzed.reachableTokens.has(token.id)) {
      continue;
    }
    try {
      const patterns: {
        readonly role: "token" | "followedBy" | "notFollowedBy";
        readonly ast: RegexAst;
      }[] = [{ role: "token", ast: token.pattern }];
      const trailingContext = token.trailingContext;
      if (trailingContext !== undefined) {
        if (trailingContext.followedBy !== undefined) {
          patterns.push({
            role: "followedBy",
            ast: trailingContext.followedBy,
          });
        }
        if (trailingContext.notFollowedBy !== undefined) {
          patterns.push({
            role: "notFollowedBy",
            ast: trailingContext.notFollowedBy,
          });
        }
      }
      let followedBy: Dfa | undefined;
      let notFollowedBy: Dfa | undefined;
      for (const pattern of patterns) {
        regexAstNodes += enforceRegexAstNodeLimit(pattern.ast, limits);
        const nfa = buildRegexNfa(pattern.ast, 0, limits);
        regexNfaStates += nfa.states.length;
        const dfa = buildDfa(nfa, undefined, limits);
        regexDfaStates += dfa.states.length;
        regexDfaTransitions += countDfaTransitions(dfa);
        if (pattern.role === "token") {
          dfaByTokenId.set(token.id, dfa);
        } else if (pattern.role === "followedBy") {
          followedBy = dfa;
        } else {
          notFollowedBy = dfa;
        }
      }
      if (trailingContext !== undefined) {
        trailingContextByTokenId.set(token.id, {
          followedBy,
          followedByEof: trailingContext.followedByEof,
          notFollowedBy,
          excludedWords: trailingContext.excludedWords,
        });
      }
    } catch (error) {
      const diagnostic = regexLimitDiagnostic(error, config, token.span);
      if (diagnostic) {
        diagnostics.push(diagnostic);
        continue;
      }
      throw error;
    }
  }
  return {
    diagnostics,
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

function runtimeTokenOverlapDiagnostics(
  analyzed: AnalyzedGrammar,
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  limits: RegexCompilerLimits,
  overlapBudget: ReturnType<typeof createOverlapPairBudget>,
  config: RuntimeParserTargetConfig,
  terminalIndex: RuntimeTerminals,
  lr: ParserContext | undefined,
): Diagnostic[] {
  const tokens = analyzed.tokens.filter((token) =>
    token.kind === "skip" ||
    analyzed.reachableTokens.has(token.id)
  );
  const diagnostics: Diagnostic[] = [];
  for (let leftIndex = 0; leftIndex < tokens.length; leftIndex++) {
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < tokens.length;
      rightIndex++
    ) {
      const left = tokens[leftIndex];
      const right = tokens[rightIndex];
      const budgetDiagnostic = overlapBudget.consume(right.span);
      if (budgetDiagnostic) {
        return [...diagnostics, budgetDiagnostic];
      }
      const leftDfa = dfaByTokenId.get(left.id);
      const rightDfa = dfaByTokenId.get(right.id);
      if (!leftDfa || !rightDfa) continue;
      let witness: string | null;
      try {
        witness = dfaOverlapWitness(leftDfa, rightDfa, limits);
      } catch (error) {
        const diagnostic = regexLimitDiagnostic(error, config, right.span);
        if (diagnostic) {
          diagnostics.push(diagnostic);
          continue;
        }
        throw error;
      }
      if (!witness) continue;
      if (left.kind === "contextual" || right.kind === "contextual") {
        continue;
      }
      const selected = selectNamedToken(left, right);
      let shadowed = left;
      if (selected === left) shadowed = right;
      const skipOnly = left.kind === "skip" && right.kind === "skip";
      const mainTokenOnly = left.kind !== "skip" && right.kind !== "skip";
      let tokenContext = { distinguishable: false };
      if (mainTokenOnly && lr !== undefined) {
        tokenContext = tokenOverlapContext(left, right, terminalIndex, lr);
      }
      if (left.priority !== right.priority) {
        if (skipOnly) {
          diagnostics.push(targetDiagnostic(
            config,
            "LEXER_TOKEN_OVERLAP",
            "warning",
            `${tokenLabel(left)} and ${tokenLabel(right)} can both match ${
              JSON.stringify(witness)
            }. Priority ${selected.priority} selects ${
              tokenLabel(selected)
            } before ${tokenLabel(shadowed)} for this trivia input.`,
            { span: shadowed.span, related: overlapRelated(left, right) },
          ));
          continue;
        }
        if (selected.kind === "skip") {
          diagnostics.push(targetDiagnostic(
            config,
            "LEXER_TOKEN_OVERLAP",
            "error",
            `${tokenLabel(left)} and ${tokenLabel(right)} can both match ${
              JSON.stringify(witness)
            }. Priority ${selected.priority} selects ${
              tokenLabel(selected)
            } before ${tokenLabel(shadowed)}, so ${
              tokenLabel(shadowed)
            } cannot reach the parser for this input.`,
            { span: selected.span, related: overlapRelated(left, right) },
          ));
          continue;
        }
        if (shadowed.kind === "skip") {
          diagnostics.push(targetDiagnostic(
            config,
            "LEXER_TOKEN_OVERLAP",
            "warning",
            `${tokenLabel(left)} and ${tokenLabel(right)} can both match ${
              JSON.stringify(witness)
            }. Priority ${selected.priority} selects ${
              tokenLabel(selected)
            } before ${
              tokenLabel(shadowed)
            }; the parser token remains reachable, but this input is not trivia for the ${config.label}.`,
            { span: shadowed.span, related: overlapRelated(left, right) },
          ));
          continue;
        }
        let contextMessage =
          "The lexer priority is the only distinction for this witness.";
        if (lr !== undefined && tokenContext.distinguishable) {
          contextMessage = `Contextual parse() can still select ${
            tokenLabel(shadowed)
          } when the LR parser state expects it separately.`;
        } else if (lr !== undefined) {
          contextMessage =
            "The LR table has no state pair that expects these tokens separately; the explicit priority is the only portable distinction for this witness.";
        }
        diagnostics.push(targetDiagnostic(
          config,
          "LEXER_TOKEN_OVERLAP",
          "warning",
          `${tokenLabel(left)} and ${tokenLabel(right)} can both match ${
            JSON.stringify(witness)
          }. Priority ${selected.priority} selects ${
            tokenLabel(selected)
          } before ${
            tokenLabel(shadowed)
          } with standalone lex(). ${contextMessage}`,
          { span: shadowed.span, related: overlapRelated(left, right) },
        ));
        continue;
      }
      let severity: "error" | "warning";
      if (
        skipOnly || (mainTokenOnly && tokenContext.distinguishable)
      ) {
        severity = "warning";
      } else {
        severity = "error";
      }
      let selectionReason = "";
      if (mainTokenOnly && lr !== undefined && tokenContext.distinguishable) {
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
        `${tokenLabel(left)} and ${tokenLabel(right)} can both match ${
          JSON.stringify(witness)
        }. The standalone lexer would select ${tokenLabel(selected)} before ${
          tokenLabel(shadowed)
        } for this input by declaration order${selectionReason}.`,
        { span: right.span, related: overlapRelated(left, right) },
      ));
    }
  }
  return diagnostics;
}

interface ShadowingCandidate {
  readonly label: string;
  readonly dfa: Dfa;
  readonly terminalId: number | null;
  readonly span: NonNullable<Diagnostic["span"]>;
}

function runtimeShadowedTokenDiagnostics(
  analyzed: AnalyzedGrammar,
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  dfaByLiteralId: ReadonlyMap<number, Dfa>,
  limits: RegexCompilerLimits,
  config: RuntimeParserTargetConfig,
  terminalIndex: RuntimeTerminals,
  lr: ParserContext | undefined,
): { diagnostics: Diagnostic[]; analyses: number } {
  const diagnostics: Diagnostic[] = [];
  let analyses = 0;
  for (const token of analyzed.tokens) {
    if (
      token.kind === "skip" || token.kind === "contextual" ||
      !analyzed.reachableTokens.has(token.id)
    ) {
      continue;
    }
    const tokenDfa = dfaByTokenId.get(token.id);
    if (!tokenDfa) continue;
    const tokenTerminal = terminalIdForToken(terminalIndex, token.id);
    const candidates = coveringCandidatesForToken(
      analyzed,
      dfaByTokenId,
      dfaByLiteralId,
      terminalIndex,
      token,
    );
    if (candidates.length === 0) continue;
    let uncovered: string | null;
    try {
      analyses++;
      uncovered = dfaUncoveredWitness(
        tokenDfa,
        candidates.map((candidate) => candidate.dfa),
        limits,
      );
    } catch (error) {
      const diagnostic = regexLimitDiagnostic(error, config, token.span);
      if (diagnostic) {
        diagnostics.push(diagnostic);
        continue;
      }
      throw error;
    }
    if (uncovered !== null) continue;
    let contextual = false;
    if (lr !== undefined && tokenTerminal !== null) {
      contextual = candidates.some((candidate) =>
        candidate.terminalId !== null &&
        terminalsAreContextuallyDistinguishable(
          tokenTerminal,
          candidate.terminalId,
          lr,
        )
      );
    }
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
      {
        span: token.span,
        related: candidates.slice(0, 5).map((candidate) => ({
          message: `Covering candidate: ${candidate.label}`,
          span: candidate.span,
        })),
      },
    ));
  }
  return { diagnostics, analyses };
}

function buildReachableLiteralDfas(
  analyzed: AnalyzedGrammar,
  limits: RegexCompilerLimits,
  config: RuntimeParserTargetConfig,
): {
  diagnostics: readonly Diagnostic[];
  dfaByLiteralId: ReadonlyMap<number, Dfa>;
} {
  const diagnostics: Diagnostic[] = [];
  const dfaByLiteralId = new Map<number, Dfa>();
  for (const literal of analyzed.literals) {
    if (!analyzed.reachableLiterals.has(literal.id)) continue;
    try {
      dfaByLiteralId.set(
        literal.id,
        buildLiteralDfa(literal.value, limits),
      );
    } catch (error) {
      const diagnostic = regexLimitDiagnostic(error, config, literal.span);
      if (diagnostic) {
        diagnostics.push(diagnostic);
        continue;
      }
      throw error;
    }
  }
  return { diagnostics, dfaByLiteralId };
}

function coveringCandidatesForToken(
  analyzed: AnalyzedGrammar,
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  dfaByLiteralId: ReadonlyMap<number, Dfa>,
  terminalIndex: RuntimeTerminals,
  token: AnalyzedGrammar["tokens"][number],
): ShadowingCandidate[] {
  const candidates: ShadowingCandidate[] = [];
  for (const other of analyzed.tokens) {
    if (other.id === token.id) continue;
    if (
      other.kind !== "skip" &&
      !analyzed.reachableTokens.has(other.id)
    ) {
      continue;
    }
    if (compareNamedTokenToToken(other, token) >= 0) continue;
    const dfa = dfaByTokenId.get(other.id);
    if (!dfa) continue;
    let terminalId: number | null = null;
    if (other.kind !== "skip") {
      terminalId = terminalIdForToken(terminalIndex, other.id);
    }
    candidates.push({
      label: tokenLabel(other),
      dfa,
      terminalId,
      span: other.span,
    });
  }
  for (const literal of analyzed.literals) {
    if (!analyzed.reachableLiterals.has(literal.id)) continue;
    if (compareLiteralToToken(literal, token) >= 0) continue;
    const dfa = dfaByLiteralId.get(literal.id);
    if (!dfa) continue;
    candidates.push({
      label: `literal ${JSON.stringify(literal.value)}`,
      dfa,
      terminalId: terminalIdForLiteral(terminalIndex, literal.id),
      span: literal.span,
    });
  }
  return candidates;
}

function runtimeUnusedSkipDiagnostics(
  analyzed: AnalyzedGrammar,
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  dfaByLiteralId: ReadonlyMap<number, Dfa>,
  limits: RegexCompilerLimits,
  config: RuntimeParserTargetConfig,
  terminalIndex: RuntimeTerminals,
): { diagnostics: Diagnostic[]; analyses: number } {
  const diagnostics: Diagnostic[] = [];
  let analyses = 0;
  for (const skip of analyzed.tokens) {
    if (skip.kind !== "skip") continue;
    const skipDfa = dfaByTokenId.get(skip.id);
    if (!skipDfa) continue;
    const candidates = coveringCandidatesForToken(
      analyzed,
      dfaByTokenId,
      dfaByLiteralId,
      terminalIndex,
      skip,
    );
    if (candidates.length === 0) continue;
    let uncovered: string | null;
    try {
      analyses++;
      uncovered = dfaUncoveredWitness(
        skipDfa,
        candidates.map((candidate) => candidate.dfa),
        limits,
      );
    } catch (error) {
      const diagnostic = regexLimitDiagnostic(error, config, skip.span);
      if (diagnostic) {
        diagnostics.push(diagnostic);
        continue;
      }
      throw error;
    }
    if (uncovered !== null) continue;
    diagnostics.push(targetDiagnostic(
      config,
      "UNUSED_SKIP_DECLARATION",
      "warning",
      `${
        tokenLabel(skip)
      } is completely shadowed by higher-precedence lexer candidates and is never emitted as ${config.label} trivia.`,
      {
        span: skip.span,
        related: candidates.slice(0, 5).map((candidate) => ({
          message: `Covering candidate: ${candidate.label}`,
          span: candidate.span,
        })),
      },
    ));
  }
  return { diagnostics, analyses };
}

function tokenOverlapContext(
  left: AnalyzedGrammar["tokens"][number],
  right: AnalyzedGrammar["tokens"][number],
  terminalIndex: RuntimeTerminals,
  lr: ParserContext,
): { readonly distinguishable: boolean } {
  const leftTerminal = terminalIdForToken(terminalIndex, left.id);
  const rightTerminal = terminalIdForToken(terminalIndex, right.id);
  if (leftTerminal === null || rightTerminal === null) {
    return { distinguishable: false };
  }
  return {
    distinguishable: terminalsAreContextuallyDistinguishable(
      leftTerminal,
      rightTerminal,
      lr,
    ),
  };
}

function terminalsAreContextuallyDistinguishable(
  leftTerminal: number,
  rightTerminal: number,
  lr: ParserContext,
): boolean {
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

function terminalIdForToken(
  terminalIndex: RuntimeTerminals,
  tokenId: number,
): number | null {
  const found = terminalIndex.byTokenId.get(tokenId);
  if (found === undefined) {
    return null;
  }
  return found;
}

function terminalIdForLiteral(
  terminalIndex: RuntimeTerminals,
  literalId: number,
): number | null {
  const found = terminalIndex.byLiteralId.get(literalId);
  if (found === undefined) {
    return null;
  }
  return found;
}

function runtimeLiteralDiagnostics(
  analyzed: AnalyzedGrammar,
  config: RuntimeParserTargetConfig,
): Diagnostic[] {
  return analyzed.literals
    .filter((literal) =>
      analyzed.reachableLiterals.has(literal.id) && literal.value.length === 0
    )
    .map((literal): Diagnostic =>
      targetDiagnostic(
        config,
        "LEXER_GENERATION_ERROR",
        "error",
        `The ${config.label} target cannot generate a zero-length literal token.`,
        { span: literal.span },
      )
    );
}

function runtimeLiteralOverlapDiagnostics(
  analyzed: AnalyzedGrammar,
  dfaByTokenId: ReadonlyMap<number, Dfa>,
  dfaByLiteralId: ReadonlyMap<number, Dfa>,
  limits: RegexCompilerLimits,
  overlapBudget: ReturnType<typeof createOverlapPairBudget>,
  config: RuntimeParserTargetConfig,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const tokens = analyzed.tokens.filter((token) =>
    token.kind === "skip" ||
    (token.kind === "token" && token.priority > 0 &&
      analyzed.reachableTokens.has(token.id))
  );
  const literals = analyzed.literals.filter((literal) =>
    analyzed.reachableLiterals.has(literal.id)
  );
  for (const token of tokens) {
    const tokenDfa = dfaByTokenId.get(token.id);
    if (!tokenDfa) continue;
    for (const literal of literals) {
      if (!dfaByLiteralId.has(literal.id)) continue;
      const budgetDiagnostic = overlapBudget.consume(literal.span);
      if (budgetDiagnostic) {
        return [...diagnostics, budgetDiagnostic];
      }
      let witness: string | null;
      try {
        witness = dfaMatchesLiteral(tokenDfa, literal.value, limits);
      } catch (error) {
        const diagnostic = regexLimitDiagnostic(error, config, token.span);
        if (diagnostic) {
          diagnostics.push(diagnostic);
          continue;
        }
        throw error;
      }
      if (!witness) continue;
      if (token.kind === "skip") {
        diagnostics.push(targetDiagnostic(
          config,
          "LEXER_TOKEN_OVERLAP",
          "error",
          `${tokenLabel(token)} and literal ${
            JSON.stringify(literal.value)
          } can both match ${
            JSON.stringify(witness)
          }. Trivia cannot overlap a reachable literal because that literal may be skipped before the parser can consume it.`,
          {
            span: token.span,
            related: tokenLiteralOverlapRelated(token, literal),
          },
        ));
        continue;
      }
      diagnostics.push(targetDiagnostic(
        config,
        "LEXER_TOKEN_OVERLAP",
        "error",
        `${tokenLabel(token)} and literal ${
          JSON.stringify(literal.value)
        } can both match ${
          JSON.stringify(witness)
        }. Priority ${token.priority} would select ${
          tokenLabel(token)
        } before the literal, making the literal unavailable for this input.`,
        {
          span: token.span,
          related: tokenLiteralOverlapRelated(token, literal),
        },
      ));
    }
  }
  return diagnostics;
}

function runtimeLexerDfaDiagnostics(
  analyzed: AnalyzedGrammar,
  options: RuntimeParserPlanningOptions,
  limits: RegexCompilerLimits,
  config: RuntimeParserTargetConfig,
): RuntimeDfaAnalysis {
  const { lexerStateLimit: limit = DEFAULT_LEXER_STATE_LIMIT } = options;
  let dfa: Dfa;
  try {
    dfa = buildLexerDfa(runtimeLexerSpecs(analyzed), limits);
  } catch (error) {
    const diagnostic = regexLimitDiagnostic(error, config);
    if (diagnostic) {
      return {
        diagnostics: [diagnostic],
        stats: {
          combinedLexerDfaStates: 0,
          combinedLexerDfaTransitions: 0,
        },
      };
    }
    throw error;
  }
  const stats = {
    combinedLexerDfaStates: dfa.states.length,
    combinedLexerDfaTransitions: countDfaTransitions(dfa),
  };
  if (dfa.states.length <= limit) return { diagnostics: [], dfa, stats };
  return {
    diagnostics: [targetDiagnostic(
      config,
      "LEXER_STATE_LIMIT",
      "error",
      `The ${config.label} lexer generated ${dfa.states.length} DFA states, exceeding the configured limit (${limit}).`,
    )],
    stats,
  };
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
  config: RuntimeParserTargetConfig,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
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
  return diagnostics;
}

function createOverlapPairBudget(
  { regexOverlapPairLimit: limit }: RuntimeParserPlanningOptions,
  config: RuntimeParserTargetConfig,
) {
  return {
    pairs: 0,
    exhausted: false,
    consume(span: Diagnostic["span"]): Diagnostic | null {
      if (limit === undefined || this.pairs < limit) {
        this.pairs++;
        return null;
      }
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

function capDiagnostics(
  diagnostics: readonly Diagnostic[],
  options: RuntimeParserPlanningOptions,
  config: RuntimeParserTargetConfig,
): readonly Diagnostic[] {
  const limit = options.diagnosticLimit;
  if (
    limit === undefined || !Number.isInteger(limit) || limit < 1 ||
    diagnostics.length <= limit
  ) return diagnostics;
  const suppressed = diagnostics.length - limit;
  let noun = "diagnostics";
  if (suppressed === 1) noun = "diagnostic";
  const visible = diagnostics.slice(0, limit);
  // A warning must never hide the error that prevented plan construction.
  if (!visible.some(isError)) {
    const error = diagnostics.find(isError);
    if (error) visible[limit - 1] = error;
  }
  return [
    ...visible,
    targetDiagnostic(
      config,
      "DIAGNOSTIC_LIMIT_REACHED",
      "warning",
      `The ${config.label} target suppressed ${suppressed} additional ${noun} after reaching diagnosticLimit (${limit}).`,
    ),
  ];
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
): Diagnostic | null {
  if (!(error instanceof RegexResourceLimitError)) return null;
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

function literalAst(value: string): RegexAst {
  const items: RegexAst[] = [];
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!;
    items.push({ kind: "literal", codePoint });
    index += codePoint > 0xffff ? 2 : 1;
  }
  if (items.length === 0) return { kind: "empty" };
  return items.length === 1 ? items[0] : { kind: "sequence", items };
}

function tokenLabel(token: AnalyzedGrammar["tokens"][number]): string {
  return `${token.kind} ${token.name}`;
}

function overlapRelated(
  left: AnalyzedGrammar["tokens"][number],
  right: AnalyzedGrammar["tokens"][number],
): NonNullable<Diagnostic["related"]> {
  return [
    { message: `Left declaration: ${tokenLabel(left)}`, span: left.span },
    { message: `Right declaration: ${tokenLabel(right)}`, span: right.span },
  ];
}

function tokenLiteralOverlapRelated(
  token: AnalyzedGrammar["tokens"][number],
  literal: AnalyzedGrammar["literals"][number],
): NonNullable<Diagnostic["related"]> {
  return [
    { message: `Token declaration: ${tokenLabel(token)}`, span: token.span },
    {
      message: `Literal occurrence: ${JSON.stringify(literal.value)}`,
      span: literal.span,
    },
  ];
}

function selectNamedToken(
  left: AnalyzedGrammar["tokens"][number],
  right: AnalyzedGrammar["tokens"][number],
): AnalyzedGrammar["tokens"][number] {
  if (left.kind === "contextual" && right.kind !== "contextual") {
    return right;
  }
  if (right.kind === "contextual" && left.kind !== "contextual") {
    return left;
  }
  if (left.priority !== right.priority) {
    if (left.priority > right.priority) {
      return left;
    }
    return right;
  }
  if (left.declarationOrder < right.declarationOrder) {
    return left;
  }
  return right;
}

function compareNamedTokenToToken(
  candidate: AnalyzedGrammar["tokens"][number],
  token: AnalyzedGrammar["tokens"][number],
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

function compareLiteralToToken(
  _literal: AnalyzedGrammar["literals"][number],
  token: AnalyzedGrammar["tokens"][number],
): number {
  return token.priority || -1;
}
