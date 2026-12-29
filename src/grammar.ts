import type { GrammarParseResult } from "./ast.ts";
import { grammarParserWasmBytes } from "./grammar_parser_wasm_bytes.ts";

interface GrammarParserExports {
  readonly memory: WebAssembly.Memory;
  readonly grammar_parser_alloc: (len: number) => number;
  readonly grammar_parser_dealloc: (ptr: number, len: number) => void;
  readonly grammar_parser_parse: (ptr: number, len: number) => bigint;
  readonly grammar_parser_free_result: (ptr: number, len: number) => void;
}

let parserExports: GrammarParserExports | undefined;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function parseGrammarSource(source: string): GrammarParseResult {
  const parser = grammarParser();
  const sourceBytes = encoder.encode(source);
  const sourcePtr = parser.grammar_parser_alloc(sourceBytes.length) >>> 0;
  try {
    new Uint8Array(
      parser.memory.buffer,
      sourcePtr,
      sourceBytes.length,
    ).set(sourceBytes);
    const packed = parser.grammar_parser_parse(sourcePtr, sourceBytes.length);
    const resultPtr = Number(packed >> 32n) >>> 0;
    const resultLen = Number(packed & 0xffff_ffffn);
    try {
      const resultBytes = new Uint8Array(
        parser.memory.buffer,
        resultPtr,
        resultLen,
      );
      const result = JSON.parse(
        decoder.decode(resultBytes),
      ) as GrammarParseResult;
      if (result.diagnostics.length > 0) {
        const lines = source.split(/\r\n?|\n/);
        for (const diagnostic of result.diagnostics) {
          if (diagnostic.span && diagnostic.sourceLine === undefined) {
            diagnostic.sourceLine = lines[diagnostic.span.line - 1];
          }
        }
      }
      return result;
    } finally {
      parser.grammar_parser_free_result(resultPtr, resultLen);
    }
  } finally {
    parser.grammar_parser_dealloc(sourcePtr, sourceBytes.length);
  }
}

function grammarParser(): GrammarParserExports {
  if (parserExports !== undefined) {
    return parserExports;
  }
  const module = new WebAssembly.Module(grammarParserWasmBytes());
  const instance = new WebAssembly.Instance(module, {});
  parserExports = instance.exports as unknown as GrammarParserExports;
  return parserExports;
}
