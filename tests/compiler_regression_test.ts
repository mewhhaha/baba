import {
  buildDfa,
  buildLiteralDfa,
  minimizeDfa,
} from "../src/compiler/regex/dfa.ts";
import { buildRegexNfa } from "../src/compiler/regex/nfa.ts";
import { parsePortableRegex } from "../src/compiler/regex/parser.ts";
import {
  assert,
  assertEquals,
  assertIncludes,
  generate,
  parsePublicGrammar,
  validateGrammar,
} from "./helpers.ts";

Deno.test("cursor types distinguish rule references from quoted token and literal names", () => {
  const bundle = generate(String.raw`
    token ItemNode = /x/ ;
    module = (items:item)* ;
    item = name:ItemNode keyword:"ItemNode" escaped:"\">ItemNode"
           syntax:Syntax rule:Rule token:Token ;
    Syntax = "s" ;
    Rule = "r" ;
    Token = "t" ;
  `);
  const syntax = bundle.files.find((file) => file.path === "wasm/syntax.ts");
  assert(syntax?.encoding === "utf-8");
  const signatures = [
    'fieldArray(name: "items"): ReadonlyArray<ItemCursor>;',
    'field(name: "name"): TokenCursor<"named", "ItemNode">;',
    'field(name: "keyword"): TokenCursor<"literal", "ItemNode">;',
    'field(name: "escaped"): TokenCursor<"literal", "\\">ItemNode">;',
    'field(name: "syntax"): SyntaxCursor2;',
    'field(name: "rule"): RuleCursor2;',
    'field(name: "token"): TokenCursor2;',
  ];
  for (const signature of signatures) {
    assertIncludes(syntax.content, signature);
  }
});

Deno.test("lexer minimization merges equivalent split ranges on sparse and Unicode rows", () => {
  for (const count of [1, 100]) {
    const letters = Array.from(
      { length: count },
      (_, index) => String.fromCodePoint(0x100 + index * 2),
    ).join("");
    const ast = parsePortableRegex(
      `(a[A-C${letters}]|b([A${letters}]|B|C))wxyz`,
    );
    const dfa = minimizeDfa(buildDfa(buildRegexNfa(ast)));
    assertEquals(dfa.states.length, 7);
    const [start, choice] = dfa.states;
    assertEquals(
      JSON.stringify(start.transitions),
      '[{"start":97,"end":98,"target":1}]',
    );
    assertEquals(choice.transitions.length, count + 1);
    assertEquals(
      JSON.stringify(choice.transitions[0]),
      '{"start":65,"end":67,"target":2}',
    );
    assertEquals(dfa.states[6].selectedAccept, 0);
    assertEquals(dfa.alphabet.classCount, 7);
    assertEquals(
      dfa.alphabet.aboveAsciiRanges[1].classId,
      dfa.alphabet.asciiClasses[65],
    );
  }
});

Deno.test("literal DFA keeps sparse Unicode classes and gaps in code point order", () => {
  const chars = Array.from(
    { length: 256 },
    (_, index) => String.fromCodePoint(0x10000 + index * 2),
  );
  const dfa = minimizeDfa(buildLiteralDfa(chars.reverse().join("")));
  assertEquals(dfa.states.length, 257);
  assertEquals(dfa.alphabet.classCount, 257);
  assertEquals(dfa.alphabet.aboveAsciiRanges.length, 513);
  for (let i = 0; i < 256; i++) {
    const range = dfa.alphabet.aboveAsciiRanges[i * 2 + 1];
    assertEquals(range.start, 0x10000 + i * 2);
    assertEquals(range.classId, i + 1);
    assertEquals(dfa.alphabet.aboveAsciiRanges[i * 2 + 2].classId, 0);
  }
});

Deno.test("long nullable rule chains and cycles retain diagnostics without recursion", () => {
  const size = 10_000;
  const chain = Array.from(
    { length: size - 1 },
    (_, id) => `r${id} = r${id + 1};`,
  ).join("\n");
  const grammar = `${chain}\nr${size - 1} = r0 | "x"?;`;
  const diagnostics = validateGrammar(grammar, { wasm: { reportStats: true } });
  assertEquals(diagnostics.length, 2);
  const [cycle, stats] = diagnostics;
  assertEquals(cycle.code, "NULLABLE_RECURSIVE_CYCLE");
  assertEquals(cycle.span?.line, size);
  assertEquals(cycle.related?.length, size - 1);
  assertEquals(cycle.related?.at(-1)?.span?.line, 1);
  assertEquals(stats.code, "WASM_PLAN_STATS");
  assertIncludes(stats.message, "grammar SCCs: 1\n");
});

Deno.test("a rule waits for all required references, including forward references", () => {
  const source = 'root = first last; first = "a"; last = mid; mid = "x"?;';
  assertEquals(validateGrammar(source).length, 0);
  const errors = validateGrammar(source.replace('"x"?', "last"));
  assertEquals(
    errors.map((d) => d.code).join(),
    "NONPRODUCTIVE_ROOT,NONPRODUCTIVE_RULE,NONPRODUCTIVE_RULE",
  );
});

Deno.test("field cardinality distinguishes alternatives, sequences and repeated lists", () => {
  const bundle = generate(`
    module = (value:"a" | value:"b") (tag:"x" | "y") part:"1" part:"2"
             ((items:"q") % (seps:",")) ;
  `);
  const syntax = bundle.files.find((f) => f.path === "wasm/syntax.ts");
  assert(syntax?.encoding === "utf-8");
  for (
    const signature of [
      'field(name: "value"): TokenCursor<"literal", "a"> | TokenCursor<"literal", "b">;',
      'field(name: "tag"): TokenCursor<"literal", "x"> | null;',
      'fieldArray(name: "part"): ReadonlyArray<TokenCursor<"literal", "1"> | TokenCursor<"literal", "2">>;',
      'fieldArray(name: "items"): ReadonlyArray<TokenCursor<"literal", "q">>;',
      'fieldArray(name: "seps"): ReadonlyArray<TokenCursor<"literal", ",">>;',
    ]
  ) assertIncludes(syntax.content, signature);
});

Deno.test("expression depth is bounded before traversing a programmatic grammar", () => {
  const grammar = parsePublicGrammar('root = "a"?;');
  const rule = grammar.declarations[0];
  assert(rule.kind === "rule" && rule.expression.kind === "optional");
  const limit = { wasm: { grammarExpressionDepthLimit: 2 } };
  assertEquals(validateGrammar(grammar, limit).length, 0);
  const leaf = rule.expression.expression;
  rule.expression = {
    kind: "choice",
    options: [rule.expression, rule.expression],
    span: rule.span,
  };
  const diagnostics = validateGrammar(grammar, limit);
  assertEquals(diagnostics.length, 1);
  assertEquals(diagnostics[0].code, "PORTABLE_GRAMMAR_EXPRESSION_DEPTH_LIMIT");
  assertEquals(diagnostics[0].span?.start, leaf.span.start);
  assertIncludes(diagnostics[0].message, "(2)");
  for (let n = 0; n < 20_000; n++) {
    rule.expression = {
      kind: "optional",
      expression: rule.expression,
      span: rule.span,
    };
  }
  const deep = validateGrammar(grammar);
  assertEquals(deep.length, 1);
  assertEquals(deep[0].code, "PORTABLE_GRAMMAR_EXPRESSION_DEPTH_LIMIT");
  assertIncludes(deep[0].message, "(1024)");
});
