import type { AnalyzedGrammar } from "../ir.ts";
import {
  collectRuleFieldSchemas,
  type RuleFieldSchema,
} from "../../targets/runtime/field_schema.ts";
import { generatedSourceBanner } from "../../targets/runtime/provenance.ts";

export interface SyntaxPlanIdentity {
  readonly version: number;
  readonly semantics: string;
}

const SYNTAX_SPAN_AND_DIAGNOSTIC_TYPES = [
  "",
  "export interface Span {",
  "  start: number;",
  "  end: number;",
  "}",
  "",
  "export interface Position {",
  "  line: number;",
  "  column: number;",
  "}",
  "",
  "export interface SourceMap {",
  "  readonly source: string;",
  "  positionAt(offset: number): Position;",
  "}",
  "",
  "export function createSourceMap(source: string): SourceMap {",
  "  let lineStarts: readonly number[] | null = null;",
  "  const starts = (): readonly number[] => {",
  "    if (lineStarts) return lineStarts;",
  "    const values = [0];",
  "    for (let index = 0; index < source.length; index++) {",
  "      const code = source.charCodeAt(index);",
  "      if (code === 13) {",
  "        if (source.charCodeAt(index + 1) === 10) index++;",
  "        values.push(index + 1);",
  "      } else if (code === 10) {",
  "        values.push(index + 1);",
  "      }",
  "    }",
  "    lineStarts = values;",
  "    return values;",
  "  };",
  "  return {",
  "    source,",
  "    positionAt(offset: number): Position {",
  "      const clamped = Math.min(Math.max(0, offset), source.length);",
  "      const values = starts();",
  "      let low = 0;",
  "      let high = values.length - 1;",
  "      while (low <= high) {",
  "        const mid = Math.floor((low + high) / 2);",
  "        if (values[mid] <= clamped) low = mid + 1;",
  "        else high = mid - 1;",
  "      }",
  "      const lineIndex = Math.max(0, low - 1);",
  "      return {",
  "        line: lineIndex + 1,",
  "        column: clamped - values[lineIndex] + 1,",
  "      };",
  "    },",
  "  };",
  "}",
  "",
  "export function positionAt(source: string, offset: number): Position {",
  "  return createSourceMap(source).positionAt(offset);",
  "}",
  "",
  "export interface LexDiagnostic {",
  "  code:",
  '    | "LEX_UNEXPECTED_CHARACTER"',
  '    | "PARSER_INPUT_TOO_LARGE";',
  "  message: string;",
  "  span: Span;",
  "}",
  "",
  "export interface ParseDiagnostic {",
  "  code:",
  '    | "PARSE_LEXICAL_ERROR"',
  '    | "PARSE_UNEXPECTED_TOKEN"',
  '    | "PARSE_TRAILING_INPUT"',
  '    | "PARSER_TRACE_LIMIT"',
  '    | "PARSER_AMBIGUOUS_PARSE"',
  '    | "PARSER_INTERNAL_ERROR"',
  '    | "PARSER_INPUT_TOO_LARGE";',
  "  message: string;",
  "  span: Span;",
  "  runtimeCode: number;",
  "  runtimeDetail: number;",
  '  runtimeDetailKind: "none" | "parser-state";',
  "  runtimeDetailKindId: number;",
  "  expected?: readonly string[];",
  "  found?: string;",
  "}",
  "",
].join("\n");

const SYNTAX_TOKEN_TYPES_MIDDLE = [
  "",
  "export type NamedTokenKind = MainTokenKind | TriviaTokenKind;",
  "",
  "export type AnyMainTokenKind = MainTokenKind extends never",
  "  ? string",
  "  : MainTokenKind;",
  "",
  "export type AnyTriviaTokenKind = TriviaTokenKind extends never",
  "  ? string",
  "  : TriviaTokenKind;",
  "",
  "export type AnyNamedTokenKind = NamedTokenKind extends never",
  "  ? string",
  "  : NamedTokenKind;",
  "",
].join("\n");

