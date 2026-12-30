import type { GeneratedBundle } from "../src/mod.ts";
import {
  assert,
  assertEquals,
  assertThrowsIncludes,
  generate,
  parseMetadata,
} from "./helpers.ts";
import {
  createParser,
  createParserAsync,
} from "../src/runtime/generated_wasm.ts";

const fixture = new URL(
  "../fixtures/perf/wasm/island-statements/",
  import.meta.url,
);

function wasmAssets({ files }: GeneratedBundle) {
  const wasm = files.find((file) => file.path === "wasm/parser.wasm");
  const plan = files.find((file) => file.path === "wasm/parser.plan");
  assert(wasm?.encoding === "binary" && plan?.encoding === "binary");
  return { bytes: wasm.content, plan: plan.content };
}

const metadata = parseMetadata(
  await Deno.readTextFile(new URL("baba.json", fixture)),
);
const options = wasmAssets(generate(
  await Deno.readTextFile(new URL("grammar.baba", fixture)),
  { metadata },
));
const statement = "let value = other;";

Deno.test("Wasm operations reject non-string sources and invalid trivia policies", () => {
  const parser = createParser(options);
  try {
    for (const value of [undefined, null, 1, {}, new Uint8Array()]) {
      const source = value as unknown as string;
      const message = "source must be a string";
      assertThrowsIncludes(() => parser.lex(source), message);
      assertThrowsIncludes(() => parser.parse(source), message);
      assertThrowsIncludes(() => parser.validate(source), message);
      assertThrowsIncludes(
        () => parser.parseRecords(source, new Int32Array()),
        message,
      );
      assertThrowsIncludes(
        () => parser.createDocument(source, { goal: "parse" }),
        message,
      );
    }
    const invalid = { preserveTrivia: "no" as unknown as boolean };
    const message = "preserveTrivia must be a boolean";
    assertThrowsIncludes(() => parser.lex(statement, invalid), message);
    assertThrowsIncludes(() => parser.parse(statement, invalid), message);
    assertThrowsIncludes(() => parser.validate(statement, invalid), message);
    assertThrowsIncludes(
      () => parser.parseRecords("", new Int32Array(), invalid),
      message,
    );
    assert(parser.validate(statement, { preserveTrivia: false }).ok);
  } finally {
    parser.dispose();
  }
});

Deno.test("Wasm action limits retain positive safe integer semantics across the i32 boundary", () => {
  const parser = createParser(options);
  try {
    for (
      const maxParserActions of [2 ** 31, 2 ** 32 + 1, Number.MAX_SAFE_INTEGER]
    ) {
      const limit = { maxParserActions };
      assert(parser.parse(statement, limit).ok);
      assert(parser.validate(statement, limit).ok);
      assert(parser.parseRecords("", new Int32Array(), limit).ok);
      const document = parser.createDocument(statement, {
        goal: "parse",
        maxParserActions,
      });
      assert(document.parse().ok);
      document.applyEdits([{ start: 0, oldEnd: 0, newText: statement }]);
      assert(document.validate().ok);
    }
    const limited = parser.validate(statement, { maxParserActions: 1 });
    assert(!limited.ok);
    assertEquals(limited.diagnostics[0].code, "PARSER_TRACE_LIMIT");
  } finally {
    parser.dispose();
  }
});

Deno.test("Wasm parse reads trivia policy once before shared records are live", () => {
  const parser = createParser(options);
  try {
    let reads = 0;
    const policy = {
      get preserveTrivia() {
        reads++;
        parser.lex("!".repeat(statement.length));
        return false;
      },
    };
    const result = parser.parse(statement, policy);
    assert(result.ok);
    assertEquals(reads, 1);
    const rule = result.cursor.child(0);
    assert(rule?.type === "rule");
    const name = rule.child(1);
    assert(name?.type === "token");
    assertEquals(name.text, "value");
    assertEquals(name.tokenIndex, 1);
    assertEquals(
      parser.lex(statement, policy).tokenTape.token(1)?.text,
      "value",
    );
    assertEquals(reads, 2);
  } finally {
    parser.dispose();
  }
});

