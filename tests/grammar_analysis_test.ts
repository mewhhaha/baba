import {
  analyzeGrammar,
  assert,
  assertEquals,
  parseGrammar,
} from "./helpers.ts";
import type { AnalyzedGrammar } from "./helpers.ts";

Deno.test("grammar analysis lowers syntax into stable target-neutral facts", async () => {
  const parsed = parseGrammar(
    await Deno.readTextFile("fixtures/grammar/valid/analyzable.grammar"),
  );
  assertEquals(parsed.diagnostics.length, 0);
  assert(parsed.grammar);

  const analyzed = analyzeGrammar(parsed.grammar);
  const diagnosticCodes = analyzed.diagnostics.map((diagnostic) =>
    diagnostic.code
  );
  assertEquals(diagnosticCodes.join(","), "");
  assertEquals(
    JSON.stringify(normalizeAnalysis(analyzed), null, 2),
    `{
  "name": "Analyze",
  "rootRule": 0,
  "tokens": [
    "0:token:Ident:0",
    "1:skip:Space:0:trivia"
  ],
  "modes": [
    "0:default"
  ],
  "rules": [
    "0:module:false:true:false",
    "1:item:false:true:false",
    "2:expr:false:true:false",
    "3:atom:false:true:false"
  ],
  "literals": [
    "0:let"
  ],
  "constructors": [
    "0:Module(items)",
    "1:Let(name,value)",
    "2:Name(text)"
  ],
  "fields": [
    "0:items",
    "1:name",
    "2:value"
  ],
  "expressionIslands": [
    "0:2:infix:10"
  ],
  "exports": [],
  "reachableRules": [
    0,
    1,
    2,
    3
  ],
  "reachableTokens": [
    0
  ],
  "reachableLiterals": [
    0
  ]
}`,
  );
});

Deno.test("grammar analysis captures modes layout and extensions", async () => {
  const parsed = parseGrammar(
    await Deno.readTextFile(
      "fixtures/grammar/valid/modes-layout-modules.grammar",
    ),
  );
  assertEquals(parsed.diagnostics.length, 0);
  assert(parsed.grammar);

  const analyzed = analyzeGrammar(parsed.grammar);
  const diagnosticCodes = analyzed.diagnostics.map((diagnostic) =>
    diagnostic.code
  );
  assertEquals(
    diagnosticCodes.join(","),
    "GRAMMAR_UNREACHABLE_RULE,GRAMMAR_UNUSED_TOKEN,GRAMMAR_UNUSED_TOKEN,GRAMMAR_UNUSED_TOKEN",
  );
  assertEquals(
    analyzed.modes.map((mode) => mode.name).join(","),
    "default,String",
  );
  assertEquals(
    analyzed.modules.map((module) => module.name).join(","),
    "Core.Syntax",
  );
  assertEquals(
    analyzed.exports.map((entry) => entry.name).join(","),
    "Core.Syntax.module",
  );
  assertEquals(analyzed.extensions.length, 1);
  assertEquals(analyzed.extensions[0].target, "item");
  const quote = analyzed.tokens.find((token) => token.name === "Quote");
  assert(quote);
  assert(quote.transition);
  assertEquals(quote.transition.kind, "push");
});

function normalizeAnalysis(analyzed: AnalyzedGrammar): unknown {
  return {
    name: analyzed.name,
    rootRule: analyzed.rootRule,
    tokens: analyzed.tokens.map((token) => {
      let output = `${token.id}:${token.kind}:${token.name}:${token.modeId}`;
      if (token.channel !== undefined) {
        output = `${output}:${token.channel}`;
      }
      return output;
    }),
    modes: analyzed.modes.map((mode) => `${mode.id}:${mode.name}`),
    rules: analyzed.rules.map((rule) =>
      `${rule.id}:${rule.name}:${rule.nullable}:${rule.productive}:${
        rule.sync !== undefined
      }`
    ),
    literals: analyzed.literals.map((literal) =>
      `${literal.id}:${literal.value}`
    ),
    constructors: analyzed.constructors.map((constructor) =>
      `${constructor.id}:${constructor.name}(${constructor.fields.join(",")})`
    ),
    fields: analyzed.fields.map((field) => `${field.id}:${field.name}`),
    expressionIslands: analyzed.expressionIslands.map((island) => {
      const operators = island.operators.map((operator) =>
        `${operator.kind}:${operator.precedence}`
      ).join(",");
      return `${island.id}:${island.ruleId}:${operators}`;
    }),
    exports: analyzed.exports.map((entry) => `${entry.id}:${entry.name}`),
    reachableRules: [...analyzed.reachableRules],
    reachableTokens: [...analyzed.reachableTokens],
    reachableLiterals: [...analyzed.reachableLiterals],
  };
}

Deno.test("grammar references preserve source order and exclude sync annotations", () => {
  const { grammar } = parseGrammar(`
    token A = /a/; token B = /b/; token C = /c/;
    left sync = C;
    left = A "first";
    right = B "second";
    start = right left right;
  `);
  assert(grammar);
  const a = analyzeGrammar(grammar, { rootRule: "start" });
  assertEquals([...a.reachableRules].join(), "2,1,0");
  assertEquals([...a.reachableTokens].join(), "0,1");
  assertEquals([...a.reachableLiterals].join(), "0,1");
  assertEquals(a.ruleDependents[1].join(), "2");
  assertEquals(a.diagnostics.length, 1);
  assertEquals(a.diagnostics[0].code, "GRAMMAR_UNUSED_TOKEN");
});

Deno.test("duplicate token diagnostics refer to the first token in the same mode", () => {
  const source = `token X = /x/;
    mode A { token X = /a/; }
    mode B { token X = /b/; token X in A = /c/; }
    main = X;`;
  const { grammar } = parseGrammar(source);
  assert(grammar);
  const a = analyzeGrammar(grammar);
  const duplicates = a.diagnostics.filter((d) =>
    d.code === "GRAMMAR_DUPLICATE_TOKEN"
  );
  assertEquals(duplicates.length, 1);
  assertEquals(duplicates[0].span?.start, source.indexOf("token X in A"));
  assertEquals(
    duplicates[0].related?.[0].span?.start,
    source.indexOf("token X = /a/"),
  );
});
