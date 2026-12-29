import type {
  Diagnostic,
  GpuFrontendBoundaryMetadata,
  GpuFrontendMetadata,
  SourceSpan,
} from "../ast.ts";
import type {
  AnalyzedExpression,
  AnalyzedGrammar,
  AnalyzedRule,
  RuleId,
} from "./ir.ts";
import {
  isExpressionNullable,
  visitAnalyzedExpression,
} from "./analyzed_grammar.ts";
import type { LexerPlan } from "../targets/runtime/lexer_plan.ts";

import {
  GPU_FRONTEND_FORMAT,
  GPU_FRONTEND_PLAN_VERSION,
  GPU_FRONTEND_SEMANTICS,
} from "../runtime/webgpu/frontend_contract.ts";
export {
  GPU_FRONTEND_FORMAT,
  GPU_FRONTEND_PLAN_VERSION,
  GPU_FRONTEND_SEMANTICS,
} from "../runtime/webgpu/frontend_contract.ts";

const DEFAULT_MAX_LEXER_STATES = 50_000;
const DEFAULT_MAX_ISLAND_STATES = 20_000;
const DEFAULT_MAX_ISLAND_TRANSITIONS = 100_000;
const DEFAULT_MAX_SEMANTIC_OPCODES = 4_096;
const DEFAULT_MAX_PLAN_BYTES = 16 * 1024 * 1024;
const MAX_CONTRACTION_ROUNDS = 33;
// Two 256-chunk summary tables, entry states, and scan storage fit the
// WebGPU-guaranteed 16 KiB workgroup-storage limit at seven states.
const MAX_PARALLEL_CHUNK_STATES = 7;

const SEMANTIC_OPCODE_CATALOG = new Set([
  "module",
  "scope",
  "signature",
  "binding",
  "assignment",
  "shadow",
  "define",
  "reference",
  "pattern",
  "lambda",
  "apply",
  "fold-fixity",
  "tuple",
  "array",
  "spread",
  "shape",
  "union",
  "range",
  "interface",
  "associated-type",
  "effect",
  "case",
  "comptime",
  "primitive",
  "integer-bounds",
  "repeat-limit",
  "cycle",
]);

export interface GpuFrontendPlan {
  readonly format: typeof GPU_FRONTEND_FORMAT;
  readonly version: typeof GPU_FRONTEND_PLAN_VERSION;
  readonly semantics: typeof GPU_FRONTEND_SEMANTICS;
  readonly throughput: "general" | "strict";
  readonly rootIsland: number;
  readonly terminalClassification: readonly number[];
  readonly boundaries: readonly GpuFrontendBoundaryPlan[];
  readonly execution: GpuFrontendExecutionPlan;
  readonly islands: readonly GpuIslandTransducerPlan[];
  readonly semanticRecipes: readonly GpuSemanticRecipePlan[];
  readonly primitives: readonly GpuSemanticMappingPlan[];
  readonly operators: readonly GpuSemanticMappingPlan[];
  readonly scopes: readonly number[];
  readonly namespaces: readonly string[];
  readonly binders: readonly number[];
  readonly references: readonly number[];
  readonly patterns: readonly number[];
  readonly typeEntries: readonly number[];
  readonly capacity: GpuFrontendCapacityPlan;
  readonly statistics: GpuFrontendStatistics;
}

export type GpuFrontendBoundaryPlan =
  | { readonly kind: "root" }
  | {
    readonly kind: "paired";
    readonly openTerminal: number;
    readonly closeTerminal: number;
  }
  | { readonly kind: "terminated"; readonly terminal: number }
  | {
    readonly kind: "separated";
    readonly openTerminal: number;
    readonly closeTerminal: number;
    readonly separatorTerminal: number;
  };

export interface GpuIslandTransducerPlan {
  readonly id: number;
  readonly ruleId: number;
  readonly ruleName: string;
  readonly startState: number;
  readonly states: readonly GpuIslandStatePlan[];
}

export interface GpuIslandStatePlan {
  readonly id: number;
  readonly accepting: boolean;
  readonly transitions: readonly GpuIslandTransitionPlan[];
}

export interface GpuIslandTransitionPlan {
  readonly inputKind: "terminal" | "island";
  readonly input: number;
  readonly target: number;
  readonly emit: GpuIslandEmitPlan;
}

export interface GpuIslandEmitPlan {
  readonly kind: "token" | "placeholder";
  readonly field: number;
}

export interface GpuFrontendExecutionPlan {
  readonly locators: readonly GpuFrontendLocatorPlan[];
  readonly rootAnchors: readonly GpuFrontendRootAnchorPlan[];
  readonly rootLoop: GpuFrontendRootLoopPlan | null;
  readonly longRegions: readonly GpuFrontendLongRegionPlan[];
  readonly denseTransitions: GpuFrontendDenseTransitionPlan;
  readonly contractions: readonly GpuFrontendContractionPlan[];
  readonly bounds: GpuFrontendExecutionBoundsPlan;
}

export interface GpuFrontendRootLoopPlan {
  readonly island: number;
  readonly state: number;
}

export interface GpuFrontendLongRegionPlan {
  readonly island: number;
  readonly stateCount: number;
}

export interface GpuFrontendLocatorPlan {
  readonly island: number;
  readonly startTerminals: readonly number[];
  readonly boundary: GpuFrontendBoundaryPlan;
}

export interface GpuFrontendRootAnchorPlan {
  readonly island: number;
  readonly startTerminals: readonly number[];
  readonly priority: number;
}

export interface GpuFrontendDenseTransitionPlan {
  readonly terminalSymbols: number;
  readonly symbols: number;
  readonly rows: number;
  readonly targets: readonly number[];
  readonly fields: readonly number[];
  readonly kinds: readonly number[];
}

export interface GpuFrontendContractionPlan {
  readonly island: number;
  readonly placeholderPriority: readonly number[];
}

export interface GpuFrontendExecutionBoundsPlan {
  readonly regionsPerToken: number;
  readonly candidatesPerToken: number;
  readonly summariesPerCandidate: number;
  readonly nodesPerToken: number;
  readonly edgesPerToken: number;
  readonly diagnosticsPerToken: number;
}

export interface GpuSemanticRecipePlan {
  readonly ruleId: number;
  readonly opcode: string;
  readonly fields: readonly GpuSemanticFieldPlan[];
}