Deno.test("Wasm edits forming a surrogate pair relex the original high surrogate", () => {
  const parser = createParser(options);
  try {
    for (const oldText of ["\ud83dx", "\ud83dx\ude00"]) {
      const document = parser.createDocument(oldText, { goal: "lex" });
      let newText = "\ude00";
      if (oldText.length === 3) newText = "";
      const update = document.applyEdits([{ start: 1, oldEnd: 2, newText }]);
      assertEquals(update.lexer.relexedRange.start, 0);
      assertEquals(document.snapshot.text(), "😀");
      const lexed = document.lex();
      assertEquals(lexed.tokenTape.length, 2);
      assertEquals(lexed.tokenTape.token(0)?.text, "😀");
      assertEquals(lexed.diagnostics.length, 1);
      assertEquals(lexed.diagnostics[0].span.start, 0);
      assertEquals(lexed.diagnostics[0].span.end, 2);
      assertEquals(
        JSON.stringify(lexed.diagnostics),
        JSON.stringify(parser.lex("😀").diagnostics),
      );
    }
  } finally {
    parser.dispose();
  }
});

Deno.test("a distant edit invalidates lookahead across shifted parser chunks", () => {
  const grammar = `
    token MARK = /x(a+b)?/;
    token END = /[bc]/;
    module = statement*;
    statement = MARK "a"* END ";";
  `;
  const parser = createParser(wasmAssets(generate(grammar, { metadata })));
  try {
    const source = "xc;x" + "a".repeat(8192) + "c;";
    const doc = parser.createDocument("xc;" + source, { goal: "parse" });
    doc.applyEdits([{ start: 0, oldEnd: 3, newText: "" }]);
    assert(doc.parse().ok);
    // Changing the last letter to b lets MARK swallow the required END.
    const start = source.length - 2;
    for (const newText of ["b", "c"]) {
      const { lexer } = doc.applyEdits([{ start, oldEnd: start + 1, newText }]);
      assertEquals(lexer.relexedRange.start, 3);
      assertEquals(doc.parse().ok, newText === "c");
    }
    doc.dispose();
  } finally {
    parser.dispose();
  }
});

Deno.test("incremental Wasm widens past long tokens, split surrogates and guard dependencies", () => {
  const parser = createParser(wasmAssets(generate(`
    contextual MARK = /x(?=a+😀b)/;
    contextual MISS = /y(?!a+😀b)/;
    token WORD = /a+😀[bc]/;
    module = ((MARK | MISS) WORD)*;
  `)));
  try {
    for (const count of [63, 64, 4096]) {
      const word = "a".repeat(count) + "😀b";
      const document = parser.createDocument("!" + word + "x" + word, {
        goal: "lex",
      });
      const update = document.applyEdits([{
        start: 0,
        oldEnd: 1,
        newText: "x",
      }]);
      assertEquals(update.lexer.relexedRange.end, 1 + word.length);
      assertEquals(document.lex().diagnostics.length, 0);
      const mark = document.lex().tokenTape.token(0);
      assert(mark?.type === "named");
      assertEquals(mark.kind, "MARK");
      assertEquals(update.lexer.reusedTokens, 3);

      for (
        const edit of [
          { start: 0, oldEnd: 1, newText: "y" },
          { start: word.length, oldEnd: word.length + 1, newText: "c" },
          { start: 1, oldEnd: 2, newText: "aa" },
        ]
      ) {
        const { lexer } = document.applyEdits([edit]);
        assertEquals(lexer.relexedRange.start, 0);
        const fresh = parser.lex(document.snapshot.text());
        const actual = document.lex();
        assertEquals(
          JSON.stringify(actual.diagnostics),
          JSON.stringify(fresh.diagnostics),
        );
        assertEquals(actual.tokenTape.length, fresh.tokenTape.length);
        for (let i = 0; i < fresh.tokenTape.length; i++) {
          assertEquals(
            JSON.stringify(actual.tokenTape.token(i)),
            JSON.stringify(fresh.tokenTape.token(i)),
          );
        }
      }
      const miss = document.lex().tokenTape.token(0);
      assert(miss?.type === "named");
      assertEquals(miss.kind, "MISS");
      document.dispose();
    }
  } finally {
    parser.dispose();
  }
});

