import type {
  BabaMetadata,
  CompileOptions,
  CompileResult,
  Diagnostic,
  GeneratedBundle,
  GeneratedFile,
  GenerateOptions,
  GrammarDocument,
  ValidateOptions,
} from "./ast.ts";
import { parseMetadata as parseBabaMetadata } from "./metadata.ts";
import { BabaError, formatDiagnostic, isError, toBabaError } from "./errors.ts";
import { parseGrammarSource } from "./grammar.ts";
import { collectBundlePathDiagnostics, generatedBundle } from "./output.ts";
import { analyzeGrammarDocumentForWasm } from "./compiler/grammar_wasm_analysis.ts";
import { emitWasmTarget, planWasmTarget } from "./targets/wasm/plan.ts";
import {
  type RuntimeLexerCache,
  runtimeRegexLimits,
} from "./targets/runtime/plan.ts";
import {
  emitTreeSitterTarget,
  resolveTreeSitterEntries,
} from "./targets/tree_sitter_grammar.ts";
import { emitTreeSitterQueryFiles } from "./targets/tree_sitter_queries.ts";

export { applyBundle } from "./output.ts";
export { BabaError, formatDiagnostic };

/** Parses grammar source into a syntax document. */
export function parseGrammar(source: string): GrammarDocument {
  const { grammar, diagnostics } = parseGrammarSource(source);
  const error = diagnostics.find(isError);
  if (error) throw new BabaError(error);
  if (!grammar) throw new BabaError(missingGrammarDocumentDiagnostic());
  return grammar;
}

/** Parses Baba metadata JSON. */
export function parseMetadata(source: string): BabaMetadata {
  try {
    return parseBabaMetadata(source);
  } catch (error) {
    throw toBabaError(error, "METADATA_ERROR");
  }
}

/** A compiler for successive revisions of a grammar. */
export interface Compiler {
  /** Check the current grammar, reusing unchanged lexer work. */
  readonly validateGrammar: typeof validateGrammar;
  /** Compile a revision with fresh diagnostics and output files. */
  readonly compile: typeof compile;
  /** Generate a revision or throw the first error. */
  readonly generate: typeof generate;
  /** Release the retained lexer plan. */
  clear(): void;
}

/** Shares at most one clean Wasm lexer plan across calls on this instance. */
export function createCompiler(): Compiler {
  const cache: RuntimeLexerCache = {};
  return {
    validateGrammar(input, options = {}) {
      return build(input, options, false, cache).diagnostics;
    },
    compile(input, options = {}) {
      return build(input, options, true, cache);
    },
    generate(input, options = {}) {
      return requireBundle(build(input, options, true, cache));
    },
    clear() {
      cache.entry = undefined;
    },
  };
}

/** Validates source text or a parsed grammar for the selected targets. */
export function validateGrammar(
  grammar: string | GrammarDocument,
  options: ValidateOptions = {},
): Diagnostic[] {
  return build(grammar, options, false).diagnostics;
}

/** Compiles grammar source or a document, returning diagnostics without throwing. */
export function compile(
  sourceOrGrammar: string | GrammarDocument,
  options: CompileOptions = {},
): CompileResult {
  return build(sourceOrGrammar, options, true);
}

function build(
  input: string | GrammarDocument,
  options: CompileOptions,
  emit: boolean,
  cache?: RuntimeLexerCache,
): { diagnostics: Diagnostic[]; bundle?: GeneratedBundle } {
  const diagnostics: Diagnostic[] = [];
  const bundle = planTargets(input, options, diagnostics, emit, cache);
  if (!bundle) return { diagnostics };
  if (diagnostics.length > 0) bundle.diagnostics = diagnostics;
  return { diagnostics, bundle };
}

/** Generates a deterministic target bundle from grammar source or a parsed grammar. */
export function generate(
  sourceOrGrammar: string | GrammarDocument,
  options: GenerateOptions = {},
): GeneratedBundle {
  return requireBundle(compile(sourceOrGrammar, options));
}