export interface GpuSemanticFieldPlan extends GpuSemanticMappingPlan {
  readonly field: number;
}

export interface GpuSemanticMappingPlan {
  readonly source: string;
  readonly target: string;
}

export interface GpuFrontendCapacityPlan {
  readonly nodesPerToken: number;
  readonly edgesPerToken: number;
  readonly constraintsPerNode: number;
}

export interface GpuFrontendStatistics {
  readonly lexerStates: number;
  readonly islandStates: number;
  readonly islandTransitions: number;
  readonly semanticOpcodes: number;
  readonly maxNodesPerToken: number;
  readonly maxEdgesPerToken: number;
  readonly maxConstraintsPerNode: number;
  readonly locatorCount: number;
  readonly denseTransitionBytes: number;
  readonly maxCandidateMultiplicity: number;
  readonly contractionRounds: number;
  readonly regionScratchPerToken: number;
  readonly candidateScratchPerToken: number;
  readonly summaryScratchPerToken: number;
  readonly nodeScratchPerToken: number;
  readonly edgeScratchPerToken: number;
  readonly diagnosticScratchPerToken: number;
  readonly packedBytes: number;
}

interface NfaSymbol {
  readonly key: string;
  readonly inputKind: "terminal" | "island";
  readonly input: number;
  readonly candidates: NfaTransition[];
  count: number;
  target?: number;
}

interface NfaTransition {
  readonly symbol: NfaSymbol;
  readonly to: NfaState;
  readonly emit: GpuIslandEmitPlan;
}

interface NfaState {
  readonly id: number;
  readonly epsilon: NfaState[];
  transition?: NfaTransition;
  seen: number;
  target?: number;
}

interface NfaFragment {
  readonly start: NfaState;
  readonly end: NfaState;
}

function nfaState(context: IslandCompilationContext): NfaState {
  return { id: context.nextState++, epsilon: [], seen: -1 };
}

interface IslandCompilationContext {
  readonly analyzed: AnalyzedGrammar;
  readonly islandByRule: ReadonlyMap<RuleId, number>;
  readonly fieldIds: ReadonlyMap<string, number>;
  readonly terminalByLiteralId: ReadonlyMap<number, TerminalPlan>;
  readonly terminalByTokenId: ReadonlyMap<number, TerminalPlan>;
  readonly diagnostics: Diagnostic[];
  readonly symbols: Map<string, NfaSymbol>;
  readonly currentIsland: number;
  readonly selfPlaceholderAllowed: boolean;
  nextState: number;
}

export interface GpuFrontendCompilerPlan {
  readonly lexer: LexerPlan;
  readonly symbols: {
    readonly terminals: readonly TerminalPlan[];
    readonly fields: readonly {
      readonly id: number;
      readonly name: string;
    }[];
  };
}

interface TerminalPlan {
  readonly id: number;
  readonly kind: "eof" | "named" | "literal";
  readonly key: string;
  readonly display: string;
  readonly tokenId?: number;
  readonly literalId?: number;
}

