import { assert, examplePlan } from "./helpers.ts";
import { CpuFrontend } from "../src/runtime/webgpu/mod.ts";

Deno.test("GPU Duck frontend parses the shipped member-block program", async () => {
  const plan = await examplePlan("gpu-duck");
  const programSource = await Deno.readTextFile(
    new URL("../examples/gpu-duck/programs/example.duck", import.meta.url),
  );
  const frontendResult = CpuFrontend.create(plan).ingest(programSource);
  assert(
    frontendResult.ok,
    frontendResult.diagnostics.map((diagnostic) => diagnostic.message).join(
      "\n",
    ),
  );
  assert(frontendResult.program.nodes.length > 0);
});