const SYNTAX_TOKEN_INTERFACES = [
  "",
  "export type AnyLiteralKind = LiteralKind extends never",
  "  ? string",
  "  : LiteralKind;",
  "",
  "export interface MainNamedToken<K extends string = AnyMainTokenKind> {",
  '  type: "named";',
  "  kind: K;",
  "  text: string;",
  "  span: Span;",
  '  channel: "main";',
  "}",
  "",
  "export interface TriviaToken<K extends string = AnyTriviaTokenKind> {",
  '  type: "named";',
  "  kind: K;",
  "  text: string;",
  "  span: Span;",
  '  channel: "trivia";',
  "}",
  "",
  "export type NamedToken<K extends NamedTokenKind = NamedTokenKind> =",
  "  K extends MainTokenKind",
  "    ? MainNamedToken<K>",
  "    : K extends TriviaTokenKind",
  "    ? TriviaToken<K>",
  "    : never;",
  "",
  "export interface LiteralToken<L extends string = AnyLiteralKind> {",
  '  type: "literal";',
  "  literal: L;",
  "  text: L;",
  "  span: Span;",
  '  channel: "main";',
  "}",
  "",
  "export interface ErrorToken {",
  '  type: "error";',
  "  text: string;",
  "  span: Span;",
  '  channel: "error";',
  "}",
  "",
  "export interface EofToken {",
  '  type: "eof";',
  '  text: "";',
  "  span: Span;",
  '  channel: "main";',
  "}",
  "",
  "export type Token =",
  "  | MainNamedToken",
  "  | TriviaToken",
  "  | LiteralToken",
  "  | ErrorToken",
  "  | EofToken;",
  "",
].join("\n");

const SYNTAX_CURSOR_BASE_TYPES = [
  "export interface TokenCursor<",
  '  TokenType extends "named" | "literal" = "named" | "literal",',
  "  K extends string = AnyMainTokenKind | AnyLiteralKind,",
  "> {",
  '  readonly type: "token";',
  "  readonly tokenType: TokenType;",
  "  readonly kind: K;",
  "  readonly text: string;",
  "  readonly span: Span;",
  "  readonly tokenIndex: number;",
  "}",
  "",
  "export type CursorFieldValue =",
  "  | SyntaxCursor",
  "  | readonly CursorFieldValue[]",
  "  | null;",
  "",
  "export type SyntaxCursor = AnyRuleCursor | TokenCursor;",
  "",
  "export interface RuleCursorBase<N extends RuleName = RuleName> {",
  '  readonly type: "rule";',
  "  readonly name: N;",
  "  readonly span: Span;",
  "  readonly tokenRange: { start: number; end: number };",
  "  readonly childCount: number;",
  "  child(index: number): SyntaxCursor | undefined;",
  "  children(): readonly SyntaxCursor[];",
  "  field(name: string): CursorFieldValue | undefined;",
  "  fieldArray(name: string): readonly CursorFieldValue[];",
  "}",
  "",
].join("\n");