export function compileGpuFrontendPlan(
  analyzed: AnalyzedGrammar,
  compilerPlan: GpuFrontendCompilerPlan,
  metadata: GpuFrontendMetadata,
): GpuFrontendPlan | { readonly diagnostics: readonly Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const ruleByName = new Map(analyzed.rules.map((rule) => [rule.name, rule]));
  const rootRule = ruleByName.get(metadata.root);
  if (rootRule === undefined) {
    diagnostics.push(metadataDiagnostic(
      "GPU_FRONTEND_UNKNOWN_ROOT",
      `GPU frontend root rule '${metadata.root}' does not exist.`,
      "metadata.gpuFrontend.root",
    ));
  } else if (rootRule.id !== analyzed.rootRule) {
    diagnostics.push(metadataDiagnostic(
      "GPU_FRONTEND_ROOT_MISMATCH",
      `GPU frontend root rule '${metadata.root}' does not match parser root rule '${
        analyzed.rules[analyzed.rootRule].name
      }'.`,
      "metadata.gpuFrontend.root",
    ));
  }
  if (metadata.islands.length === 0) {
    diagnostics.push(metadataDiagnostic(
      "GPU_FRONTEND_NO_ISLANDS",
      "GPU frontend metadata must declare at least one island.",
      "metadata.gpuFrontend.islands",
    ));
  }

  const islandRules: AnalyzedRule[] = [];
  const islandByRule = new Map<RuleId, number>();
  for (let index = 0; index < metadata.islands.length; index += 1) {
    const islandMetadata = metadata.islands[index];
    const rule = ruleByName.get(islandMetadata.rule);
    if (rule === undefined) {
      diagnostics.push(metadataDiagnostic(
        "GPU_FRONTEND_UNKNOWN_ISLAND",
        `GPU frontend island rule '${islandMetadata.rule}' does not exist.`,
        `metadata.gpuFrontend.islands[${index}].rule`,
      ));
      continue;
    }
    if (islandByRule.has(rule.id)) {
      diagnostics.push(metadataDiagnostic(
        "GPU_FRONTEND_DUPLICATE_ISLAND",
        `GPU frontend island rule '${islandMetadata.rule}' is declared more than once.`,
        `metadata.gpuFrontend.islands[${index}].rule`,
      ));
      continue;
    }
    islandByRule.set(rule.id, index);
    islandRules[index] = rule;
  }
  if (rootRule !== undefined && islandByRule.get(rootRule.id) !== 0) {
    diagnostics.push(metadataDiagnostic(
      "GPU_FRONTEND_ROOT_ISLAND_ORDER",
      `GPU frontend root rule '${metadata.root}' must be the first island.`,
      "metadata.gpuFrontend.islands",
    ));
  }

  for (const token of analyzed.tokens) {
    if (token.kind === "contextual" || token.trailingContext !== undefined) {
      diagnostics.push({
        code: "GPU_FRONTEND_CONTEXTUAL_TERMINAL",
        severity: "error",
        backend: "webgpu",
        message:
          `Token '${token.name}' has contextual lexer behavior, so its terminal identity is not parser-state independent.`,
        span: token.span,
      });
    }
  }
  const terminalClassification = compilerPlan.lexer.specifications.map(
    (spec) => {
      if (spec.terminalId === null) {
        return -1;
      }
      return spec.terminalId;
    },
  );
  for (const state of compilerPlan.lexer.states) {
    if (state.accepts.length === 0) {
      continue;
    }
    if (
      state.selectedAccept === null ||
      terminalClassification[state.selectedAccept] === undefined
    ) {
      diagnostics.push({
        code: "GPU_FRONTEND_CONTEXTUAL_TERMINAL",
        severity: "error",
        backend: "webgpu",
        message:
          `Lexer state ${state.id} has no compiler-proven terminal identity.`,
      });
    }
  }

  const boundaries: GpuFrontendBoundaryPlan[] = [];
  for (let index = 0; index < metadata.islands.length; index += 1) {
    const boundary = compileBoundary(
      metadata.islands[index].boundary,
      compilerPlan.symbols.terminals,
      diagnostics,
      `metadata.gpuFrontend.islands[${index}].boundary`,
    );
    if (boundary !== undefined) {
      boundaries[index] = boundary;
    }
  }

  validateSemanticMetadata(metadata, ruleByName, diagnostics);
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { diagnostics };
  }
  const { limits = {}, semantics } = metadata;
  const {
    maxLexerStates = DEFAULT_MAX_LEXER_STATES,
    maxIslandStates = DEFAULT_MAX_ISLAND_STATES,
    maxIslandTransitions = DEFAULT_MAX_ISLAND_TRANSITIONS,
    maxSemanticOpcodes = DEFAULT_MAX_SEMANTIC_OPCODES,
    maxPlanBytes = DEFAULT_MAX_PLAN_BYTES,
    maxContractionRounds: contractionRounds = MAX_CONTRACTION_ROUNDS,
  } = limits;
  if (contractionRounds > MAX_CONTRACTION_ROUNDS) {
    diagnostics.push(limitDiagnostic(
      "GPU_FRONTEND_CONTRACTION_ROUND_LIMIT",
      "contraction rounds",
      contractionRounds,
      MAX_CONTRACTION_ROUNDS,
    ));
  }
  if (compilerPlan.lexer.states.length > maxLexerStates) {
    diagnostics.push(limitDiagnostic(
      "GPU_FRONTEND_LEXER_STATE_LIMIT",
      "lexer states",
      compilerPlan.lexer.states.length,
      maxLexerStates,
    ));
  }

  const fieldIds = new Map(
    compilerPlan.symbols.fields.map((field) => [field.name, field.id]),
  );
  const terminalByLiteralId = new Map<number, TerminalPlan>();
  const terminalByTokenId = new Map<number, TerminalPlan>();
  for (const terminal of compilerPlan.symbols.terminals) {
    if (terminal.kind === "literal" && terminal.literalId !== undefined) {
      if (!terminalByLiteralId.has(terminal.literalId)) {
        terminalByLiteralId.set(terminal.literalId, terminal);
      }
    } else if (terminal.kind === "named" && terminal.tokenId !== undefined) {
      if (!terminalByTokenId.has(terminal.tokenId)) {
        terminalByTokenId.set(terminal.tokenId, terminal);
      }
    }
  }
  const islands: GpuIslandTransducerPlan[] = [];
  let islandStates = 0;
  let islandTransitions = 0;
  for (let index = 0; index < islandRules.length; index += 1) {
    const rule = islandRules[index];
    const context: IslandCompilationContext = {
      analyzed,
      islandByRule,
      fieldIds,
      terminalByLiteralId,
      terminalByTokenId,
      diagnostics,
      currentIsland: index,
      selfPlaceholderAllowed: metadata.islands[index].boundary.kind !== "root",
      symbols: new Map(),
      nextState: 0,
    };
    const fragment = compileExpression(
      rule.expression,
      context,
      new Set([rule.id]),
      -1,
    );
    if (!fragment) continue;
    const result = determinizeIsland(
      rule,
      fragment,
      context,
      maxIslandStates - islandStates,
      maxIslandTransitions - islandTransitions,
    );
    if (!result) continue;
    islandStates += result.stateCount;
    islandTransitions += result.transitionCount;
    if (
      islandStates > maxIslandStates || islandTransitions > maxIslandTransitions
    ) continue;
    islands[index] = {
      id: index,
      ruleId: rule.id,
      ruleName: rule.name,
      startState: 0,
      states: result.states,
    };
  }

  const semanticRecipes: GpuSemanticRecipePlan[] = [];
  for (const [ruleName, recipe] of Object.entries(semantics.rules)) {
    const rule = ruleByName.get(ruleName);
    if (rule === undefined) {
      continue;
    }
    semanticRecipes.push({
      ruleId: rule.id,
      opcode: recipe.opcode,
      fields: sortedSemanticFields(recipe.fields, fieldIds),
    });
  }
  const semanticOpcodes = semanticRecipes.length;
  if (semanticOpcodes > maxSemanticOpcodes) {
    diagnostics.push(limitDiagnostic(
      "GPU_FRONTEND_SEMANTIC_OPCODE_LIMIT",
      "semantic opcodes",
      semanticOpcodes,
      maxSemanticOpcodes,
    ));
  }
  if (islandStates > maxIslandStates) {
    diagnostics.push(limitDiagnostic(
      "GPU_FRONTEND_ISLAND_STATE_LIMIT",
      "island states",
      islandStates,
      maxIslandStates,
    ));
  }
  if (islandTransitions > maxIslandTransitions) {
    diagnostics.push(limitDiagnostic(
      "GPU_FRONTEND_ISLAND_TRANSITION_LIMIT",
      "island transitions",
      islandTransitions,
      maxIslandTransitions,
    ));
  }
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { diagnostics };
  }

  const nodesPerToken = 1;
  const edgesPerToken = 2;
  const constraintsPerNode = semanticRecipes.reduce(
    (maximum, recipe) => Math.max(maximum, recipe.fields.length + 1),
    1,
  );
  for (
    const [subject, actual, limit] of [
      ["nodes per token", nodesPerToken, limits.maxNodesPerToken],
      ["edges per token", edgesPerToken, limits.maxEdgesPerToken],
      [
        "constraints per node",
        constraintsPerNode,
        limits.maxConstraintsPerNode,
      ],
    ] as const
  ) {
    if (limit !== undefined && actual > limit) {
      diagnostics.push(limitDiagnostic(
        "GPU_FRONTEND_OUTPUT_BOUND_LIMIT",
        subject,
        actual,
        limit,
      ));
    }
  }
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return { diagnostics };
  }
  const capacity: GpuFrontendCapacityPlan = {
    nodesPerToken,
    edgesPerToken,
    constraintsPerNode,
  };
  let throughput: "general" | "strict" = "general";
  if (metadata.throughput === "strict") {
    throughput = "strict";
  }
  const compiled = compileExecutionPlan(
    islands,
    islandStates,
    maxPlanBytes,
    boundaries,
    compilerPlan.symbols.terminals,
    capacity,
    throughput,
    diagnostics,
  );
  if (compiled === undefined) {
    return { diagnostics };
  }
  const { execution, tableBytes } = compiled;
  const { namespaces = [] } = semantics;
  const statistics = {
    lexerStates: compilerPlan.lexer.states.length,
    islandStates,
    islandTransitions,
    semanticOpcodes,
    maxNodesPerToken: nodesPerToken,
    maxEdgesPerToken: edgesPerToken,
    maxConstraintsPerNode: constraintsPerNode,
    locatorCount: execution.locators.length,
    denseTransitionBytes: islandStates * execution.denseTransitions.symbols *
      Uint32Array.BYTES_PER_ELEMENT * 3,
    maxCandidateMultiplicity: execution.bounds.candidatesPerToken,
    contractionRounds,
    regionScratchPerToken: execution.bounds.regionsPerToken,
    candidateScratchPerToken: execution.bounds.candidatesPerToken,
    summaryScratchPerToken: execution.bounds.summariesPerCandidate,
    nodeScratchPerToken: execution.bounds.nodesPerToken,
    edgeScratchPerToken: execution.bounds.edgesPerToken,
    diagnosticScratchPerToken: execution.bounds.diagnosticsPerToken,
    packedBytes: 0,
  };
  const plan: GpuFrontendPlan = {
    format: GPU_FRONTEND_FORMAT,
    version: GPU_FRONTEND_PLAN_VERSION,
    semantics: GPU_FRONTEND_SEMANTICS,
    throughput,
    rootIsland: 0,
    terminalClassification,
    boundaries,
    execution,
    islands,
    semanticRecipes,
    primitives: sortedMappings(semantics.primitives),
    operators: sortedMappings(semantics.operators),
    scopes: ruleIds(semantics.scopes, ruleByName),
    namespaces,
    binders: ruleIds(semantics.binders, ruleByName),
    references: ruleIds(semantics.references, ruleByName),
    patterns: ruleIds(semantics.patterns, ruleByName),
    typeEntries: ruleIds(semantics.typeEntries, ruleByName),
    capacity,
    statistics,
  };
  // State and dense array contents were counted when filling the tables.
  // Leave their brackets here and let JSON encode user-supplied strings.
  const text = JSON.stringify({
    ...plan,
    islands: islands.map((island) => ({ ...island, states: [] })),
    execution: {
      ...execution,
      denseTransitions: {
        ...execution.denseTransitions,
        targets: [],
        fields: [],
        kinds: [],
      },
    },
  });
  let textBytes = text.length;
  if (/[\u0080-\uffff]/.test(text)) {
    textBytes = new TextEncoder().encode(text).length;
  }
  const baseBytes = textBytes + tableBytes;
  // packedBytes contributes its own decimal width.
  let packedBytes = baseBytes;
  while (true) {
    const actualPackedBytes = baseBytes - 1 + String(packedBytes).length;
    if (actualPackedBytes === packedBytes) {
      break;
    }
    packedBytes = actualPackedBytes;
  }
  if (packedBytes > maxPlanBytes) {
    return {
      diagnostics: [limitDiagnostic(
        "GPU_FRONTEND_PLAN_BYTE_LIMIT",
        "plan bytes",
        packedBytes,
        maxPlanBytes,
      )],
    };
  }
  statistics.packedBytes = packedBytes;
  return plan;
}

