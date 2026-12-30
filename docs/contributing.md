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

## WebGPU tests on Linux

Run `deno task check:webgpu-shaders` with Chromium on your path. For Google
Chrome, use `deno task check:webgpu-shaders google-chrome`. This compiles both
shaders in a temporary browser profile using SwiftShader and a loopback server.
It checks WGSL uniformity even on machines where Deno skips GPU tests.

Deno can select a software OpenGL driver such as llvmpipe. Compiling compute
shaders on that driver can take minutes and several gigabytes of memory. To test
Vulkan, inspect the adapter in the same shell first. If your Vulkan driver is
outside the system search path, set `VK_DRIVER_FILES` to its JSON manifest.

```sh
export DENO_WEBGPU_BACKEND=vulkan
deno eval 'console.log((await navigator.gpu?.requestAdapter())?.info)'
deno task test
```

If the probe prints `undefined`, the suite skips adapter-dependent work. An
adapter with `isFallbackAdapter: true` can verify correctness. Use a hardware
adapter for performance measurements.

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
