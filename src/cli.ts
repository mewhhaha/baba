/**
 * Command-line entrypoint for compiling grammar source to generated targets.
 *
 * @module
 */

import type {
  CompileOptions,
  Diagnostic,
  GenerateTarget,
  GrammarDocument,
  WasmTargetOptions,
} from "./ast.ts";
import {
  applyBundle,
  BabaError,
  compile,
  formatDiagnostic,
  parseGrammar,
  parseMetadata,
  validateGrammar,
} from "./mod.ts";
import { isError, toBabaError } from "./errors.ts";

interface Options {
  command: "check" | "generate";
  input?: string;
  outDir?: string;
  metadataPath?: string;
  name: string;
  rootRule?: string;
  targets: GenerateTarget[];
  wasm: WasmTargetOptions;
  listFiles: boolean;
  explainTargets: boolean;
  diagnosticFormat: "text" | "json";
  help: boolean;
}

const limitFlags = {
  "--lexer-state-limit": "lexerStateLimit",
  "--regex-source-length-limit": "regexSourceLengthLimit",
  "--regex-nesting-limit": "regexNestingLimit",
  "--regex-ast-node-limit": "regexAstNodeLimit",
  "--regex-bounded-repeat-limit": "regexBoundedRepeatLimit",
  "--regex-nfa-state-limit": "regexNfaStateLimit",
  "--regex-dfa-state-limit": "regexDfaStateLimit",
  "--regex-overlap-state-limit": "regexOverlapStateLimit",
  "--regex-overlap-pair-limit": "regexOverlapPairLimit",
  "--grammar-expression-depth-limit": "grammarExpressionDepthLimit",
  "--diagnostic-limit": "diagnosticLimit",
  "--wasm-generated-byte-limit": "generatedByteLimit",
} as const;

class CliDiagnosticsError extends Error {
  constructor(readonly diagnostics: readonly Diagnostic[]) {
    super("CLI diagnostics contain errors");
    this.name = "CliDiagnosticsError";
  }
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    const index = Deno.args.lastIndexOf("--diagnostic-format");
    const json = index !== -1 && Deno.args[index + 1] === "json";
    if (error instanceof CliDiagnosticsError) {
      emitDiagnostics(error.diagnostics, json);
    } else if (error instanceof BabaError) {
      emitDiagnostics([error.toDiagnostic()], json);
    } else {
      throw error;
    }
    Deno.exit(1);
  }
}

/** Runs the Baba CLI with explicit argv-style arguments. */
export async function main(args: string[]): Promise<void> {
  const options = parseArgs(args);
  if (options.help) {
    console.log(helpText());
    return;
  }
  if (!options.input) {
    throw new BabaError({
      code: "CLI_MISSING_INPUT",
      message: "Missing grammar input. Run with --help for usage.",
    });
  }

  const source = await readInput(options.input);
  const { name, rootRule, targets, wasm } = options;
  const settings: CompileOptions = { name, rootRule, targets, wasm };
  if (options.metadataPath) {
    settings.metadata = parseMetadata(await readInput(options.metadataPath));
  }
  const json = options.diagnosticFormat === "json";
  if (options.explainTargets) {
    explainTargets(parseGrammar(source), settings, json);
    return;
  }
  if (options.command === "check" && !options.listFiles) {
    const diagnostics = validateGrammar(source, settings);
    if (diagnostics.some(isError)) throw new CliDiagnosticsError(diagnostics);
    emitDiagnostics(diagnostics, json);
    return;
  }

  const { diagnostics, bundle } = compile(source, settings);
  if (!bundle) throw new CliDiagnosticsError(diagnostics);
  if (options.listFiles || !options.outDir) {
    console.log(bundle.files.map((file) => file.path).join("\n"));
  } else {
    try {
      await applyBundle(bundle, { root: options.outDir });
    } catch (error) {
      throw new CliDiagnosticsError([
        ...diagnostics,
        toBabaError(error, "CLI_WRITE_ERROR").toDiagnostic(),
      ]);
    }
  }
  emitDiagnostics(diagnostics, json);
}