function requireBundle(result: CompileResult): GeneratedBundle {
  const error = result.diagnostics.find(isError);
  if (error) throw new BabaError(error);
  if (!result.bundle) {
    throw new BabaError({
      code: "GENERATION_ERROR",
      message: "Generation did not produce a bundle.",
    });
  }
  return result.bundle;
}

function planTargets(
  input: string | GrammarDocument,
  options: CompileOptions,
  diagnostics: Diagnostic[],
  emit: boolean,
  cache?: RuntimeLexerCache,
): GeneratedBundle | undefined {
  let errorCode = "GRAMMAR_PARSE_ERROR";
  try {
    let grammar: GrammarDocument;
    if (typeof input === "string") {
      const parsed = parseGrammarSource(input);
      diagnostics.push(...parsed.diagnostics);
      if (diagnostics.some(isError)) return;
      if (!parsed.grammar) {
        diagnostics.push(missingGrammarDocumentDiagnostic());
        return;
      }
      grammar = parsed.grammar;
    } else {
      grammar = input;
    }

    errorCode = "VALIDATION_ERROR";
    const { targets = [], wasm = {}, metadata = {}, rootRule } = options;
    for (const target of targets) {
      if (target !== "wasm" && target !== "tree-sitter") {
        diagnostics.push({
          code: "UNKNOWN_TARGET",
          message: `Unsupported generation target '${
            String(target)
          }'. Expected 'wasm' or 'tree-sitter'.`,
        });
        return;
      }
    }

    const { name: grammarName = "grammar" } = grammar;
    const { name = grammarName } = options;
    const limits = runtimeRegexLimits(wasm);
    const analyzed = analyzeGrammarDocumentForWasm(grammar, {
      name,
      rootRule,
      regexLimits: {
        sourceLengthLimit: limits.sourceLengthLimit,
        nestingLimit: limits.nestingLimit,
      },
      grammarExpressionDepthLimit: wasm.grammarExpressionDepthLimit,
    });
    for (const diagnostic of analyzed.diagnostics) diagnostics.push(diagnostic);
    if (diagnostics.some(isError)) return;

    const files: GeneratedFile[] = [];
    if (!targets.length || targets.includes("wasm")) {
      errorCode = "WASM_TARGET_INTERNAL_ERROR";
      const validateOnly = !emit && wasm.directory === undefined;
      const plan = planWasmTarget(analyzed, wasm, metadata, {
        validateOnly,
        cache,
      });
      for (const diagnostic of plan.diagnostics) diagnostics.push(diagnostic);
      if (diagnostics.some(isError)) return;
      if (!validateOnly) {
        if (!("wasm" in plan)) throw new Error("Missing Wasm plan.");
        files.push(...emitWasmTarget(plan));
      }
    }
    let editor = analyzed;
    const tree = targets.includes("tree-sitter");
    if (
      tree || metadata.word !== undefined ||
      metadata.extras?.some((extra) => extra.kind === "rule")
    ) {
      errorCode = "TREE_SITTER_TARGET_ERROR";
      const entries = resolveTreeSitterEntries(analyzed, metadata);
      editor = entries.analyzed;
      if (tree) files.push(...emitTreeSitterTarget(entries, metadata, limits));
    }
    // Only a custom Wasm directory can intersect the fixed target paths.
    if (!emit && wasm.directory === undefined) return;
    errorCode = "GENERATION_ERROR";
    files.push(...emitTreeSitterQueryFiles(editor, metadata));
    if (wasm.directory !== undefined) {
      diagnostics.push(...collectBundlePathDiagnostics(files));
    }
    if (emit && !diagnostics.some(isError)) return generatedBundle(files);
  } catch (error) {
    const diagnostic = toBabaError(error, errorCode).toDiagnostic();
    if (errorCode === "WASM_TARGET_INTERNAL_ERROR") diagnostic.backend = "wasm";
    diagnostics.push(diagnostic);
  }
}

function missingGrammarDocumentDiagnostic(): Diagnostic {
  return {
    code: "GRAMMAR_PARSE_ERROR",
    severity: "error",
    message: "Grammar parser did not produce a document.",
  };
}
