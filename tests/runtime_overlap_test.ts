import { parseGrammar } from "../src/mod.ts";
import { analyzeGrammarDocumentForWasm } from "../src/compiler/grammar_wasm_analysis.ts";
import { planRuntimeLexer } from "../src/targets/runtime/plan.ts";
import { assert, assertEquals } from "./helpers.ts";

Deno.test("combined lexer and product searches agree on overlap and coverage", () => {
  const analyzed = analyzeGrammarDocumentForWasm(parseGrammar(`
    token A priority 2 = /a/ ;
    token B priority 2 = /b/ ;
    token EITHER priority 1 = /[ab]/ ;
    token WORD = /[ab]+/ ;
    skip WS priority 1 = / +/ ;
    skip SPACE = / / ;
    contextual CTX = /a/ ;
    main = A | B | EITHER | WORD | CTX | "z" ;
  `));
  const result = planRuntimeLexer(analyzed);
  const individual = planRuntimeLexer(analyzed, { regexOverlapStateLimit: 64 });
  assertEquals(JSON.stringify(result), JSON.stringify(individual));
  assert("analysisStats" in result);
  const { analysisStats, diagnostics } = result;
  assertEquals(analysisStats.tokenOverlapPairsCompared, 21);
  assertEquals(analysisStats.literalOverlapPairsCompared, 5);
  assertEquals(analysisStats.shadowingAnalyses, 5);
  assertEquals(diagnostics.length, 8);
  assertEquals(diagnostics[6].code, "WASM_SHADOWED_TOKEN_LANGUAGE");
  assertEquals(diagnostics[7].code, "WASM_UNUSED_SKIP_DECLARATION");
});

Deno.test("disjoint token pairs still count toward work limits in source order", () => {
  const analyzed = analyzeGrammarDocumentForWasm(parseGrammar(`
    token A = /x+/ ;
    token B = /y/ ;
    contextual C = /z+/ ;
    token D = /w/ ;
    main = A | B | C | D ;
  `));
  const pairs = planRuntimeLexer(analyzed, { regexOverlapPairLimit: 4 });
  assertEquals(pairs.diagnostics.length, 1);
  assertEquals(pairs.diagnostics[0].code, "WASM_REGEX_OVERLAP_WORK_LIMIT");
  assertEquals(pairs.diagnostics[0].span?.start, analyzed.tokens[3].span.start);
  const states = planRuntimeLexer(analyzed, { regexOverlapStateLimit: 1 });
  assertEquals(states.diagnostics.length, 2);
  assertEquals(states.diagnostics[0].code, "WASM_REGEX_OVERLAP_WORK_LIMIT");
  assertEquals(
    states.diagnostics[0].span?.start,
    analyzed.tokens[1].span.start,
  );
  assertEquals(
    states.diagnostics[1].span?.start,
    analyzed.tokens[3].span.start,
  );
});

Deno.test("literal coverage and limits count each Unicode code point once", () => {
  const analyzed = analyzeGrammarDocumentForWasm(parseGrammar(
    'token BIRD = /[🦆🦉]/ ; main = BIRD | "🦆" | "🦉" ;',
  ));
  const result = planRuntimeLexer(analyzed);
  assertEquals(result.diagnostics.length, 1);
  assertEquals(result.diagnostics[0].code, "WASM_SHADOWED_TOKEN_LANGUAGE");
  assertEquals(result.diagnostics[0].related?.length, 2);
  const literal = analyzeGrammarDocumentForWasm(parseGrammar('main = "🦆" ;'));
  assert("dfa" in planRuntimeLexer(literal, { regexDfaStateLimit: 2 }));
  const limited = planRuntimeLexer(literal, { regexDfaStateLimit: 1 });
  assertEquals(limited.diagnostics[0].code, "WASM_REGEX_DFA_STATE_LIMIT");
  assertEquals(
    limited.diagnostics[0].span?.start,
    literal.literals[0].span.start,
  );
});

Deno.test("bounded overlap diagnostics retain the first error and total counts", () => {
  const source = `
    token X priority 2 = /x/ ;
    token Y priority 1 = /x/ ;
    token Z priority 1 = /x/ ;
    main = X | Y | Z ;
  `;
  const analyzed = analyzeGrammarDocumentForWasm(parseGrammar(source));
  const result = planRuntimeLexer(analyzed, { diagnosticLimit: 1 });
  assertEquals(result.diagnostics.length, 2);
  assertEquals(result.diagnostics[0].severity, "error");
  assertEquals(
    result.diagnostics[0].span?.start,
    analyzed.tokens[2].span.start,
  );
  assert(
    result.diagnostics[1].message.includes(
      "suppressed 4 additional diagnostics",
    ),
  );
  const valid = analyzeGrammarDocumentForWasm(
    parseGrammar(source.replace("Z priority 1 = /x/", "Z priority 1 = /z/")),
  );
  const warnings = planRuntimeLexer(valid, { diagnosticLimit: 1 });
  assert("analysisStats" in warnings);
  assertEquals(warnings.analysisStats.diagnosticsEmitted, 2);
  assertEquals(warnings.analysisStats.diagnosticsSuppressed, 1);
});
