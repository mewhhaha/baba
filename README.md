# baba

Baba compiles explicit grammar source plus optional metadata into Wasm and
Tree-sitter parser artifacts.

The public flow is intentionally small:

```text
grammar.baba + baba.json -> generated/wasm parser and lexer
                         -> generated/queries editor query fragments
                         -> generated/grammar.js with --target tree-sitter
```

The default target is Wasm. `--target tree-sitter` emits `grammar.js` and
non-empty editor query fragments, while `--target all` emits both targets. The
generated `parser.wasm` is a generic Rust-authored engine embedded in the Baba
package; grammar generation only writes grammar-specific plan/types around that
prebuilt engine.

## Quick Start

Save this grammar as `grammar.baba`.

```baba
grammar Tiny

token IDENT = /[A-Za-z_][A-Za-z0-9_]*/ ;
token INT = /[0-9]+/ ;
skip WS = /[ \t\r\n]+/ ;

module = statement* ;
statement = "let" name:IDENT "=" value:INT ";" ;
```

Save the parser configuration as `baba.json`. This tells Baba that each
statement ends at a semicolon. Without a strict profile the Wasm bundle supports
lexing only.

```json
{
  "gpuFrontend": {
    "version": 3,
    "throughput": "strict",
    "root": "module",
    "islands": [
      { "rule": "module", "boundary": { "kind": "root" } },
      {
        "rule": "statement",
        "boundary": { "kind": "terminated", "terminal": ";" }
      }
    ],
    "semantics": { "rules": {} }
  }
}
```

Add Baba to the project so the generated module can resolve its runtime. Run the
CLI from the same package version.

```sh
deno add jsr:@mewhhaha/baba
deno run --allow-read --allow-write @mewhhaha/baba/cli grammar.baba \
  --metadata baba.json --out generated
```

Baba writes these files for this grammar.

```text
generated/
  queries/
    generated-highlights.scm
  wasm/
    abi.json
    manifest.json
    mod.ts
    parser.plan
    parser.wasm
    syntax.ts
  .baba-manifest.json
```

Query files are emitted only when they have content. Metadata-driven query
blocks such as locals, folds, tags, textobjects, and injections use the same
`queries/generated-*.scm` naming convention.

Save the following as `main.ts` and run `deno run --allow-read main.ts`. It
prints `module` and `let` on separate lines.

```ts
import { createParser } from "./generated/wasm/mod.ts";

const bytes = await Deno.readFile("generated/wasm/parser.wasm");
const plan = await Deno.readFile("generated/wasm/parser.plan");
const parser = createParser({ bytes, plan });

const lexed = parser.lex("let answer = 42;");
const parsed = parser.parse("let answer = 42;");

if (parsed.ok) {
  console.log(parsed.cursor.name);
}

const firstToken = lexed.tokenTape.token(0);
console.log(firstToken?.text);

parser.dispose();
```

## API

```ts
import {
  applyBundle,
  generate,
  parseGrammar,
  parseMetadata,
} from "@mewhhaha/baba";

const grammar = parseGrammar(await Deno.readTextFile("grammar.baba"));
const metadata = parseMetadata(await Deno.readTextFile("baba.json"));
const bundle = generate(grammar, { name: "tiny", metadata });
await applyBundle(bundle, { root: "generated" });
```

`applyBundle()` treats each bundle as the complete output for its directory. It
preserves unchanged files and removes stale generated files after checking
ownership. Use `--target all` for both targets in one directory. Serialize
writes from file watchers and retry `OUTPUT_BUSY` when the other writer
finishes.

`parseGrammar()` returns a grammar document. `compile()` accepts source text or
that parsed document and returns diagnostics instead of throwing.
`validateGrammar()` accepts either input and returns only diagnostics.
`generate()` throws a `BabaError` when diagnostics contain an error.

For a watch process or editor, create one compiler per grammar. Its methods
accept the same inputs as the standalone functions. It retains one
diagnostic-free Wasm lexer plan and reuses it when token definitions, literals,
reachability and planning limits match. When only literals change, it can reuse
small token automata while rebuilding the combined lexer. Each call checks the
current rules and metadata and returns fresh diagnostics and files. Call
`clear()` to release the cache when closing a project.

```ts
import { createCompiler } from "@mewhhaha/baba";

const compiler = createCompiler();
const source = 'token ID = /[a-z]+/ ; main = name:ID ";" ;';
const first = compiler.compile(source);
const renamed = compiler.compile(source.replace("name:", "label:"));
compiler.clear();
```

## Editor Queries

Baba emits Tree-sitter query fragments next to the Wasm parser bundle so editor
integrations can get consistent highlighting and navigation metadata:

```text
queries/
  generated-highlights.scm
  generated-locals.scm
  generated-folds.scm
  generated-indents.scm
  generated-tags.scm
  generated-textobjects.scm
  generated-rainbows.scm
  generated-injections.scm
```

Only non-empty query files are written. The generated paths deliberately use
`generated-*.scm` names so user-owned `queries/*.scm` files can coexist with
Baba output. Select `--target tree-sitter` to emit these files with
`grammar.js`, or `--target all` to emit them with both parser targets.

## Grammar Reference

The full Baba grammar specification is in [`docs/grammar.md`](docs/grammar.md),
which is the canonical source for the language syntax and accepted features. Use
this README for quick examples; use the grammar reference for complete
token/rule grammar rules, precedence, contextual lexing, modes, and
parser-target support constraints.