function compileExecutionPlan(
  islands: readonly GpuIslandTransducerPlan[],
  rows: number,
  maxPlanBytes: number,
  boundaries: readonly GpuFrontendBoundaryPlan[],
  terminals: readonly TerminalPlan[],
  capacity: GpuFrontendCapacityPlan,
  throughput: "general" | "strict",
  diagnostics: Diagnostic[],
):
  | { execution: GpuFrontendExecutionPlan; tableBytes: number }
  | undefined {
  const closerByOpener = new Map<number, number>();
  const closerTerminals = new Set<number>();
  for (const boundary of boundaries) {
    if (boundary.kind !== "paired" && boundary.kind !== "separated") {
      continue;
    }
    const knownCloser = closerByOpener.get(boundary.openTerminal);
    if (
      knownCloser !== undefined &&
      knownCloser !== boundary.closeTerminal
    ) {
      diagnostics.push({
        code: "GPU_FRONTEND_AMBIGUOUS_STRUCTURAL_TERMINAL",
        severity: "error",
        backend: "webgpu",
        message:
          `GPU frontend opener terminal ${boundary.openTerminal} requires both closer ${knownCloser} and closer ${boundary.closeTerminal}.`,
      });
    }
    closerByOpener.set(boundary.openTerminal, boundary.closeTerminal);
    closerTerminals.add(boundary.closeTerminal);
  }
  for (const opener of closerByOpener.keys()) {
    if (closerTerminals.has(opener)) {
      diagnostics.push({
        code: "GPU_FRONTEND_AMBIGUOUS_STRUCTURAL_TERMINAL",
        severity: "error",
        backend: "webgpu",
        message:
          `GPU frontend terminal ${opener} is both a structural opener and closer.`,
      });
    }
  }
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return undefined;
  }

  const firstTerminals: (readonly number[])[] = [];

  const resolveFirstTerminals = (island: number): readonly number[] => {
    const cached = firstTerminals[island];
    if (cached !== undefined) {
      return cached;
    }
    // A recursive reference contributes no new first terminal.
    firstTerminals[island] = [];
    const transducer = islands[island];
    if (transducer === undefined) {
      throw new Error(`GPU frontend plan has no island ${island}.`);
    }
    const start = transducer.states[transducer.startState];
    if (start === undefined) {
      throw new Error(
        `GPU frontend island ${island} has no start state ${transducer.startState}.`,
      );
    }
    const found = new Set<number>();
    for (const transition of start.transitions) {
      if (transition.inputKind === "terminal") {
        found.add(transition.input);
        continue;
      }
      for (const terminal of resolveFirstTerminals(transition.input)) {
        found.add(terminal);
      }
    }
    const ordered = [...found].sort((left, right) => left - right);
    firstTerminals[island] = ordered;
    return ordered;
  };

  const locators: GpuFrontendLocatorPlan[] = [];
  for (const island of islands) {
    const startTerminals = resolveFirstTerminals(island.id);
    if (startTerminals.length === 0) {
      diagnostics.push({
        code: "GPU_FRONTEND_NON_LOCATABLE_ISLAND",
        severity: "error",
        backend: "webgpu",
        message:
          `GPU frontend island '${island.ruleName}' has no compiler-proven lexical start terminal.`,
      });
      continue;
    }
    const boundary = boundaries[island.id];
    if (boundary === undefined) {
      throw new Error(
        `GPU frontend island '${island.ruleName}' has no boundary ${island.id}.`,
      );
    }
    locators.push({ island: island.id, startTerminals, boundary });
  }
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return undefined;
  }

  const root = islands[0];
  if (root === undefined) {
    throw new Error("GPU frontend plan has no root island.");
  }
  const rootPlaceholders = new Set<number>();
  let rootLoop: GpuFrontendRootLoopPlan | null = null;
  let rootLoops = 0;
  for (const state of root.states) {
    for (const transition of state.transitions) {
      if (transition.inputKind !== "island") continue;
      rootPlaceholders.add(transition.input);
      if (transition.target === state.id) {
        rootLoops++;
        rootLoop = { island: transition.input, state: state.id };
      }
    }
  }
  if (rootLoops !== 1) rootLoop = null;
  const rootAnchors = Array.from(rootPlaceholders, (island, priority) => {
    const startTerminals = firstTerminals[island];
    if (startTerminals === undefined) {
      throw new Error(
        `GPU frontend root placeholder ${island} has no boundary locator.`,
      );
    }
    return { island, startTerminals, priority };
  });
  if (throughput === "strict" && rootLoop === null) {
    diagnostics.push({
      code: "GPU_FRONTEND_STRICT_ROOT_LOOP",
      severity: "error",
      backend: "webgpu",
      message:
        `GPU frontend strict throughput requires exactly one repeated root island; '${root.ruleName}' has ${rootLoops}.`,
    });
  }
  if (throughput === "strict" && rootLoop !== null) {
    const loopBoundary = boundaries[rootLoop.island];
    if (loopBoundary === undefined) {
      throw new Error(
        `GPU frontend root loop island ${rootLoop.island} has no boundary.`,
      );
    }
    if (loopBoundary.kind === "root") {
      diagnostics.push({
        code: "GPU_FRONTEND_STRICT_ROOT_BOUNDARY",
        severity: "error",
        backend: "webgpu",
        message: `GPU frontend strict root loop island '${
          islands[rootLoop.island].ruleName
        }' requires an explicit paired, separated, or terminated boundary.`,
      });
    }
    const loopIsland = islands[rootLoop.island];
    const selfNesting = loopIsland.states.some((state) =>
      state.transitions.some((transition) =>
        transition.inputKind === "island" &&
        transition.input === rootLoop.island
      )
    );
    if (selfNesting) {
      diagnostics.push({
        code: "GPU_FRONTEND_STRICT_SELF_NESTING",
        severity: "error",
        backend: "webgpu",
        message:
          `GPU frontend strict root loop island '${loopIsland.ruleName}' cannot contain itself as a nested placeholder.`,
      });
    }
  }
  if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    return undefined;
  }
  const longRegions: GpuFrontendLongRegionPlan[] = [];
  let summariesPerCandidate = 1;
  let terminalSymbols = 0;
  for (const terminal of terminals) {
    terminalSymbols = Math.max(terminalSymbols, terminal.id + 1);
  }
  const symbols = terminalSymbols + islands.length;
  const cells = rows * symbols;
  // Even three single-digit JSON arrays cost six bytes per cell, less
  // three trailing commas. Count oversize plans exactly without allocating them.
  let size = cells;
  if (cells * 6 - 3 > maxPlanBytes) size = 0;
  const targets = new Array<number>(size).fill(-1);
  const fields = new Array<number>(size).fill(-1);
  const kinds = new Array<number>(size).fill(0);
  // A default cell contributes "-1,", "-1," and "0," to the three JSON
  // arrays. Omit their final commas. Kinds always remain one digit.
  let tableBytes = Math.max(0, cells * 8 - 3);
  // Fixed ASCII portions of a state and a transition, including a comma.
  // Add decimal widths and kind names, and subtract one for true vs false.
  const stateBytes = '{"id":0,"accepting":false,"transitions":[]},'.length - 1;
  const transitionBytes =
    '{"inputKind":"","input":0,"target":0,"emit":{"kind":"","field":0}},'
      .length - 3;
  const contractions: GpuFrontendContractionPlan[] = [];
  let rowOffset = 0;
  for (const island of islands) {
    const placeholders = new Set<number>();
    const stateCount = island.states.length;
    summariesPerCandidate = Math.max(summariesPerCandidate, stateCount);
    tableBytes--; // Final state comma.
    for (const state of island.states) {
      tableBytes += stateBytes + String(state.id).length;
      if (state.accepting) tableBytes--;
      if (state.transitions.length > 0) tableBytes--; // Final transition comma.
      for (const transition of state.transitions) {
        let symbol = transition.input;
        let kind = 1;
        if (transition.inputKind === "island") {
          symbol = terminalSymbols + transition.input;
          kind = 2;
          placeholders.add(transition.input);
        }
        if (size > 0) {
          const index = (rowOffset + state.id) * symbols + symbol;
          if (targets[index] !== -1) {
            throw new Error(
              `GPU frontend dense row ${
                rowOffset + state.id
              } has duplicate symbol ${symbol}.`,
            );
          }
          targets[index] = transition.target;
          fields[index] = transition.emit.field;
          kinds[index] = kind;
        }
        // The target and field appear in both tables, replacing two -1s
        // in the dense arrays.
        const digits = String(transition.target).length +
          String(transition.emit.field).length;
        tableBytes += transitionBytes + transition.inputKind.length +
          transition.emit.kind.length + String(transition.input).length +
          2 * digits - 4;
      }
    }
    if (stateCount <= MAX_PARALLEL_CHUNK_STATES && placeholders.size === 0) {
      longRegions.push({ island: island.id, stateCount });
    }
    contractions.push({
      island: island.id,
      placeholderPriority: [...placeholders],
    });
    rowOffset += stateCount;
  }

  const multiplicityByTerminal = new Map<number, number>();
  let candidatesPerToken = 1;
  for (const locator of locators) {
    for (const terminal of locator.startTerminals) {
      let count = multiplicityByTerminal.get(terminal);
      if (count === undefined) count = 0;
      multiplicityByTerminal.set(terminal, count + 1);
      candidatesPerToken = Math.max(candidatesPerToken, count + 1);
    }
  }
  const execution: GpuFrontendExecutionPlan = {
    locators,
    rootAnchors,
    rootLoop,
    longRegions,
    denseTransitions: {
      terminalSymbols,
      symbols,
      rows,
      targets,
      fields,
      kinds,
    },
    contractions,
    bounds: {
      regionsPerToken: candidatesPerToken,
      candidatesPerToken,
      summariesPerCandidate,
      nodesPerToken: capacity.nodesPerToken,
      edgesPerToken: capacity.edgesPerToken,
      diagnosticsPerToken: 1,
    },
  };
  return { execution, tableBytes };
}