async function readInput(path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    const diagnostic = toBabaError(error, "CLI_READ_ERROR").toDiagnostic();
    throw new BabaError({ ...diagnostic, path }, { cause: error });
  }
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    command: "generate",
    name: "grammar",
    targets: [],
    wasm: {},
    listFiles: false,
    explainTargets: false,
    diagnosticFormat: "text",
    help: false,
  };
  let i = 0;
  if (args[0] === "generate" || args[0] === "check") {
    options.command = args[0];
    i = 1;
  }
  function value(label: string): string {
    const arg = args[i];
    const next = args[++i];
    if (!next || next.startsWith("-")) {
      throw new BabaError({
        code: "CLI_BAD_ARGS",
        message: `Expected ${label} after ${arg}`,
      });
    }
    return next;
  }
  for (; i < args.length; i++) {
    const arg = args[i];
    if (Object.hasOwn(limitFlags, arg)) {
      const limit = Number(value("positive integer"));
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new BabaError({
          code: "CLI_BAD_ARGS",
          message: `Expected positive integer after ${arg}`,
        });
      }
      options.wasm[limitFlags[arg as keyof typeof limitFlags]] = limit;
      continue;
    }
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "--out":
        options.outDir = value("directory");
        break;
      case "--name":
        options.name = value("grammar name");
        break;
      case "--root":
        options.rootRule = value("rule name");
        break;
      case "--target": {
        const target = value("target");
        if (target === "all") options.targets = ["wasm", "tree-sitter"];
        else if (target === "tree-sitter" || target === "wasm") {
          if (!options.targets.includes(target)) options.targets.push(target);
        } else {
          throw new BabaError({
            code: "CLI_BAD_ARGS",
            message:
              `Unknown target '${target}'. Expected wasm, tree-sitter, or all.`,
          });
        }
        break;
      }
      case "--wasm-dir":
        options.wasm.directory = value("directory");
        break;
      case "--preserve-trivia":
      case "--discard-trivia":
        options.wasm.preserveTrivia = arg === "--preserve-trivia";
        break;
      case "--wasm-stats":
        options.wasm.reportStats = true;
        break;
      case "--metadata":
      case "--meta":
        options.metadataPath = value("metadata path");
        break;
      case "--list-files":
        options.listFiles = true;
        break;
      case "--explain-targets":
        options.explainTargets = true;
        break;
      case "--diagnostic-format": {
        const format = value("format");
        if (format !== "text" && format !== "json") {
          throw new BabaError({
            code: "CLI_BAD_ARGS",
            message: `Unknown diagnostic format '${format}'`,
          });
        }
        options.diagnosticFormat = format;
        break;
      }
      default:
        if (arg.startsWith("-")) {
          throw new BabaError({
            code: "CLI_BAD_ARGS",
            message: `Unknown option '${arg}'`,
          });
        }
        if (options.input) {
          throw new BabaError({
            code: "CLI_BAD_ARGS",
            message: `Unexpected extra input '${arg}'`,
          });
        }
        options.input = arg;
    }
  }
  return options;
}

function helpText(): string {
  return `baba - compile explicit grammar source to generated parser artifacts

Usage:
  baba <grammar.baba> --out generated
  baba check <grammar.baba>
  baba generate <grammar.baba> --out generated

Options:
  --out         Output directory. Omit to print file paths
  --name        Grammar name (default grammar). Use a C identifier for Tree-sitter
  --root        Root grammar rule. Defaults to the first grammar rule
  --target      Output target: wasm, tree-sitter, or all
  --wasm-dir    Wasm target output directory. Defaults to wasm
  --preserve-trivia  Preserve skip matches as trivia tokens
  --discard-trivia   Omit skip matches from generated lexer output
  --wasm-stats   Emit Wasm lexer/island planning statistics
  --metadata    JSON metadata for parser policy, Tree-sitter shaping, and queries
  --meta        Alias for --metadata
  --diagnostic-format  Diagnostic output format: text or json. Defaults to text
  --explain-targets  Print target support diagnostics
  --list-files  Print generated file paths without writing output files

Planning limits (positive integers):
${Object.keys(limitFlags).map((flag) => `  ${flag}`).join("\n")}`;
}

function explainTargets(
  grammar: GrammarDocument,
  settings: CompileOptions,
  json: boolean,
): void {
  const reports = (["wasm", "tree-sitter"] as const).map((target) => {
    const diagnostics = validateGrammar(grammar, {
      ...settings,
      targets: [target],
    });
    let status = "supported";
    if (diagnostics.some(isError)) status = "unsupported";
    else if (diagnostics.some((d) => d.severity === "warning")) {
      status = "supported with warnings";
    }
    return { target, status, diagnostics };
  });
  const strict = settings.metadata?.gpuFrontend?.throughput === "strict";
  if (json) {
    console.log(JSON.stringify({ strict, reports }, null, 2));
    return;
  }
  console.log("Target support:");
  const labels = { wasm: "Wasm", "tree-sitter": "Tree-sitter" };
  for (const { target, status, diagnostics } of reports) {
    console.log(`${labels[target]}: ${status}`);
    for (const diagnostic of diagnostics) {
      console.log(formatDiagnostic(diagnostic));
    }
  }
  if (!strict) {
    console.log(
      'Wasm is lexer-only without gpuFrontend.throughput set to "strict".',
    );
  }
}

function emitDiagnostics(
  diagnostics: readonly Diagnostic[],
  json: boolean,
): void {
  if (diagnostics.length === 0) return;
  if (json) {
    console.error(JSON.stringify(diagnostics, null, 2));
    return;
  }
  for (const diagnostic of diagnostics) {
    console.error(formatDiagnostic(diagnostic));
  }
}
