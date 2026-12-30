# Wasm Target

Wasm is Baba's default target. It emits a generic core Wasm module, an external
grammar plan and a TypeScript adapter.

Default output:

```text
queries/
  generated-highlights.scm
  generated-rainbows.scm
wasm/
  abi.json
  manifest.json
  mod.ts
  parser.plan
  parser.wasm
  syntax.ts
```

Only non-empty query fragments are emitted. Grammars with metadata-driven
locals, folds, tags, textobjects, or injections also get corresponding
`queries/generated-*.scm` files. These files restore the editor-highlighting
contract. `grammar.js` is emitted separately when the `tree-sitter` target is
selected.

`parser.wasm` contains the generic DFA lexer, strict island analyzer, and
compact cursor-tape materializer. The engine is authored in Rust, built ahead of
time for `wasm32-unknown-unknown`, and embedded in the Baba package; grammar
generation does not invoke Cargo or require Rust on the user's machine.
`parser.plan` contains generated DFA data, contextual trailing-guard DFAs and
excluded-word tables, exact strict-island transition/field tables when
configured, and runtime metadata version 6 in the version 2 compact container.
Regenerate the output when upgrading the shared loader. `mod.ts` wraps
`@mewhhaha/baba/runtime/generated-wasm`. The generated `syntax.ts` defines the
token and cursor types.

The Rust grammar frontend lives under `src/compiler/grammar_rs` and is embedded
as `src/grammar_parser_wasm_bytes.ts`. It is checked with
`deno task check:grammar-rs`; grammar generation uses the embedded bytes and
does not invoke Cargo.

## Generation

```sh
baba grammar.baba --metadata baba.json --out generated
```

Use the [Quick Start](../README.md#quick-start) grammar and strict metadata for
the example below. Pass the generated plan with either the Wasm bytes or a
compiled `WebAssembly.Module`.

```ts
import { createParser } from "./generated/wasm/mod.ts";

const bytes = await Deno.readFile("generated/wasm/parser.wasm");
const plan = await Deno.readFile("generated/wasm/parser.plan");
const parser = createParser({ bytes, plan });
const source = "let answer = 42;";
const result = parser.parse(source);
const firstToken = parser.lex(source).tokenTape.token(0);
parser.dispose();
```

## API

Generated `mod.ts` exports:

- `createParser(options)`
- `createParserAsync(options)`
- parser-plan identity constants
- runtime identity constants
- Wasm ABI constants

The parser instance returned by `createParser({ bytes, plan })` or
`createParser({ module, plan })` exposes:

- `parse(source, options?)`: cursor-first parse. A successful result contains
  `cursor`, not a materialized object tree. `syntax.ts` exports `RootCursor` and
  rule-specific cursor interfaces with typed field accessors for downstream
  TypeScript consumers.
- `lex(source, options?)`: lazy token tape result. Use `tokenTape.token(index)`
  for indexed access to token records.
- `parseRecords(source, records, options?)`: parse a matching lexer's raw
  `lex_all` output. Pass an `Int32Array` of four-word records (spec, start, end,
  accepting state) covering the source including trivia. Omit EOF. The adapter
  checks record structure and spans without lexing the text again.
- `validate(source, options?)`: strict island validation with structured
  diagnostics and lazy lexing.
- `createDocument(source, { goal, ...options })`: mutable incremental document
  for a fixed `"lex"`, `"validate"`, or `"parse"` goal. `applyEdits` accepts
  sorted, non-overlapping UTF-16 ranges and returns exact lexer/parser work
  counters. Results retain immutable source snapshots, so tokens and cursors
  returned for an older version remain valid after later edits. Call
  `document.dispose()` when closing a document.
- `reset()` and `dispose()`.

Pass source text as a JavaScript string. If supplied, `preserveTrivia` must be a
boolean. Invalid argument types throw before the operation runs.

Synchronous creation requires `plan` and exactly one of `bytes` or `module`.
Asynchronous creation requires exactly one of `bytes`, `module`, or `url`, and
exactly one of `plan` or `planUrl`.

`parse`, `parseRecords`, `validate` and parse/validate documents require
`gpuFrontend` metadata with `throughput: "strict"`. The Wasm core stores one
root field, an empty-input flag and a single region automaton. The root must
accept exactly zero or more regions or one or more regions. Keep its field
binding consistent across occurrences. Both `module = items:item* ;` and
`module = items:item+ ;` work. A required prefix or trailer, a minimum of two
items, or different bindings for the first and later items produce
`WASM_ISLAND_ROOT_SHAPE`.

Every region alternative must consume its declared terminator exactly once as
the last token. The engine starts a new region at each terminator. An optional,
early or missing terminator produces `WASM_ISLAND_BOUNDARY_MISMATCH`. Regions
must use only terminal transitions, start at dense state zero and have at most
seven states.

Without a strict profile the generated bundle supports lexing. Calling its
parser operations raises an unsupported-plan error.

## ABI Descriptor

`wasm/abi.json` records:

- ABI version
- parser-plan identity
- runtime implementation identity
- source encoding and span unit
- memory layout constants
- exported Wasm function names
- external plan path and storage layout
- token, island-result, and compact cursor-tape record layouts
- parser diagnostic code schemas

Non-JavaScript hosts should use `abi.json`, `parser.wasm`, and `parser.plan`
rather than depending on the TypeScript adapter internals.

## Lifecycle

Each parser instance owns its `WebAssembly.Instance`, loaded plan, memory, and
disposed state. Use `dispose()` when the parser is no longer needed. Use
separate parser instances for concurrent or isolated work.
