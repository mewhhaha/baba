# Runtime Maintenance

Keep runtime changes in the layer that owns the behavior:

- shared runtime algorithms: `src/runtime` and `src/targets/runtime`;
- Wasm parser-plan format and validation: `src/runtime/wasm_plan.ts` and
  `src/targets/runtime/parser_plan_contract.ts`;
- reference grammar/parser lowering: `src/compiler/runtime_plan` and
  `src/targets/runtime/portable_plan.ts`;
- Rust grammar frontend work: `src/compiler/grammar_rs`;
- generated Wasm adapters, strict island execution, compact cursor tapes, and
  core ABI: `src/targets/wasm`, `src/targets/runtime/wasm_core_runtime.ts`, and
  the Rust engine under `src/targets/runtime/wasm_engine_rs`;
- strict island plan validation in `src/runtime/island_plan.ts`;
- the private SIMD benchmark in `src/runtime/island_parser.ts` and
  `src/targets/runtime/island_parser_rs`;
- generated Wasm TypeScript loader API: `src/runtime/generated_wasm.ts`;
- compiler-stage benchmarks: `scripts/compiler_bench.ts`;
- size and cold-start benchmarks: `scripts/runtime_bench.ts`;
- package and generated-output budgets: `size-budgets.json` and
  `scripts/size_report.ts`;
- compiler performance fixtures: `fixtures/perf`;
- strict island runtime fixtures: `fixtures/perf/wasm`.

Do not add parser-driver logic to generated files.

After changing the Rust engine, run `deno task build:wasm-engine` to refresh the
embedded `parser.wasm` bytes. Run `deno task build:wasm-engine:check` in CI or
before publishing to verify the embedded bytes still match the Rust source.

After changing a production source listed in
`scripts/build_runtime_identity.ts`, format the sources and run
`deno task build:runtime-identity`, then `deno task bootstrap`. Commit the
updated identity with the source change. `bootstrap:check` checks for drift
without rewriting the identity. Regenerate downstream parsers together with the
loader because the loader requires an exact match.

The isolated SIMD benchmark has its own embedded module. Run
`deno task build:island-parser` and `deno task build:island-parser:check` after
changing it. It stays outside the package and production identity.

After changing the Rust grammar frontend, run `deno task check:grammar-rs` and
`deno task build:grammar-parser` to refresh the embedded parser bytes. Run
`deno task build:grammar-parser:check` before publishing.

The private grammar parser has a separate lifetime from generated parsers. Each
call to `grammar_parser_alloc` resets its Wasm arena. The synchronous
`grammar_parser_parse` returns the pointer and byte length of a little-endian
word array. Its first two words locate a UTF-8 pool. The remaining records
describe the grammar in preorder, then diagnostics. String ends and source spans
count UTF-16 code units. The reader copies all results into JS before the next
allocation. Keep the module import-free and update the writer in
`src/compiler/grammar_rs/src/lib.rs` and the reader in `src/grammar.ts`
together.