function compileBoundary(
  boundary: GpuFrontendBoundaryMetadata,
  terminals: readonly TerminalPlan[],
  diagnostics: Diagnostic[],
  path: string,
): GpuFrontendBoundaryPlan | undefined {
  if (boundary.kind === "root") {
    return { kind: "root" };
  }
  if (boundary.kind === "terminated") {
    const terminal = resolveBoundaryTerminal(
      boundary.terminal,
      terminals,
      diagnostics,
      `${path}.terminal`,
    );
    if (terminal === undefined) {
      return undefined;
    }
    return { kind: "terminated", terminal };
  }
  const openTerminal = resolveBoundaryTerminal(
    boundary.open,
    terminals,
    diagnostics,
    `${path}.open`,
  );
  const closeTerminal = resolveBoundaryTerminal(
    boundary.close,
    terminals,
    diagnostics,
    `${path}.close`,
  );
  if (openTerminal === undefined || closeTerminal === undefined) {
    return undefined;
  }
  if (openTerminal === closeTerminal) {
    diagnostics.push(metadataDiagnostic(
      "GPU_FRONTEND_MALFORMED_BOUNDARY",
      `GPU frontend ${boundary.kind} boundary uses terminal '${boundary.open}' as both opener and closer.`,
      path,
    ));
  }
  if (boundary.kind === "paired") {
    return { kind: "paired", openTerminal, closeTerminal };
  }
  const separatorTerminal = resolveBoundaryTerminal(
    boundary.separator,
    terminals,
    diagnostics,
    `${path}.separator`,
  );
  if (separatorTerminal === undefined) {
    return undefined;
  }
  if (
    separatorTerminal === openTerminal ||
    separatorTerminal === closeTerminal
  ) {
    diagnostics.push(metadataDiagnostic(
      "GPU_FRONTEND_MALFORMED_BOUNDARY",
      `GPU frontend separator '${boundary.separator}' must differ from its opening and closing terminals.`,
      path,
    ));
  }
  return {
    kind: "separated",
    openTerminal,
    closeTerminal,
    separatorTerminal,
  };
}

