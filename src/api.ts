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
import { generatedBundle } from "./bundle.ts";
import { collectBundlePathDiagnostics } from "./output.ts";
import { analyzeGrammarDocumentForWasm } from "./compiler/grammar_wasm_analysis.ts";
import { emitWasmTarget, planWasmTarget } from "./targets/wasm/plan.ts";
import { runtimeRegexLimits } from "./targets/runtime/plan.ts";
import { emitTreeSitterTarget } from "./targets/tree_sitter_grammar.ts";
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

/** Validates source text or a parsed grammar for the selected targets. */
export function validateGrammar(
  grammar: string | GrammarDocument,
  options: ValidateOptions = {},
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  planTargets(grammar, options, diagnostics, false);
  return diagnostics;
}

/** Compiles grammar source or a document, returning diagnostics without throwing. */
export function compile(
  sourceOrGrammar: string | GrammarDocument,
  options: CompileOptions = {},
): CompileResult {
  const diagnostics: Diagnostic[] = [];
  const bundle = planTargets(sourceOrGrammar, options, diagnostics, true);
  if (!bundle) return { diagnostics };
  if (diagnostics.length > 0) bundle.diagnostics = diagnostics;
  return { diagnostics, bundle };
}

/** Generates a deterministic target bundle from grammar source or a parsed grammar. */
export function generate(
  sourceOrGrammar: string | GrammarDocument,
  options: GenerateOptions = {},
): GeneratedBundle {
  const result = compile(sourceOrGrammar, options);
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
    diagnostics.push(...analyzed.diagnostics);
    if (diagnostics.some(isError)) return;

    const files: GeneratedFile[] = [];
    if (!targets.length || targets.includes("wasm")) {
      errorCode = "WASM_TARGET_INTERNAL_ERROR";
      const validateOnly = !emit && wasm.directory === undefined;
      const plan = planWasmTarget(analyzed, wasm, metadata, { validateOnly });
      diagnostics.push(...plan.diagnostics);
      if (diagnostics.some(isError)) return;
      if (!validateOnly) {
        if (!("wasm" in plan)) throw new Error("Missing Wasm plan.");
        files.push(...emitWasmTarget(plan));
      }
    }
    if (targets.includes("tree-sitter")) {
      errorCode = "TREE_SITTER_TARGET_ERROR";
      files.push(...emitTreeSitterTarget(analyzed, metadata, limits));
    }
    // Only a custom Wasm directory can intersect the fixed target paths.
    if (!emit && wasm.directory === undefined) return;
    errorCode = "GENERATION_ERROR";
    files.push(...emitTreeSitterQueryFiles(analyzed, metadata));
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
