import * as compiler from "../src/mod.ts";
import {
  createParser,
  type ParserInstance,
} from "../src/runtime/generated_wasm.ts";

interface Target {
  readonly name: string;
  readonly compiler: typeof compiler;
  readonly factory: typeof createParser;
}

export async function benchmarkTargets(warmups: number, samples: number) {
  let beforeRoot: string | undefined;
  let first: string | undefined;
  for (let index = 0; index < Deno.args.length; index += 2) {
    const flag = Deno.args[index];
    const value = Deno.args[index + 1];
    if (!value) throw new Error(`Missing value for ${flag}.`);
    if (flag === "--before-root") {
      beforeRoot = value;
    } else if (flag === "--first") {
      if (value !== "before" && value !== "current") {
        throw new Error("--first must be before or current.");
      }
      first = value;
    } else if (flag === "--warmups" || flag === "--samples") {
      const count = Number(value);
      if (!Number.isSafeInteger(count) || count < 4) {
        throw new Error(`${flag} must be an integer of at least 4.`);
      }
      if (flag === "--warmups") warmups = count;
      else samples = count;
    } else {
      throw new Error(`Unknown benchmark option '${flag}'.`);
    }
  }

  const targets: Target[] = [{
    name: "current",
    compiler,
    factory: createParser,
  }];
  if (beforeRoot !== undefined) {
    const root = new URL("file:///");
    root.pathname = (await Deno.realPath(beforeRoot)).replaceAll("%", "%25") +
      "/";
    const previous: typeof compiler = await import(
      new URL("src/mod.ts", root).href
    );
    const runtime: typeof import("../src/runtime/generated_wasm.ts") =
      await import(
        new URL("src/runtime/generated_wasm.ts", root).href
      );
    targets.unshift({
      name: "before",
      compiler: previous,
      factory: runtime.createParser,
    });
    if (first === "current") targets.reverse();
  } else if (first !== undefined) {
    throw new Error("--first requires --before-root.");
  }
  const settings = {
    deno: Deno.version.deno,
    v8: Deno.version.v8,
    warmups,
    samples,
    first: targets[0].name,
  };
  return { targets, settings };
}

export async function buildTargets(
  targets: Target[],
  directory: URL,
  name?: string,
) {
  const grammar = await Deno.readTextFile(new URL("grammar.baba", directory));
  const metadata = await Deno.readTextFile(new URL("baba.json", directory));
  return targets.map((target) => {
    const options: compiler.CompileOptions = {
      targets: ["wasm"],
      metadata: target.compiler.parseMetadata(metadata),
    };
    if (name !== undefined) {
      options.name = name;
      options.rootRule = "module";
    }
    const built = target.compiler.compile(grammar, options);
    if (built.bundle === undefined) {
      throw new Error(JSON.stringify(built.diagnostics));
    }
    const wasm = built.bundle.files.find((file) =>
      file.path === "wasm/parser.wasm"
    );
    const plan = built.bundle.files.find((file) =>
      file.path === "wasm/parser.plan"
    );
    if (wasm?.encoding !== "binary" || plan?.encoding !== "binary") {
      throw new Error(`Missing Wasm artifacts for ${directory}.`);
    }
    return {
      name: target.name,
      factory: target.factory,
      bytes: wasm.content,
      plan: plan.content,
    };
  });
}

export function distribution(values: number[]) {
  values.sort((left, right) => left - right);
  const middle = Math.floor(values.length / 2);
  let medianMs = values[middle];
  if (values.length % 2 === 0) medianMs = (values[middle - 1] + medianMs) / 2;
  return {
    p25Ms: values[Math.floor(values.length / 4)],
    medianMs,
    p95Ms: values[Math.floor(values.length * 0.95)],
  };
}

export interface Operation {
  readonly name: string;
  readonly codeUnits: number;
  readonly run: () => void;
  readonly verify?: () => void;
}

export async function benchmarkParsers(
  warmups: number,
  samples: number,
  groups: ((parser: ParserInstance) => Operation[])[],
  details: Record<string, number> = {},
) {
  const { targets, settings } = await benchmarkTargets(warmups, samples);
  const directory = new URL(
    "../fixtures/perf/wasm/island-statements/",
    import.meta.url,
  );
  const built = await buildTargets(targets, directory);
  const parsers: ParserInstance[] = [];
  try {
    for (const { factory, bytes, plan } of built) {
      parsers.push(factory({ bytes, plan }));
    }
    console.log(JSON.stringify({ ...settings, ...details }));
    for (const group of groups) {
      const workloads = parsers.map(group);
      for (let op = 0; op < workloads[0].length; op++) {
        const times = targets.map(() => [] as number[]);
        for (
          let round = 0;
          round < settings.warmups + settings.samples;
          round++
        ) {
          for (let offset = 0; offset < targets.length; offset++) {
            const index = (round + offset) % targets.length;
            const workload = workloads[index][op];
            const start = performance.now();
            workload.run();
            const elapsed = performance.now() - start;
            if (round >= settings.warmups) times[index].push(elapsed);
          }
        }
        for (let index = 0; index < targets.length; index++) {
          const workload = workloads[index][op];
          workload.verify?.();
          console.log(JSON.stringify({
            target: targets[index].name,
            operation: workload.name,
            codeUnits: workload.codeUnits,
            ...distribution(times[index]),
          }));
        }
      }
    }
  } finally {
    for (const parser of parsers) parser.dispose();
  }
}
