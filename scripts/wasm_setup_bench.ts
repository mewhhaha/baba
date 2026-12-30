import {
  benchmarkTargets,
  buildTargets,
  distribution,
} from "./paired_bench.ts";
import type { createParser } from "../src/runtime/generated_wasm.ts";
import type {
  CursorParseResult,
  LexTapeResult,
  ParserInstance,
  ValidateParseResult,
} from "../src/runtime/generated_wasm.ts";

const fixtures = [
  {
    name: "island-statements",
    directory: "fixtures/perf/wasm/island-statements/",
    input: "small.input",
    operations: ["lex", "validate", "parse"],
  },
  {
    name: "funcfuck",
    directory: "examples/funcfuck/",
    input: "programs/pipeline.ff",
    operations: ["lex"],
  },
  {
    name: "gpu-duck",
    directory: "examples/gpu-duck/",
    input: "programs/example.duck",
    operations: ["lex"],
  },
] as const;

interface PreparedTarget {
  readonly name: string;
  readonly factory: typeof createParser;
  readonly module: WebAssembly.Module;
  readonly plan: Uint8Array;
}

interface Timing {
  readonly createMs: number;
  readonly firstCallMs: number;
  readonly totalMs: number;
}

function runOperation(
  parser: ParserInstance,
  operation: string,
  source: string,
): LexTapeResult | ValidateParseResult | CursorParseResult {
  if (operation === "lex") {
    return parser.lex(source);
  }
  if (operation === "validate") {
    return parser.validate(source);
  }
  if (operation === "parse") {
    return parser.parse(source);
  }
  throw new Error(`Unknown Wasm setup operation '${operation}'.`);
}

function measure(
  target: PreparedTarget,
  operation: string,
  source: string,
): Timing {
  const started = performance.now();
  const parser = target.factory({ module: target.module, plan: target.plan });
  const created = performance.now();
  try {
    const result = runOperation(parser, operation, source);
    const finished = performance.now();
    if (
      result.diagnostics.length !== 0 ||
      ("ok" in result && !result.ok)
    ) {
      throw new Error(
        `${target.name} ${operation} failed: ${
          JSON.stringify(result.diagnostics)
        }`,
      );
    }
    if (
      "cursor" in result &&
      (result.cursor === null || result.cursor.span.end !== source.length)
    ) {
      throw new Error(
        `${target.name} ${operation} returned an invalid cursor.`,
      );
    }
    return {
      createMs: created - started,
      firstCallMs: finished - created,
      totalMs: finished - started,
    };
  } finally {
    parser.dispose();
  }
}

const { targets, settings } = await benchmarkTargets(20, 100);
const { warmups, samples } = settings;
console.log(JSON.stringify({
  ...settings,
  moduleCompilation: "excluded; precompiled module reused",
}));

for (const fixture of fixtures) {
  const directory = new URL(`../${fixture.directory}`, import.meta.url);
  const source = await Deno.readTextFile(new URL(fixture.input, directory));
  const built = await buildTargets(targets, directory, fixture.name);
  const prepared = built.map(({ name, factory, bytes, plan }) => ({
    name,
    factory,
    module: new WebAssembly.Module(new Uint8Array(bytes).buffer),
    plan,
  }));
  for (const operation of fixture.operations) {
    const timings = prepared.map(() => [] as Timing[]);
    for (let round = 0; round < warmups + samples; round++) {
      for (let offset = 0; offset < prepared.length; offset++) {
        const index = (round + offset) % prepared.length;
        const timing = measure(prepared[index], operation, source);
        if (round >= warmups) {
          timings[index].push(timing);
        }
      }
    }
    for (let index = 0; index < prepared.length; index++) {
      const target = prepared[index];
      console.log(JSON.stringify({
        fixture: fixture.name,
        target: target.name,
        operation,
        codeUnits: source.length,
        planBytes: target.plan.byteLength,
        create: distribution(timings[index].map((timing) => timing.createMs)),
        firstCall: distribution(
          timings[index].map((timing) => timing.firstCallMs),
        ),
        total: distribution(timings[index].map((timing) => timing.totalMs)),
      }));
    }
  }
}