export function emitSyntax(
  analyzed: AnalyzedGrammar,
  planIdentity?: SyntaxPlanIdentity,
  precomputedFieldSchemas?: readonly RuleFieldSchema[],
): string {
  const mainTokens: string[] = [];
  const triviaTokens: string[] = [];
  for (const token of analyzed.tokens) {
    if (token.kind === "skip") {
      triviaTokens.push(token.name);
    } else if (analyzed.reachableTokens.has(token.id)) {
      mainTokens.push(token.name);
    }
  }
  const literalKinds: string[] = [];
  for (const literal of analyzed.literals) {
    if (analyzed.reachableLiterals.has(literal.id)) {
      literalKinds.push(literal.value);
    }
  }
  let fieldSchemas = precomputedFieldSchemas;
  if (fieldSchemas === undefined) {
    fieldSchemas = collectRuleFieldSchemas(analyzed);
  }
  const rootSchema = fieldSchemas.find((schema) =>
    schema.ruleId === analyzed.rootRule
  );
  if (rootSchema === undefined) {
    throw new Error(
      `Could not find a generated field schema for root rule ${analyzed.rootRule}.`,
    );
  }
  const cursorTypeByNodeType = new Map<string, string>();
  const usedCursorTypes = new Set([
    "SyntaxCursor",
    "TokenCursor",
    "RuleCursor",
    "RootCursor",
    "AnyRuleCursor",
  ]);
  for (const { nodeType } of fieldSchemas) {
    const base = `${nodeType.replace(/Node$/, "")}Cursor`;
    let name = base;
    for (let suffix = 2; usedCursorTypes.has(name); suffix++) {
      name = `${base}${suffix}`;
    }
    usedCursorTypes.add(name);
    cursorTypeByNodeType.set(nodeType, name);
  }
  const rootCursorType = cursorTypeForNodeType(
    cursorTypeByNodeType,
    rootSchema.nodeType,
  );

  const lines: string[] = [
    generatedSourceBanner({
      parserPlanVersion: planIdentity?.version,
      parserPlanSemantics: planIdentity?.semantics,
    }),
    SYNTAX_SPAN_AND_DIAGNOSTIC_TYPES,
    "export type MainTokenKind =",
    ...unionLines(mainTokens),
    "",
    "export type TriviaTokenKind =",
    ...unionLines(triviaTokens),
    SYNTAX_TOKEN_TYPES_MIDDLE,
    "export type LiteralKind =",
    ...unionLines(literalKinds),
    SYNTAX_TOKEN_INTERFACES,
    "export type RuleName =",
    ...unionLines(fieldSchemas.map((schema) => schema.ruleName)),
    "",
    SYNTAX_CURSOR_BASE_TYPES,
  ];

  for (const schema of fieldSchemas) {
    const cursorType = cursorTypeForNodeType(
      cursorTypeByNodeType,
      schema.nodeType,
    );
    lines.push(
      `export interface ${cursorType} extends RuleCursorBase<${
        JSON.stringify(schema.ruleName)
      }> {`,
    );
    const arrays: string[] = [];
    for (const field of schema.fields) {
      const type = cursorFieldType(field.type, cursorTypeByNodeType);
      const signature = `(name: ${JSON.stringify(field.name)}): ${type};`;
      lines.push(`  field${signature}`);
      if (field.array) {
        arrays.push(`  fieldArray${signature}`);
      }
    }
    if (schema.fields.length > 0) {
      lines.push(
        "  field(name: string): CursorFieldValue | undefined;",
        ...arrays,
        "  fieldArray(name: string): readonly CursorFieldValue[];",
      );
    }
    lines.push("}", "");
  }

  lines.push(
    "export type AnyRuleCursor =",
    ...unionLines([...cursorTypeByNodeType.values()], false),
    "",
    "export type RuleCursor<N extends RuleName = RuleName> = Extract<",
    "  AnyRuleCursor,",
    "  { readonly name: N }",
    ">;",
    "",
    `export type RootCursor = ${rootCursorType};`,
    "",
    "export interface LexOptions {",
    "  preserveTrivia?: boolean;",
    "}",
    "",
    "export interface TokenTape {",
    "  readonly length: number;",
    "  token(index: number): Token | undefined;",
    "}",
    "",
    "export interface LexTapeResult {",
    "  source: string;",
    "  tokenTape: TokenTape;",
    "  diagnostics: readonly LexDiagnostic[];",
    "}",
    "",
    "export interface ParseOptions {",
    "  preserveTrivia?: boolean;",
    "  maxParserActions?: number;",
    "}",
    "",
    "export type CursorParseResult<Root extends RuleCursor = RootCursor> =",
    "  | {",
    "    ok: true;",
    "    cursor: Root;",
    "    source: string;",
    "    diagnostics: readonly [];",
    "  }",
    "  | {",
    "    ok: false;",
    "    cursor: null;",
    "    source: string;",
    "    diagnostics: readonly ParseDiagnostic[];",
    "  };",
    "",
    "export type ValidateParseResult =",
    "  | {",
    "    ok: true;",
    "    source: string;",
    "    diagnostics: readonly [];",
    "  }",
    "  | {",
    "    ok: false;",
    "    source: string;",
    "    diagnostics: readonly ParseDiagnostic[];",
    "  };",
    "",
  );

  return `${lines.join("\n")}\n`;
}

function unionLines(values: readonly string[], quoteValues = true): string[] {
  if (values.length === 0) return ["  never;"];
  return values.map((value, index) => {
    if (quoteValues) value = JSON.stringify(value);
    if (index === values.length - 1) return `  | ${value};`;
    return `  | ${value}`;
  });
}

function cursorTypeForNodeType(
  cursorTypeByNodeType: ReadonlyMap<string, string>,
  nodeType: string,
): string {
  const cursorType = cursorTypeByNodeType.get(nodeType);
  if (cursorType === undefined) {
    throw new Error(`Could not find cursor type for node type ${nodeType}.`);
  }
  return cursorType;
}

function cursorFieldType(
  type: string,
  cursorTypeByNodeType: ReadonlyMap<string, string>,
): string {
  // Match each token's entire JSON string so a quoted node name stays data.
  return type.replace(
    /\b(Named|Literal)Token<("(?:[^"\\]|\\.)*")>|\b\w+Node\d*\b/g,
    (reference, kind, value) => {
      if (kind !== undefined) {
        return `TokenCursor<"${kind.toLowerCase()}", ${value}>`;
      }
      return cursorTypeForNodeType(cursorTypeByNodeType, reference);
    },
  );
}
