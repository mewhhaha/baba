import type { GeneratedBundle } from "../src/mod.ts";
import { assert, assertEquals, generate, parseMetadata } from "./helpers.ts";
import { createParser } from "../src/runtime/generated_wasm.ts";

function parserFor({ files }: GeneratedBundle) {
  const wasm = files.find((file) => file.path === "wasm/parser.wasm");
  const plan = files.find((file) => file.path === "wasm/parser.plan");
  assert(wasm?.encoding === "binary" && plan?.encoding === "binary");
  return createParser({ bytes: wasm.content, plan: plan.content });
}

Deno.test("Wasm plan strings preserve a leading U+FEFF in literal tokens", () => {
  const text = "\uFEFFx";
  const parser = parserFor(generate(`main = "${text}" ;`));
  try {
    const literal = parser.lex(text).tokenTape.token(0);
    assert(literal?.type === "literal");
    assertEquals(literal.literal, text);
    assertEquals(literal.text, text);
    assertEquals(literal.span.end, text.length);
  } finally {
    parser.dispose();
  }
});

Deno.test("Wasm and Tree-sitter compact contextual guards without mixing their start states", () => {
  const ids = Array.from({ length: 100 }, (_, i) => `id${i}x`).join("|");
  const bundle = generate(
    String.raw`
    contextual TAG = /@(?=(${ids}))(?!(id2|id3)x)/ ;
    contextual GAP = /!(?=[a-z])(?!(if|in)\b)/ ;
    contextual END = /;(?=$)/ ;
    token WORD = /[a-z0-9]+/ ;
    module = TAG WORD GAP WORD END ;
  `,
    { name: "guards", targets: ["wasm", "tree-sitter"] },
  );
  const plan = bundle.files.find((file) => file.path === "wasm/parser.plan");
  const scanner = bundle.files.find((file) => file.path === "src/scanner.c");
  assert(plan?.encoding === "binary" && scanner?.encoding === "utf-8");
  // The unminimized guard has over 100 distinct prefix states. Both targets
  // store the same 13 states after merging equivalent continuations.
  const data = new DataView(plan.content.buffer, plan.content.byteOffset);
  assertEquals(data.getInt32(24 * 4, true), 13);
  assert(scanner.content.includes("#define BABA_GUARD_STATE_COUNT 13\n"));
  const parser = parserFor(bundle);
  try {
    const valid = parser.lex("@id99x!inside;");
    assertEquals(valid.diagnostics.length, 0);
    const tag = valid.tokenTape.token(0);
    assert(tag?.type === "named");
    assertEquals(tag.kind, "TAG");
    assertEquals(tag.text, "@");
    assertEquals(tag.span.end, 1);
    assertEquals(parser.lex("@id2x!if;").diagnostics.length, 2);
    assertEquals(parser.lex("@id100x!in;a").diagnostics.length, 3);
  } finally {
    parser.dispose();
  }
});

Deno.test("equal-width Wasm edits retain changed lookahead dependencies", () => {
  const parser = parserFor(generate(`
    contextual MARK = /@(?=a*b)/;
    token WORD = /[a-z]+/;
    module = (MARK WORD)*;
  `));
  try {
    const doc = parser.createDocument("@caaaac", { goal: "lex" });
    // The failed match at '@' still has the same span and kind after the
    // first edit, but now depends on the final 'c'.
    doc.applyEdits([{ start: 1, oldEnd: 2, newText: "a" }]);
    const failed = doc.lex();
    assertEquals(failed.diagnostics.length, 1);
    const update = doc.applyEdits([{ start: 6, oldEnd: 7, newText: "b" }]);
    assertEquals(update.lexer.relexedRange.start, 0);
    assertEquals(doc.lex().diagnostics.length, 0);
    const mark = doc.lex().tokenTape.token(0);
    assert(mark?.type === "named");
    assertEquals(mark.kind, "MARK");
    assertEquals(failed.tokenTape.token(1)?.text, "aaaaac");
  } finally {
    parser.dispose();
  }
});

Deno.test("sparse Wasm cursor and tape reads follow retained edits across chunk boundaries", async () => {
  const fixture = new URL(
    "../fixtures/perf/wasm/island-statements/",
    import.meta.url,
  );
  const parser = parserFor(
    generate(await Deno.readTextFile(new URL("grammar.baba", fixture)), {
      metadata: parseMetadata(
        await Deno.readTextFile(new URL("baba.json", fixture)),
      ),
    }),
  );
  try {
    const line = "let value = other;";
    const count = 14000;
    const start = 511 * line.length + 4;
    for (const trivia of ["preserve", "discard"] as const) {
      const doc = parser.createDocument(line.repeat(count), {
        goal: "parse",
        trivia,
      });
      const versions = [];
      let oldEnd = start + "value".length;
      for (const name of ["alias", "renamed", "x", "value"]) {
        const update = doc.applyEdits([{ start, oldEnd, newText: name }]);
        assertEquals(update.parser.parserActions, 0);
        oldEnd = start + name.length;
        versions.push({ parsed: doc.parse(), tape: doc.lex().tokenTape, name });
      }
      doc.dispose();
      parser.reset();
      for (const { parsed, tape, name } of versions.reverse()) {
        assert(parsed.ok);
        for (const index of [count - 1, 511, 0, 512, 510]) {
          const rule = parsed.cursor.child(index);
          assert(rule?.type === "rule");
          const token = rule.child(1);
          assert(token?.type === "token");
          assertEquals(parsed.cursor.child(index), rule);
          assertEquals(rule.children()[1], token);
          assertEquals(rule.field("name"), token);
          assertEquals(token.tokenType, "named");
          assertEquals(token.kind, "IDENT");
          let expected = "value";
          if (index === 511) expected = name;
          assertEquals(token.text, expected);
          assertEquals(tape.token(token.tokenIndex)?.text, expected);
          assertEquals(
            parsed.snapshot.slice(rule.span.start, rule.span.end),
            `let ${expected} = other;`,
          );
        }
      }
    }
  } finally {
    parser.dispose();
  }
});