Deno.test("distant edits reuse parser work across shifts and invalidate a later error", () => {
  const parser = createParser(options);
  const source = statement.repeat(256);
  const last = source.length - statement.length + 4;
  try {
    for (const trivia of ["preserve", "discard"] as const) {
      const doc = parser.createDocument(source, { goal: "parse", trivia });
      const before = doc.parse();
      const update = doc.applyEdits([
        { start: 4, oldEnd: 9, newText: "x" },
        { start: last, oldEnd: last + 5, newText: "longName" },
      ]);
      assertEquals(update.parser.reuseChecks, 2);
      assertEquals(update.parser.parserActions, 0);
      assertEquals(update.lexer.createdTokens, 4);
      assert(update.lexer.scannedCodeUnits < 20);
      const after = doc.parse();
      const invalid = doc.applyEdits([
        { start: 0, oldEnd: 0, newText: "   " },
        { start: last - 4, oldEnd: last + 4, newText: "@" },
      ]);
      assert(invalid.parser.parserActions > 0);
      const failed = doc.parse();
      assert(!failed.ok);
      assertEquals(failed.diagnostics[0].span.start, last - 1);
      doc.dispose();

      for (
        const [result, text, start] of [
          [before, "value", last],
          [after, "longName", last - 4],
        ] as const
      ) {
        assert(result.ok);
        const child = result.cursor.child(255);
        assert(child?.type === "rule");
        const name = child.field("name");
        assert(name && "type" in name && name.type === "token");
        assertEquals(name.text, text);
        assertEquals(name.span.start, start);
      }
    }
  } finally {
    parser.dispose();
  }
});

Deno.test("distant scans merge across long tokens and count overlapping lookahead once", () => {
  const parser = createParser(wasmAssets(generate(`
    token TAG = /[xy]/;
    token RUN = /a+/;
    token END = /b/;
    module = (TAG | RUN | END)*;
  `)));
  try {
    for (
      const [prefix, oldEnd, newText] of [["", 3, "a"], ["x", 1, "y"]] as const
    ) {
      const doc = parser.createDocument(prefix + "a".repeat(4096), {
        goal: "lex",
      });
      const { lexer } = doc.applyEdits([
        { start: 0, oldEnd, newText },
        { start: 2048, oldEnd: 2052, newText: "b" },
      ]);
      assertEquals(lexer.scannedCodeUnits, doc.snapshot.length);
      const tape = doc.lex().tokenTape;
      assertEquals(tape.token(tape.length - 3)?.text, "b");
      assertEquals(tape.token(tape.length - 2)?.span.end, doc.snapshot.length);
      doc.dispose();
    }
  } finally {
    parser.dispose();
  }
});

Deno.test("shifted token boundaries converge before a long unchanged suffix", () => {
  const parser = createParser(wasmAssets(generate(`
    token PAIR = /[ab][ab]/;
    token ONE = /[ab]/;
    token LONG = /c+/;
    module = (PAIR | ONE | LONG)*;
  `)));
  const count = 4096;
  const source = "aa".repeat(count) + "c".repeat(131072);
  const doc = parser.createDocument(source, { goal: "lex" });
  try {
    doc.applyEdits(Array.from({ length: count }, (_, i) => ({
      start: i * 2,
      oldEnd: i * 2 + 1,
      newText: "b",
    })));
    const prior = doc.lex().tokenTape;
    // Every pair shifts by one code unit until the final singleton.
    const { lexer } = doc.applyEdits([{ start: 0, oldEnd: 1, newText: "" }]);
    assertEquals(lexer.createdTokens, count);
    assertEquals(lexer.reusedTokens, 1);
    assertEquals(lexer.scannedCodeUnits, count * 2);
    const shifted = doc.lex().tokenTape;
    const tail = count * 2 - 1;
    doc.applyEdits([{ start: tail, oldEnd: tail + 1, newText: "b" }]);
    assertEquals(doc.lex().tokenTape.token(count - 1)?.text, "ab");
    assertEquals(prior.token(count - 1)?.text, "ba");
    assertEquals(shifted.token(count - 1)?.text, "a");
    assertEquals(shifted.token(count)?.span.start, tail);
    assertEquals(prior.token(count)?.span.start, tail + 1);
  } finally {
    doc.dispose();
    parser.dispose();
  }
});

