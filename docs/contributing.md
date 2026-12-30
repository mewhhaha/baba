# Contributing

## Prerequisites

CI uses Deno 2.9.4. The full test suite also needs Node.js, a C compiler and the
Tree-sitter CLI on `PATH`. Install the version used by CI with
`npm install --global tree-sitter-cli@0.25.8`. Install `wasm-tools` and
`wasmtime` to run the independent Wasm checks. The suite skips those two checks
when their tools are missing.

## Local Checks

Before sending changes, run the focused check for the area you changed and then
the repository gates that fit the risk:

```sh
deno fmt --check
deno lint
deno task check
deno task test
deno task bootstrap:check
deno task size:check
deno task publish:dry-run
```

Runtime changes should also run the named release gates:

```sh
deno task test:fuzz
```

## Generated Output

Generated example outputs are ignored local artifacts and are not published. Use
`deno task bootstrap` to regenerate them through Baba's manifest-aware output
path and `deno task bootstrap:check` to validate regenerated manifests and
generated entrypoints.

Do not edit generated files by hand unless a test is intentionally exercising
ownership protection.

## Design Boundaries

Keep target-specific code out of generic compiler analysis. Expected user
failures should be diagnostics, not generic thrown errors. Public compatibility
is documented through generated APIs, parser-plan versions, metadata versions,
diagnostic codes, and the Wasm ABI.

## Documentation

When changing a compatibility surface, update the relevant document in `docs/`
and add or adjust a regression test that keeps the contract discoverable.
