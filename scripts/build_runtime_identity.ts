import { RUNTIME_IMPLEMENTATION_METADATA } from "../src/targets/runtime/implementation.ts";

// The source order and roles are part of the production runtime identity.
// Keep reference tools and benchmark-only Wasm binaries out of this list.
export const RUNTIME_SOURCES = {
  "src/runtime/compact_plan_binary.ts": "compact-runtime-metadata-codec",
  "src/targets/runtime/parser_plan_contract.ts": "parser-plan-contract",
  "src/runtime/wasm_plan.ts": "combined-wasm-parser-plan-format",
  "src/runtime/generated_wasm.ts": "generated-wasm-parser-loader",
  "src/graph.ts": "island-component-traversal",
  "src/runtime/island_plan.ts": "island-parser-loader",
  "src/runtime/webgpu/frontend_plan.ts": "island-frontend-plan-decoder",
  "src/runtime/webgpu/frontend_contract.ts": "island-frontend-shared-contract",
  "src/targets/runtime/diagnostic_codes.ts": "parser-diagnostic-codes",
  "src/targets/runtime/wasm_abi.ts": "wasm-abi-constants",
  "src/targets/runtime/lexer_plan.ts": "lexer-plan-and-guard-tables",
  "src/targets/runtime/wasm_core_runtime.ts": "wasm-core-runtime",
  "scripts/build_wasm_engine.ts": "wasm-core-runtime-build-script",
  "src/targets/runtime/wasm_engine_rs/Cargo.toml":
    "wasm-core-runtime-rust-manifest",
  "src/targets/runtime/wasm_engine_rs/Cargo.lock":
    "wasm-core-runtime-rust-lockfile",
  "src/targets/runtime/wasm_engine_rs/.cargo/config.toml":
    "wasm-core-runtime-rust-build-config",
  "src/targets/runtime/wasm_engine_rs/src/lib.rs":
    "wasm-core-runtime-rust-source",
  "src/targets/runtime/wasm_core_runtime_bytes.ts":
    "wasm-core-runtime-embedded-bytes",
  "src/targets/runtime/provenance.ts": "generated-source-provenance",
} as const;

function hashSource(source: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(source)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

export async function runtimeIdentity(): Promise<string> {
  const sources = [];
  for (const [path, role] of Object.entries(RUNTIME_SOURCES)) {
    const hash = hashSource(await Deno.readTextFile(path));
    sources.push({ path, role, hash });
  }
  const { format, version, semantics } = RUNTIME_IMPLEMENTATION_METADATA;
  return hashSource(JSON.stringify({ format, version, semantics, sources }));
}

if (import.meta.main) {
  const path = "src/targets/runtime/implementation.ts";
  const hash = await runtimeIdentity();
  const previous = RUNTIME_IMPLEMENTATION_METADATA.hash;
  if (hash !== previous) {
    const source = await Deno.readTextFile(path);
    if (!source.includes(previous)) {
      throw new Error(`Missing runtime identity in ${path}.`);
    }
    await Deno.writeTextFile(path, source.replace(previous, hash));
  }
  console.log(`Runtime implementation ${hash}`);
}
