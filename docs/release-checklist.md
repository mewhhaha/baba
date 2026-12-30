# Release Checklist

Install the [test prerequisites](contributing.md#prerequisites), including both
Wasm tools. The repository pins Rust 1.94.0 and the `wasm32-unknown-unknown`
target. Add `rustfmt` and `clippy` with `rustup component add rustfmt clippy`
from the checkout. For the
[shader check](contributing.md#webgpu-tests-on-linux), install Chromium or pass
`google-chrome` as the task argument.

Run the following checks before publishing. Stop if a command fails.

```sh
tree-sitter --version
wasm-tools --version
wasmtime --version
deno fmt --check
deno lint
for crate in src/compiler/*_rs src/targets/runtime/*_rs; do
  cargo fmt --manifest-path "$crate/Cargo.toml" --check
  cargo clippy --manifest-path "$crate/Cargo.toml" --target wasm32-unknown-unknown --release --locked -- -D warnings
done
deno task check:grammar-rs
deno task build:island-parser:check
deno task build:wasm-engine:check
deno task build:grammar-parser:check
deno task check
deno task check:webgpu-shaders
deno task test
deno task test:fuzz --seed 12345 --max-time-ms 30000 --artifacts tmp/fuzz-artifacts
deno task bootstrap
deno task bootstrap:check
for d in examples/funcfuck examples/gpu-duck; do (cd "$d" && deno task test); done
mkdir -p tmp
deno task bench:compiler --json tmp/compiler-bench.json
deno task bench:runtime --json tmp/runtime-bench.json
deno task size:check
deno task inspect-plan examples/funcfuck/generated/wasm/parser.plan
deno task publish:dry-run
```

Manual review:

- no giant generated runtime directories are checked into examples;
- default generated output writes external `parser.wasm` and `parser.plan` files
  instead of embedding Wasm byte arrays in TypeScript;
- `fixtures/perf/wasm/island-statements` stays within current budgets and
  records target budget deltas;
- runtime parser plans contain no LR state, ACTION, GOTO, production, or reducer
  sections;
- Wasm cold start and small-file parse numbers are present in the benchmark
  report;
- embedded Rust `parser.wasm` bytes match `src/targets/runtime/wasm_engine_rs`;
- the package includes the embedded grammar parser and production engine, and
  excludes the private build manifest and standalone SIMD benchmark;
- README and target docs match the actual generated output shape;
- generated parser APIs in README, docs, and examples mention only the current
  cursor parse, lazy lex tape, validation, incremental document, reset and
  dispose methods;
- docs describe current behavior only and do not include stale migration labels
  or historical design notes.