function resolveBoundaryTerminal(
  name: string,
  terminals: readonly TerminalPlan[],
  diagnostics: Diagnostic[],
  path: string,
): number | undefined {
  const quoted = JSON.stringify(name);
  const matches = terminals.filter((terminal) => {
    if (terminal.kind === "eof") {
      return name === "$EOF";
    }
    return terminal.display === name ||
      terminal.display === quoted ||
      terminal.key === name;
  });
  if (matches.length !== 1) {
    diagnostics.push(metadataDiagnostic(
      "GPU_FRONTEND_BOUNDARY_TERMINAL",
      `GPU frontend boundary '${name}' resolves to ${matches.length} terminals; exactly one lexically unique terminal is required.`,
      path,
    ));
    return undefined;
  }
  return matches[0].id;
}

function validateSemanticMetadata(
  metadata: GpuFrontendMetadata,
  ruleByName: ReadonlyMap<string, AnalyzedRule>,
  diagnostics: Diagnostic[],
): void {
  for (const [ruleName, recipe] of Object.entries(metadata.semantics.rules)) {
    const rule = ruleByName.get(ruleName);
    if (rule === undefined) {
      diagnostics.push(metadataDiagnostic(
        "GPU_FRONTEND_INVALID_SEMANTIC_RULE",
        `GPU frontend semantic recipe refers to unknown rule '${ruleName}'.`,
        `metadata.gpuFrontend.semantics.rules.${ruleName}`,
      ));
      continue;
    }
    if (!SEMANTIC_OPCODE_CATALOG.has(recipe.opcode)) {
      diagnostics.push(metadataDiagnostic(
        "GPU_FRONTEND_INVALID_SEMANTIC_OPCODE",
        `GPU frontend semantic opcode '${recipe.opcode}' is not in the shared opcode catalog.`,
        `metadata.gpuFrontend.semantics.rules.${ruleName}.opcode`,
      ));
    }
    if (recipe.fields === undefined) continue;
    const fields = new Set<string>();
    visitAnalyzedExpression(rule.expression, (expression) => {
      if (expression.kind === "field") fields.add(expression.name);
    });
    for (const fieldName of Object.keys(recipe.fields)) {
      if (!fields.has(fieldName)) {
        diagnostics.push(metadataDiagnostic(
          "GPU_FRONTEND_INVALID_SEMANTIC_FIELD",
          `GPU frontend semantic recipe for rule '${ruleName}' refers to unknown field '${fieldName}'.`,
          `metadata.gpuFrontend.semantics.rules.${ruleName}.fields.${fieldName}`,
        ));
      }
    }
  }
  for (
    const [key, ruleNames] of [
      ["scopes", metadata.semantics.scopes],
      ["binders", metadata.semantics.binders],
      ["references", metadata.semantics.references],
      ["patterns", metadata.semantics.patterns],
      ["typeEntries", metadata.semantics.typeEntries],
    ] as const
  ) {
    if (ruleNames === undefined) {
      continue;
    }
    for (const ruleName of ruleNames) {
      if (!ruleByName.has(ruleName)) {
        diagnostics.push(metadataDiagnostic(
          "GPU_FRONTEND_INVALID_SEMANTIC_RULE",
          `GPU frontend semantic ${key} entry refers to unknown rule '${ruleName}'.`,
          `metadata.gpuFrontend.semantics.${key}`,
        ));
      }
    }
  }
}

