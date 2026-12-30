import type {
  GrammarDeclaration,
  GrammarExpression,
  GrammarExpressionOperator,
  GrammarModeTransition,
  GrammarParseResult,
  GrammarTerminalPattern,
  GrammarTokenDeclaration,
} from "./ast.ts";
import { grammarParserWasmBytes } from "./grammar_parser_wasm_bytes.ts";

interface GrammarParserExports {
  readonly memory: WebAssembly.Memory;
  readonly grammar_parser_alloc: (len: number) => number;
  readonly grammar_parser_parse: (ptr: number, len: number) => bigint;
}

let parserModule: WebAssembly.Module | undefined;
let parserExports: WeakRef<GrammarParserExports> | undefined;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

export function parseGrammarSource(source: string): GrammarParseResult {
  const parser = grammarParser();
  // The common ASCII source fits exactly. Retry once with the actual byte
  // count for Unicode instead of holding a second copy of every grammar.
  let length = source.length;
  let ptr = parser.grammar_parser_alloc(length) >>> 0;
  if (!ptr) throw new RangeError("Grammar source exceeds parser memory.");
  const output = new Uint8Array(parser.memory.buffer, ptr, length);
  if (encoder.encodeInto(source, output).read !== length) {
    const bytes = encoder.encode(source);
    length = bytes.length;
    ptr = parser.grammar_parser_alloc(length) >>> 0;
    if (!ptr) throw new RangeError("Grammar source exceeds parser memory.");
    new Uint8Array(parser.memory.buffer, ptr, length).set(bytes);
  }
  const packed = parser.grammar_parser_parse(ptr, length);
  const result = readGrammar(
    new DataView(
      parser.memory.buffer,
      Number(packed >> 32n) >>> 0,
      Number(packed & 0xffff_ffffn),
    ),
  );
  if (result.diagnostics.length > 0) {
    // JSON and text output repeat excerpts. Limit the total and read only
    // the affected lines, even for an error near the end of a large file.
    let remaining = 64 * 1024;
    for (const diagnostic of result.diagnostics) {
      if (!diagnostic.span) continue;
      const { start, column } = diagnostic.span;
      const from = start - column + 1;
      const [line] = source.slice(from, from + remaining + 1).split(
        /[\r\n]/,
        1,
      );
      if (line.length > remaining) break;
      diagnostic.sourceLine = line;
      remaining -= line.length;
    }
  }
  return result;
}

function grammarParser(): GrammarParserExports {
  // Keep the compiled module, but let GC reclaim idle high-water memory.
  const cached = parserExports?.deref();
  if (cached) return cached;
  if (!parserModule) {
    parserModule = new WebAssembly.Module(grammarParserWasmBytes());
  }
  const parser = new WebAssembly.Instance(parserModule)
    .exports as unknown as GrammarParserExports;
  parserExports = new WeakRef(parser);
  return parser;
}

