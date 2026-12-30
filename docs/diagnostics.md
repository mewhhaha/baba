# Diagnostics

Status: current diagnostic contract.

Baba reports expected user failures as structured diagnostics. Public consumers
should inspect diagnostic `code`, span fields, and typed payloads rather than
matching English message text.

## Compiler Diagnostics

Compiler diagnostics cover grammar parsing, metadata validation, target support,
planning limits, output packaging, and generated-size checks. Target-neutral
planning diagnostics use portable codes. Target-specific packaging diagnostics
remain owned by their target.

Common compiler codes include `GRAMMAR_PARSE_ERROR`,
`PORTABLE_REGEX_NESTING_LIMIT`, `WASM_LEXER_TOKEN_OVERLAP`,
`WASM_LEXER_STATE_LIMIT`, `WASM_REGEX_OVERLAP_WORK_LIMIT`,
`TREE_SITTER_UNSUPPORTED_CONTEXTUAL_GUARD` and `WASM_GENERATED_BYTE_LIMIT`.

Use `--diagnostic-format json` for one JSON array on stderr when diagnostics are
present. The CLI exits with status 1 on errors, including `CLI_BAD_ARGS`,
`CLI_READ_ERROR`, `CLI_WRITE_ERROR` and `OUTPUT_REFUSED`. File lists and
`--explain-targets` reports go to stdout. The latter reports each target
independently, including unsupported ones.

The compiler reports the first 1,024 grammar syntax errors. If there are more,
`GRAMMAR_DIAGNOSTIC_LIMIT_REACHED` marks the first omitted error. Source line
excerpts share a budget of 65,536 UTF-16 code units per grammar. Use `span` to
locate errors when `sourceLine` is absent.

`TREE_SITTER_INVALID_NAME` and `TREE_SITTER_INVALID_SCANNER_NAME` require a C
identifier for `--name`. `TREE_SITTER_RESERVED_SYMBOL` reports a declaration
that would overwrite the generated `source_file` root. An alias using the
reserved name produces `METADATA_ALIAS_CONFLICT`.

`TREE_SITTER_EMPTY_ONLY_ROOT` means the root can derive only empty text. Include
a consuming alternative or select another root. Optional and repeated rules that
can also consume input remain valid.

`NULLABLE_RECURSIVE_CYCLE` warns when a cycle can repeat without consuming
input. Required delimiters around a recursive reference break that cycle.

### Recovering an interrupted build

Baba replaces files individually and updates `.baba-manifest.json` last. Deploy
only after generation succeeds. On `OUTPUT_BUSY`, wait for the other writer to
finish. If an interrupted run left an empty `.baba-lock` directory, remove it
only after confirming that no writer is active. Inspect any leftover
`.baba-*.tmp` files separately.

Retry with the same Baba version and inputs. A tracked file can match the last
manifest or the exact bytes being generated. Removal still requires the recorded
hash. Files absent from the manifest stay protected, even if identical. On
`OUTPUT_REFUSED`, preserve local edits and regenerate into an empty directory.

## Runtime Diagnostics

Generated Wasm parsers report lexical errors, unexpected tokens, trailing input,
trace exhaustion, unresolved parser branching, oversized inputs, and internal
invariant failures through structured parse diagnostics. `parse()` and
`validate()` return those diagnostics without constructing object trees.
Source-only generated parsers do not expose `PARSE_INVALID_TOKEN_STREAM` or
`PARSER_BRANCH_LIMIT`.

`PARSER_INPUT_TOO_LARGE` reports a source whose runtime buffers cannot fit in
the WebAssembly address space. Its message names the requested byte count, the
address-space limit, and the source size, and it recommends splitting the input.
The action-only `validate()` path does not allocate an action trace. The
diagnostic is returned, never thrown, by `parse()`, `validate()` and `lex()`; on
`lex()` it arrives in `diagnostics` alongside `LEX_UNEXPECTED_CHARACTER` and the
returned tape holds only the synthetic end-of-file token. See `docs/limits.md`
for the ceiling itself.

Generated `syntax.ts` includes the public diagnostic types for TypeScript
consumers. `wasm/abi.json` records the numeric runtime diagnostic schemas for
low-level hosts that call `parser.wasm` directly.

## Messages

Diagnostic messages are for humans. Tests and downstream tooling should assert
stable diagnostic codes and payloads. Message wording may improve without a
compatibility break when the code and payload semantics stay the same.

## Parity Failures

Repository parity tests include reproducible mismatch diagnostics: fixture name,
source path, operation, first differing normalized JSON path, actual and
expected values, options, and a command that reproduces the case.