function compileExpression(
  expression: AnalyzedExpression,
  context: IslandCompilationContext,
  activeRules: Set<RuleId>,
  inheritedField: number,
): NfaFragment | undefined {
  if (expression.kind === "field") {
    const field = context.fieldIds.get(expression.name);
    if (field === undefined) {
      context.diagnostics.push({
        code: "GPU_FRONTEND_INVALID_FIELD",
        severity: "error",
        backend: "webgpu",
        message: `GPU frontend cannot resolve field '${expression.name}'.`,
        span: expression.span,
      });
      return undefined;
    }
    return compileExpression(
      expression.expression,
      context,
      activeRules,
      field,
    );
  }
  if (expression.kind === "literal") {
    const terminal = context.terminalByLiteralId.get(expression.literalId);
    return terminalFragment(
      terminal,
      context,
      inheritedField,
      expression.span,
    );
  }
  if (expression.kind === "ref") {
    if (
      expression.reference.kind === "token" ||
      expression.reference.kind === "skip"
    ) {
      const terminal = context.terminalByTokenId.get(
        expression.reference.tokenId,
      );
      return terminalFragment(
        terminal,
        context,
        inheritedField,
        expression.span,
      );
    }
    if (expression.reference.kind !== "rule") {
      context.diagnostics.push({
        code: "GPU_FRONTEND_UNKNOWN_REFERENCE",
        severity: "error",
        backend: "webgpu",
        message:
          `GPU frontend island contains unresolved reference '${expression.name}'.`,
        span: expression.span,
      });
      return undefined;
    }
    const ruleId = expression.reference.ruleId;
    const nestedIsland = context.islandByRule.get(ruleId);
    const selfPlaceholder = nestedIsland === context.currentIsland &&
      context.selfPlaceholderAllowed;
    if (!selfPlaceholder && activeRules.has(ruleId)) {
      const referenced = context.analyzed.rules[ruleId];
      context.diagnostics.push({
        code: "GPU_FRONTEND_RESIDUAL_RECURSION",
        severity: "error",
        backend: "webgpu",
        message:
          `GPU frontend island retains recursive reference to rule '${referenced.name}' after nested islands are replaced with placeholders.`,
        span: expression.span,
      });
      return undefined;
    }
    if (nestedIsland !== undefined) {
      return consumingFragment(context, "island", nestedIsland, inheritedField);
    }
    activeRules.add(ruleId);
    const fragment = compileExpression(
      context.analyzed.rules[ruleId].expression,
      context,
      activeRules,
      inheritedField,
    );
    activeRules.delete(ruleId);
    return fragment;
  }
  if (expression.kind === "sequence") {
    const start = nfaState(context);
    let previous = start;
    for (const child of expression.items) {
      const fragment = compileExpression(
        child,
        context,
        activeRules,
        inheritedField,
      );
      if (fragment === undefined) {
        return undefined;
      }
      previous.epsilon.push(fragment.start);
      previous = fragment.end;
    }
    return { start, end: previous };
  }
  if (expression.kind === "choice") {
    const start = nfaState(context);
    const end = nfaState(context);
    for (const option of expression.options) {
      const fragment = compileExpression(
        option,
        context,
        activeRules,
        inheritedField,
      );
      if (fragment === undefined) {
        return undefined;
      }
      start.epsilon.push(fragment.start);
      fragment.end.epsilon.push(end);
    }
    return { start, end };
  }
  if (
    expression.kind === "optional" || expression.kind === "repeat" ||
    expression.kind === "repeat1"
  ) {
    if (
      expression.kind !== "optional" &&
      isExpressionNullable(
        expression.expression,
        context.analyzed.nullableRules,
      )
    ) {
      context.diagnostics.push({
        code: "GPU_FRONTEND_ZERO_WIDTH_OUTPUT_CYCLE",
        severity: "error",
        backend: "webgpu",
        message:
          `GPU frontend island repetition in rule expression ${expression.id} can cycle without consuming a terminal.`,
        span: expression.span,
      });
      return undefined;
    }
    const start = nfaState(context);
    const end = nfaState(context);
    const fragment = compileExpression(
      expression.expression,
      context,
      activeRules,
      inheritedField,
    );
    if (fragment === undefined) {
      return undefined;
    }
    if (expression.kind !== "repeat1") start.epsilon.push(end);
    start.epsilon.push(fragment.start);
    if (expression.kind !== "optional") {
      fragment.end.epsilon.push(fragment.start);
    }
    fragment.end.epsilon.push(end);
    return { start, end };
  }
  const start = nfaState(context);
  const end = nfaState(context);
  const item = compileExpression(
    expression.item,
    context,
    activeRules,
    inheritedField,
  );
  const separator = compileExpression(
    expression.separator,
    context,
    activeRules,
    inheritedField,
  );
  if (item === undefined || separator === undefined) {
    return undefined;
  }
  start.epsilon.push(item.start);
  item.end.epsilon.push(end, separator.start);
  separator.end.epsilon.push(item.start);
  return { start, end };
}

function terminalFragment(
  terminal: TerminalPlan | undefined,
  context: IslandCompilationContext,
  field: number,
  span: SourceSpan,
): NfaFragment | undefined {
  if (terminal === undefined) {
    context.diagnostics.push({
      code: "GPU_FRONTEND_TERMINAL_IDENTITY",
      severity: "error",
      backend: "webgpu",
      message: "GPU frontend grammar symbol has no runtime terminal identity.",
      span,
    });
    return undefined;
  }
  return consumingFragment(context, "terminal", terminal.id, field);
}

// Each consuming edge owns its destination. Epsilon edges only enter
// fragment starts or the separate join states of composite expressions.
function consumingFragment(
  context: IslandCompilationContext,
  inputKind: "terminal" | "island",
  input: number,
  field: number,
): NfaFragment {
  const start = nfaState(context);
  const end = nfaState(context);
  let kind: GpuIslandEmitPlan["kind"] = "token";
  if (inputKind === "island") kind = "placeholder";
  const key = `${inputKind}:${input}`;
  let symbol = context.symbols.get(key);
  if (!symbol) {
    symbol = { key, inputKind, input, candidates: [], count: 0 };
    context.symbols.set(key, symbol);
  }
  start.transition = { symbol, to: end, emit: { kind, field } };
  return { start, end };
}