Deno.test("partial source uploads and external records invalidate the previous full source", () => {
  const parser = createParser(options);
  try {
    const source = statement.repeat(128);
    const doc = parser.createDocument(source, { goal: "parse" });
    assert(parser.validate(source).ok);
    doc.applyEdits([{ start: 4, oldEnd: 9, newText: "replacement" }]);
    assert(doc.parse().ok);
    assertEquals(parser.lex(source).tokenTape.token(2)?.text, "value");
    assert(parser.parseRecords("", new Int32Array()).ok);
    assert(parser.validate(source).ok);
    assertEquals(doc.snapshot.slice(4, 15), "replacement");
    doc.dispose();
  } finally {
    parser.dispose();
  }
});

Deno.test("Wasm batch edits share unchanged pieces without altering retained snapshots", () => {
  const parser = createParser(options);
  try {
    const source = statement.repeat(256);
    const document = parser.createDocument(source, { goal: "parse" });
    const edits = Array.from({ length: 256 }, (_, index) => {
      const start = index * statement.length + 4;
      return { start, oldEnd: start + 5, newText: "first" };
    });
    document.applyEdits(edits);
    const previous = document.snapshot;
    document.applyEdits(
      edits.map((edit) => ({
        ...edit,
        start: edit.start + 1,
        oldEnd: edit.oldEnd - 1,
        newText: "oooba",
      })),
    );
    const middle = document.snapshot;
    const line = "let fooobat = other;";
    const sites = [1, 128, 254];
    document.applyEdits(sites.map((index) => {
      const start = index * line.length + 4;
      return { start, oldEnd: start + 7, newText: "changed" };
    }));
    // Read back across both old and new piece boundaries, out of order.
    for (const index of [254, 1, 253, 128, 0, 255]) {
      const start = index * line.length;
      let expected = line;
      if (sites.includes(index)) expected = "let changed = other;";
      assertEquals(
        document.snapshot.slice(start, start + line.length),
        expected,
      );
    }
    assertEquals(previous.text(), "let first = other;".repeat(256));
    assertEquals(middle.text(), line.repeat(256));
    const parsed = document.parse();
    assert(parsed.ok);
    assertEquals(parsed.cursor.childCount, 256);
  } finally {
    parser.dispose();
  }
});

Deno.test("Wasm plan and module downloads overlap and cancel together on failure", async () => {
  const url = new URL("https://example.invalid/parser.wasm");
  const planUrl = new URL("https://example.invalid/parser.plan");
  const original = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = (input) => {
      calls++;
      let bytes = options.plan;
      if (input === url) bytes = options.bytes;
      return Promise.resolve(new Response(new Uint8Array(bytes)));
    };
    const pending = createParserAsync({ url, planUrl });
    assertEquals(calls, 2);
    const parser = await pending;
    assert(parser.validate(statement).ok);
    parser.dispose();

    let aborted = false;
    globalThis.fetch = (input, init) => {
      if (input === planUrl) {
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    };
    const error = await createParserAsync({ url, planUrl }).catch((error) =>
      error
    );
    assert(error instanceof Error && error.message.includes("HTTP 404"));
    assert(aborted);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("Wasm disposal invalidates live documents and keeps retained results readable", () => {
  const parser = createParser(options);
  const closed = parser.createDocument(statement, { goal: "parse" });
  const active = parser.createDocument(statement, { goal: "lex" });
  const retained = active.lex();
  closed.dispose();
  assertThrowsIncludes(() => closed.parse(), "document is disposed");
  assertEquals(active.version, 0);
  parser.dispose();
  parser.dispose();
  assertThrowsIncludes(() => active.lex(), "document is disposed");
  assertThrowsIncludes(() => parser.reset(), "instance is disposed");
  assertEquals(retained.tokenTape.token(0)?.text, "let");
});
