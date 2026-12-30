import { benchmarkParsers, type Operation } from "./paired_bench.ts";
import type {
  LexTapeResult,
  ParserInstance,
  RuleCursor,
} from "../src/runtime/generated_wasm.ts";

function readCursor(root: RuleCursor, text: boolean): number {
  let checksum = 0;
  for (let index = 0; index < root.childCount; index++) {
    const rule = root.child(index);
    if (rule === undefined || rule.type !== "rule") {
      throw new Error("Cursor benchmark has no statement.");
    }
    for (let child = 0; child < rule.childCount; child++) {
      const token = rule.child(child);
      if (token === undefined || token.type !== "token") {
        throw new Error("Cursor benchmark has no token.");
      }
      checksum += token.span.end - token.span.start;
      if (text) checksum += token.text.length;
    }
    if (text) {
      for (const name of ["name", "value"]) {
        const value = rule.field(name);
        if (
          value === undefined || value === null || !("type" in value) ||
          value.type !== "token"
        ) {
          throw new Error(`Cursor benchmark has no '${name}' field.`);
        }
        checksum += value.text.length;
      }
    }
  }
  return checksum;
}

function operations(parser: ParserInstance, source: string): Operation[] {
  const count = source.length / statement.length;
  const operations: Operation[] = [];
  for (
    const mode of [
      "parse only",
      "first spans",
      "first text and fields",
      "cached text and fields",
    ]
  ) {
    let cached: RuleCursor | undefined;
    operations.push({
      name: `cursor: ${mode}`,
      codeUnits: source.length,
      run: () => {
        let root: RuleCursor;
        if (mode === "cached text and fields" && cached !== undefined) {
          root = cached;
        } else {
          const parsed = parser.parse(source, { preserveTrivia: false });
          if (!parsed.ok || parsed.cursor.span.end !== source.length) {
            throw new Error("Cursor benchmark returned invalid source.");
          }
          root = parsed.cursor;
          if (mode === "cached text and fields") cached = root;
        }
        if (mode === "parse only") return;
        let text = true;
        let expected = count * 40;
        if (mode === "first spans") {
          text = false;
          expected = count * 15;
        }
        if (readCursor(root, text) !== expected) {
          throw new Error("Cursor benchmark returned invalid spans or text.");
        }
      },
    });
  }
  for (const mode of ["lex only", "first spans", "first text", "cached text"]) {
    let cached: LexTapeResult | undefined;
    operations.push({
      name: `lexer: ${mode}`,
      codeUnits: source.length,
      run: () => {
        let result: LexTapeResult;
        if (mode === "cached text" && cached !== undefined) result = cached;
        else {
          result = parser.lex(source, { preserveTrivia: true });
          if (mode === "cached text") cached = result;
        }
        if (result.diagnostics.length !== 0) {
          throw new Error("Lexer benchmark returned invalid source.");
        }
        if (mode === "lex only") return;
        let checksum = 0;
        for (let index = 0; index < result.tokenTape.length; index++) {
          const token = result.tokenTape.token(index);
          if (token === undefined) {
            throw new Error(`Lexer benchmark has no token ${index}.`);
          }
          if (mode === "first spans") {
            checksum += token.span.end - token.span.start;
          } else checksum += token.text.length;
        }
        if (checksum !== source.length) {
          throw new Error("Lexer benchmark returned invalid spans or text.");
        }
      },
    });
  }
  return operations;
}

const statement = "let value = other;\n";
await benchmarkParsers(
  12,
  50,
  [4096, Math.ceil(512 * 1024 / statement.length)].map(
    (count) => (parser) => operations(parser, statement.repeat(count)),
  ),
);