function determinizeIsland(
  rule: AnalyzedRule,
  fragment: NfaFragment,
  context: IslandCompilationContext,
  stateLimit: number,
  transitionLimit: number,
):
  | {
    states: GpuIslandStatePlan[];
    stateCount: number;
    transitionCount: number;
  }
  | undefined {
  let transitionCount = 0;
  // Each consuming edge has its own destination. Only that edge can
  // introduce it to a closure, so intern subsets by their roots.
  const subsets: (NfaState | NfaState[])[] = [fragment.start];
  const queue: NfaState[] = [];
  // Plan state numbering depends on lexicographic label order.
  const compare = (left: NfaSymbol, right: NfaSymbol) => {
    if (left.key < right.key) return -1;
    if (left.key > right.key) return 1;
    return 0;
  };
  const symbols = [...context.symbols.values()].sort(compare);
  const multiple = new Map<string, number>();
  const states: GpuIslandStatePlan[] = [];
  const outgoing: NfaSymbol[] = [];
  for (let stateId = 0; stateId < subsets.length; stateId++) {
    outgoing.length = 0;
    const roots = subsets[stateId];
    let length = 0;
    if (Array.isArray(roots)) {
      for (const root of roots) queue[length++] = root;
    } else {
      queue[length++] = roots;
    }
    for (let i = 0; i < length; i++) {
      const state = queue[i];
      if (state.seen === stateId) continue;
      state.seen = stateId;
      const edge = state.transition;
      if (!edge) {
        for (const to of state.epsilon) queue[length++] = to;
        continue;
      }
      const symbol = edge.symbol;
      const index = symbol.count++;
      if (index === 0) outgoing.push(symbol);
      // Repeated rows often reach exactly the same edges in the same
      // order. Invalidate the cached target only when that list changes.
      if (symbol.candidates[index] !== edge) {
        symbol.candidates[index] = edge;
        symbol.target = undefined;
      }
    }
    // For dense states, scan the sorted alphabet. For sparse states
    // only sort and visit their outgoing labels.
    let ordered = symbols;
    if (outgoing.length * 2 < symbols.length) {
      ordered = outgoing;
      if (ordered.length > 1) ordered.sort(compare);
    }
    // After crossing a limit, continue counting and checking ambiguity
    // for the same diagnostics, but stop materializing rejected rows.
    transitionCount += outgoing.length;
    const exceeded = stateId + 1 > stateLimit ||
      transitionCount > transitionLimit;
    const transitions: GpuIslandTransitionPlan[] = [];
    for (const symbol of ordered) {
      if (!symbol.count) continue;
      const candidates = symbol.candidates;
      if (candidates.length !== symbol.count) {
        candidates.length = symbol.count;
        symbol.target = undefined;
      }
      symbol.count = 0;
      const first = candidates[0];
      let target = symbol.target;
      if (target === undefined && candidates.length > 1) {
        const destinations = [first.to];
        for (let i = 1; i < candidates.length; i++) {
          const candidate = candidates[i];
          if (candidate.emit.field !== first.emit.field) {
            context.diagnostics.push({
              code: "GPU_FRONTEND_NONDETERMINISTIC_ISLAND",
              severity: "error",
              backend: "webgpu",
              message:
                `GPU frontend island rule '${rule.name}' has ambiguous output for input ${symbol.key}.`,
              span: rule.span,
            });
            return undefined;
          }
          destinations.push(candidate.to);
        }
        destinations.sort((a, b) => a.id - b.id);
        const key = destinations.map((root) => root.id).join(",");
        target = multiple.get(key);
        if (target === undefined) {
          target = subsets.length;
          multiple.set(key, target);
          subsets.push(destinations);
        }
      } else if (target === undefined) {
        target = first.to.target;
        if (target === undefined) {
          target = subsets.length;
          first.to.target = target;
          subsets.push(first.to);
        }
      }
      symbol.target = target;
      if (!exceeded) {
        transitions.push({
          inputKind: symbol.inputKind,
          input: symbol.input,
          target,
          emit: first.emit,
        });
      }
    }
    if (!exceeded) {
      states.push({
        id: stateId,
        accepting: fragment.end.seen === stateId,
        transitions,
      });
    }
  }
  return { states, stateCount: subsets.length, transitionCount };
}

function sortedMappings(
  mappings: Readonly<Record<string, string>> | undefined,
): GpuSemanticMappingPlan[] {
  if (mappings === undefined) {
    return [];
  }
  return Object.entries(mappings).sort(([left], [right]) =>
    left.localeCompare(right)
  ).map(([source, target]) => ({ source, target }));
}

function sortedSemanticFields(
  mappings: Readonly<Record<string, string>> | undefined,
  fieldIds: ReadonlyMap<string, number>,
): GpuSemanticFieldPlan[] {
  const fields: GpuSemanticFieldPlan[] = [];
  for (const mapping of sortedMappings(mappings)) {
    const field = fieldIds.get(mapping.source);
    if (field === undefined) {
      throw new Error(
        `GPU frontend semantic field '${mapping.source}' has no field id.`,
      );
    }
    fields.push({ ...mapping, field });
  }
  return fields;
}

function ruleIds(
  names: readonly string[] | undefined,
  ruleByName: ReadonlyMap<string, AnalyzedRule>,
): number[] {
  const ids: number[] = [];
  if (names === undefined) {
    return ids;
  }
  for (const name of names) {
    const rule = ruleByName.get(name);
    if (rule !== undefined) {
      ids.push(rule.id);
    }
  }
  return ids;
}

function metadataDiagnostic(
  code: string,
  message: string,
  path: string,
): Diagnostic {
  return {
    code,
    severity: "error",
    backend: "webgpu",
    message,
    path,
  };
}

function limitDiagnostic(
  code: string,
  subject: string,
  actual: number,
  limit: number,
): Diagnostic {
  return {
    code,
    severity: "error",
    backend: "webgpu",
    message:
      `GPU frontend generated ${actual} ${subject}, exceeding the configured limit (${limit}).`,
  };
}
