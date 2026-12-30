import {
  type CompileOptions,
  createCompiler,
  parseGrammar,
} from "../src/mod.ts";
import { analyzeGrammarDocumentForWasm } from "../src/compiler/grammar_wasm_analysis.ts";
import {
  planRuntimeLexer,
  type RuntimeLexerCache,
} from "../src/targets/runtime/plan.ts";
import {
  assert,
  assertEquals,
  assertThrowsIncludes,
  compile,
  validateGrammar,
} from "./helpers.ts";

const source = 'token ID = /[a-z]+/ ; skip WS = /[ ]+/ ; main = name:ID ";" ;';

function snapshot(value: unknown) {
  return JSON.stringify(value, (_, item) => {
    if (item instanceof Uint8Array) return item.toHex();
    return item;
  });
}

Deno.test("validation primes the lexer without binding fields from the old grammar", () => {
  const cache: RuntimeLexerCache = {};
  const initial = analyzeGrammarDocumentForWasm(parseGrammar(source));
  for (const entry of [undefined, cache, cache]) {
    const result = planRuntimeLexer(initial, {}, {
      cache: entry,
      diagnosticsOnly: true,
    });
    assert(!("lexer" in result));
    assertEquals(result.diagnostics.length, 0);
  }
  assert(cache.entry);
  const { lexer } = cache.entry.tables;
  const renamed = parseGrammar(source.replace("name:", "value:"));
  const plan = planRuntimeLexer(analyzeGrammarDocumentForWasm(renamed), {}, {
    cache,
  });
  assert("lexer" in plan && plan.lexer === lexer);
  assertEquals(plan.schemas[0].fields.length, 1);
  assertEquals(plan.schemas[0].fields[0].name, "value");
});

Deno.test("compiler reuses lexer tables while rebinding fields and checking progress", () => {
  const cache: RuntimeLexerCache = {};
  const plan = (text: string) =>
    planRuntimeLexer(
      analyzeGrammarDocumentForWasm(parseGrammar(text)),
      {},
      { cache },
    );
  const first = plan(source);
  const rename = plan(source.replace("name:", "value:"));
  assert("lexer" in first && "lexer" in rename);
  assert(first.lexer === rename.lexer && first.dfa === rename.dfa);
  assert(snapshot(first.schemas) !== snapshot(rename.schemas));
  const invalid = "\n" + source.replace("name:ID", "(ID?)*");
  assertEquals(
    snapshot(plan(invalid).diagnostics),
    snapshot(validateGrammar(invalid)),
  );
  assertEquals(
    plan(invalid).diagnostics[0]?.code,
    "RUNTIME_PARSER_NULLABLE_REPETITION",
  );
  const regexes = cache.entry?.regexAnalysis;
  assert(regexes);
  const changed = plan(source.replace('";"', '":"'));
  assert("lexer" in changed && first.lexer !== changed.lexer);
  assertEquals(cache.entry?.regexAnalysis, regexes);
  const overlap = source.replace('";"', '" "');
  assertEquals(
    snapshot(plan(overlap).diagnostics),
    snapshot(validateGrammar(overlap)),
  );
  const restored = plan(source);
  assert("lexer" in restored && first.lexer !== restored.lexer);
  const large = source.replace("[a-z]+", "a{256}");
  const capped = plan(large);
  assert("lexer" in capped);
  assertEquals(cache.entry?.regexAnalysis, undefined);
  const same = plan(large);
  assert("lexer" in same && same.lexer === capped.lexer);
});

Deno.test("compiler returns independent files and respects mutable documents and options", () => {
  const compiler = createCompiler();
  const grammar = parseGrammar(source);
  const wasm = { reportStats: true, preserveTrivia: true, directory: "out" };
  const options = { wasm, targets: ["wasm", "tree-sitter"] as const };
  const first = compiler.generate(grammar, options);
  for (const file of first.files) {
    if (file.encoding === "binary") file.content.fill(0);
  }
  wasm.preserveTrivia = false;
  wasm.directory = "next";
  assertEquals(
    snapshot(compiler.compile(grammar, options)),
    snapshot(compile(grammar, options)),
  );
  const token = grammar.declarations[0];
  assert(token.kind === "token" && token.pattern.kind === "regex");
  token.pattern.pattern = "[A-Z]+";
  assertEquals(
    snapshot(compiler.compile(grammar, options)),
    snapshot(compile(grammar, options)),
  );
  compiler.clear();
  assertEquals(
    snapshot(compiler.generate(source)),
    snapshot(compile(source).bundle),
  );
  assertThrowsIncludes(
    () => compiler.generate(source.replace("name:ID", "UNKNOWN")),
    "UNKNOWN",
  );
});

Deno.test("compiler invalidates lexer inputs, limits, and reachability across calls", () => {
  const compiler = createCompiler();
  const roots =
    'token ID = /[a-z]+/ ; token NUM = /[0-9]+/ ; main = ID "a" ; other = NUM "b" ;';
  const contextual = 'contextual ID = /[a-z]+(?=;)/ ; main = ID ";" ;';
  const shadowed = "token A = /x/ ; token B priority 1 = /x/ ; main = A | B ;";
  const cases: [string, CompileOptions][] = [
    [roots, {}],
    [roots, { rootRule: "other" }],
    [contextual, {}],
    [contextual.replace('";"', '":"'), { wasm: { reportStats: true } }],
    [contextual.replace("(?=;)", "(?!;)"), {}],
    [source, {}],
    [source, { wasm: { lexerStateLimit: 1 } }],
    [source, { wasm: { regexOverlapPairLimit: 1 } }],
    [source.replace('";"', '":"'), { wasm: { regexDfaStateLimit: 1 } }],
    [source, { wasm: { regexDfaStateLimit: 1 } }],
    [source, { wasm: { diagnosticLimit: 0 } }],
    [source, { wasm: { generatedByteLimit: 1 } }],
    [source, { wasm: { reportStats: true } }],
    [source.replace("[ ]+", "[;]+"), {}],
    [shadowed, {}],
    ["\n\n" + shadowed, {}],
    [shadowed.replace("priority 1", "priority 0"), {}],
    [source, {}],
  ];
  for (const [text, options] of cases) {
    assertEquals(
      snapshot(compiler.validateGrammar(text, options)),
      snapshot(validateGrammar(text, options)),
    );
    assertEquals(
      snapshot(compiler.compile(text, options)),
      snapshot(compile(text, options)),
    );
  }
});