// The private grammar parser writes the tree in preorder as little-endian u32
// fields with one UTF-8 pool. Each string ends at a UTF-16 offset.
function readGrammar(view: DataView): GrammarParseResult {
  let index = 0;
  let start = 0;
  function word() {
    const n = view.getUint32(index, true);
    index += 4;
    return n;
  }
  const pool = decoder.decode(new Uint8Array(view.buffer, word(), word()));
  function text() {
    const end = word();
    const s = pool.slice(start, end);
    start = end;
    return s;
  }
  function span() {
    return { start: word(), end: word(), line: word(), column: word() };
  }
  function list<T>(read: () => T) {
    const count = word();
    const values = new Array<T>(count);
    for (let i = 0; i < count; i++) values[i] = read();
    return values;
  }
  function pattern(): GrammarTerminalPattern {
    switch (word()) {
      case 0:
        return { kind: "regex", pattern: text(), span: span() };
      case 1:
        return { kind: "literal", value: text(), span: span() };
      default:
        throw Error("Invalid grammar pattern.");
    }
  }
  function operator(): GrammarExpressionOperator {
    const kind = (["infix", "prefix", "postfix"] as const)[word()];
    if (!kind) throw Error("Invalid grammar operator.");
    const precedence = word(), token = pattern(), assoc = word();
    if (assoc === 0) return { kind, precedence, token, span: span() };
    const associativity = (["left", "right", "none"] as const)[assoc - 1];
    if (!associativity) throw Error("Invalid operator associativity.");
    return { kind, precedence, token, associativity, span: span() };
  }
  function expression(): GrammarExpression {
    switch (word()) {
      case 0:
        return {
          kind: "field",
          name: text(),
          expression: expression(),
          span: span(),
        };
      case 1:
        return { kind: "ref", name: text(), span: span() };
      case 2:
        return { kind: "literal", value: text(), span: span() };
      case 3:
        return { kind: "sequence", items: list(expression), span: span() };
      case 4:
        return { kind: "choice", options: list(expression), span: span() };
      case 5:
        return { kind: "optional", expression: expression(), span: span() };
      case 6:
        return { kind: "repeat", expression: expression(), span: span() };
      case 7:
        return { kind: "repeat1", expression: expression(), span: span() };
      case 8:
        return {
          kind: "separated",
          item: expression(),
          separator: expression(),
          span: span(),
        };
      case 9:
        return {
          kind: "constructor",
          expression: expression(),
          name: text(),
          arguments: list(text),
          span: span(),
        };
      case 10:
        return {
          kind: "expressionIsland",
          atom: expression(),
          operators: list(operator),
          span: span(),
        };
      default:
        throw Error("Invalid grammar expression.");
    }
  }
  function transition(): GrammarModeTransition {
    switch (word()) {
      case 0:
        return { kind: "push", mode: text(), span: span() };
      case 1:
        return { kind: "mode", mode: text(), span: span() };
      case 2:
        return { kind: "pop", span: span() };
      default:
        throw Error("Invalid mode transition.");
    }
  }
  function token(tag: number, inheritedMode?: string): GrammarTokenDeclaration {
    const kind = (["token", "skip", "contextual"] as const)[tag];
    if (!kind) throw Error("Invalid token declaration.");
    const fields: Omit<GrammarTokenDeclaration, "span"> = {
      kind,
      name: text(),
      pattern: pattern(),
    };
    const flags = word();
    if (flags & 1) fields.priority = word();
    if (flags & 2) fields.channel = text();
    if (flags & 4) fields.mode = text();
    else if (inheritedMode !== undefined) fields.mode = inheritedMode;
    if (flags & 8) fields.transition = transition();
    return { ...fields, span: span() };
  }
  function declaration(): GrammarDeclaration {
    const tag = word();
    switch (tag) {
      case 0:
      case 1:
      case 2:
        return token(tag);
      case 3: {
        const name = text();
        return {
          kind: "mode",
          name,
          declarations: list(() => token(word(), name)),
          span: span(),
        };
      }
      case 4:
        return {
          kind: "layout",
          name: text(),
          expression: expression(),
          span: span(),
        };
      case 5:
        return { kind: "export", name: text(), span: span() };
      case 6:
        return { kind: "import", source: text(), span: span() };
      case 7:
        return { kind: "module", name: text(), span: span() };
      case 8:
        return {
          kind: "extend",
          target: text(),
          expression: expression(),
          span: span(),
        };
      case 9:
        return {
          kind: "rule",
          name: text(),
          annotations: list(() => ({
            kind: "sync" as const,
            expression: expression(),
            span: span(),
          })),
          expression: expression(),
          span: span(),
        };
      default:
        throw Error("Invalid grammar declaration.");
    }
  }
  let grammar;
  if (word()) {
    let name;
    if (word()) name = text();
    const declarations = list(declaration);
    if (name === undefined) grammar = { declarations, span: span() };
    else grammar = { name, declarations, span: span() };
  }
  const diagnostics = list(() => ({
    code: text(),
    severity: "error" as const,
    message: text(),
    span: span(),
  }));
  if (index !== view.byteLength || start !== pool.length) {
    throw Error("Invalid grammar result length.");
  }
  if (!grammar) return { diagnostics };
  return { grammar, diagnostics };
}