## Metadata

Metadata is optional for lexing. For Wasm parsing, use a strict island profile
like the one in [Quick Start](#quick-start). See [metadata](docs/metadata.md)
for Tree-sitter shaping and editor queries.

## CLI

Here `baba` stands for `deno run --allow-read --allow-write @mewhhaha/baba/cli`.

```text
baba <grammar.baba> --out generated
baba check <grammar.baba>
baba generate <grammar.baba> --out generated
```

Useful options:

- `--metadata baba.json` reads parser and Tree-sitter metadata.
- `--target wasm|tree-sitter|all` selects generated targets.
- `--root module` selects the root rule.
- `--name tiny` sets the grammar name. Tree-sitter requires a C identifier such
  as `gpu_duck`.
- `--wasm-dir parser` changes the output directory.
- `--preserve-trivia` and `--discard-trivia` control skip token emission.
- `--wasm-stats` emits lexer and island planning statistics.
- `--explain-targets` reports support for Wasm and Tree-sitter.
- `--diagnostic-format json` writes machine-readable diagnostics to stderr.
- [Planning limits](docs/limits.md) bound compiler work and diagnostic output.

## Runtime Shape

Generated `mod.ts` exports:

- `createParser({ bytes, plan } | { module, plan })`
- `createParserAsync()` with exactly one of `bytes`, `module`, or `url`, and
  exactly one of `plan` or `planUrl`
- parser-plan, runtime identity, and Wasm ABI constants

Each `createParser()` call owns its own `WebAssembly.Instance`, memory, parser
state, source buffers, and disposal lifecycle.

`createParser()` requires the plan and exactly one Wasm module source. Parser
plans use runtime metadata version 6 in compact container version 2. When
upgrading Baba, regenerate with the project’s updated CLI and deploy the
complete output with the matching loader. See
[recovery after an interrupted build](docs/diagnostics.md#recovering-an-interrupted-build)
and [breaking changes](CHANGELOG.md).

Parser instances expose a Wasm-first runtime surface:

- `parse(source, options?)` returns a cursor parse result. Cursors expose rule
  and token data through lightweight accessors and avoid materializing an object
  tree. Generated `syntax.ts` includes `RootCursor` plus rule-specific cursor
  interfaces with typed `field("name")` overloads for consumer code.
- `lex(source, options?)` returns a lazy token tape. Use `tokenTape.token(i)`
  for indexed access to token records.
- `validate(source, options?)` runs output-free Rust island validation and
  returns diagnostics without building token objects or an object tree.
- `createDocument(source, { goal })` maintains a lex, validation or parse result
  across UTF-16 edits.

Wasm parsing and validation require `gpuFrontend.throughput: "strict"`. The
[root rule](docs/wasm.md#api) must repeat a single terminal-only region with at
most seven states. Each region must consume its terminator exactly once at the
end. Other plans support lexing only on the generated parser.

## Experimental WebGPU Frontend

For large, repeated inputs, an opt-in version-3 GPU frontend profile can compile
lexing, structural matching, island parsing, and flat IR allocation into one
WebGPU submission and one mapped readback. The public result contains the same
token, node, edge, symbol, type, and diagnostic shapes as the CPU frontend.
Semantic recipe validation still runs on the host after readback.

```ts
import {
  inspectGpuFrontendPlan,
  WebGpuRuntime,
} from "@mewhhaha/baba/runtime/webgpu";

const plan = await Deno.readFile("generated/wasm/parser.plan");
const inspection = inspectGpuFrontendPlan(plan);
if (inspection === null) {
  throw new Error("parser.plan has no version-3 GPU frontend section");
}

const runtime = await WebGpuRuntime.create({
  powerPreference: "high-performance",
});
const frontend = await runtime.compileFrontend(plan);
const source = await Deno.readTextFile("input.txt");
const result = await frontend.ingest(source);
if (!result.ok) {
  throw new Error(
    result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
  );
}

frontend.dispose();
runtime.dispose();
```

When the next consumer is another GPU pass, `ingestResident(source)` submits the
frontend and returns the staged token/node/edge buffer without waiting, mapping
it, or running host semantic recipes. Pass a `Uint16Array` to skip
string-to-unit conversion. Submit downstream work on the same queue before
disposing the resident result; queue ordering makes the frontend output visible
without a CPU fence.

`WebGpuRuntime` owns compiled frontends and disposes any that remain when the
runtime is disposed. Call `frontend.dispose()` earlier to release its reusable
device buffers as soon as a session ends. The runtime rejects software fallback
adapters by default; use `WebGpuRuntime.create({ allowFallbackAdapter: true })`
only for explicit software testing. The GPU frontend requires compiler-proven,
locally locatable islands with deterministic terminal identity and explicit
structural boundaries. Broad inputs containing many small independent root
segments fit the current kernels better than one very long island. Strict
profiles may also set `limits.maxContractionRounds` to trade supported
island-nesting depth for two fewer dispatches per omitted round; parity tests
should cover the deepest input the application permits.

See [`docs/webgpu-frontend.md`](docs/webgpu-frontend.md) for the complete
grammar requirements, current measurements, and comparison with other parallel
parsers. The separate lexer-only API remains available and is documented in
[`docs/webgpu-lexer.md`](docs/webgpu-lexer.md).
