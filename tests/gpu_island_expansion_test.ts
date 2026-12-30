import type { BabaMetadata } from "../src/mod.ts";
import { decodeGpuFrontendPlan } from "../src/runtime/webgpu/mod.ts";
import {
  assert,
  assertEquals,
  compile,
  parseMetadata,
  validateGrammar,
} from "./helpers.ts";

const metadata: BabaMetadata = {
  gpuFrontend: {
    version: 3,
    root: "module",
    islands: [{ rule: "module", boundary: { kind: "root" } }],
    semantics: { rules: {} },
  },
};

Deno.test("islands inline deep aliases and restore sibling fields", () => {
  const rules = ["module = first:r0 second:r0 ;"];
  for (let i = 0; i < 5000; i++) rules.push(`r${i} = r${i + 1} ;`);
  rules.push('r5000 = "x" ;');
  const result = compile(rules.join("\n"), { metadata });
  const file = result.bundle?.files.find((f) => f.path === "wasm/parser.plan");
  assert(file?.encoding === "binary", JSON.stringify(result.diagnostics));
  const { states } = decodeGpuFrontendPlan(file.content).islands[0];
  assertEquals(states.length, 3);
  assertEquals(states[0].transitions[0].emit.field, 0);
  assertEquals(states[1].transitions[0].emit.field, 1);
  assert(states[2].accepting);
});

Deno.test("island expansion counts shared helpers once per inlined occurrence", () => {
  // Ten doublings inline the leaf 1,024 times. One extra helper pushes
  // 99,326 expression visits above the 100,000 limit without a large table.
  const rules = ["module = r0 ;"];
  for (let i = 0; i < 10; i++) rules.push(`r${i} = r${i + 1} r${i + 1} ;`);
  for (let i = 10; i < 103; i++) rules.push(`r${i} = r${i + 1} ;`);
  const prefix = rules.join("\n");
  assert(compile(prefix + ' r103 = "x" ;', { metadata }).bundle);
  const source = prefix + ' r103 = r104 ; r104 = "x" ;';
  const larger = parseMetadata(JSON.stringify({
    version: 2,
    gpuFrontend: {
      ...metadata.gpuFrontend,
      limits: { maxIslandExpressions: 100_350 },
    },
  }));
  assert(compile(source, { metadata: larger }).bundle);
  const diagnostics = compile(source, { metadata }).diagnostics;
  assertEquals(diagnostics.length, 1);
  assertEquals(diagnostics[0].code, "GPU_FRONTEND_ISLAND_EXPANSION_LIMIT");
  assertEquals(diagnostics[0].backend, "webgpu");
  assert(diagnostics[0].span);
  assertEquals(
    JSON.stringify(validateGrammar(source, { metadata })),
    JSON.stringify(diagnostics),
  );
});
