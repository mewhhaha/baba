import { applyBundle, compile, parseMetadata } from "../src/mod.ts";
import budgets from "../size-budgets.json" with { type: "json" };
import { runtimeIdentity } from "./build_runtime_identity.ts";
import { RUNTIME_IMPLEMENTATION_METADATA } from "../src/targets/runtime/implementation.ts";

if (import.meta.main) {
  let mode: "check" | "write" = "check";
  if (Deno.args.length === 1 && Deno.args[0] === "--write") {
    mode = "write";
  } else if (Deno.args.length > 0) {
    throw new Error(
      `Unknown bootstrap arguments: ${Deno.args.join(" ")}.`,
    );
  }
  await runBootstrapCheck(mode);
}

export async function runBootstrapCheck(
  mode: "check" | "write" = "check",
): Promise<void> {
  const hash = await runtimeIdentity();
  if (hash !== RUNTIME_IMPLEMENTATION_METADATA.hash) {
    throw new Error(
      `Stale runtime identity ${RUNTIME_IMPLEMENTATION_METADATA.hash}, expected ${hash}. Run deno task build:runtime-identity.`,
    );
  }
  let temp: string | undefined;
  if (mode === "check") temp = await Deno.makeTempDir();
  const modules: string[] = [];
  try {
    for (const name of ["funcfuck", "gpu-duck"] as const) {
      const dir = `examples/${name}`;
      const local = `${dir}/generated`;
      const { bundle, diagnostics } = compile(
        await Deno.readTextFile(`${dir}/grammar.baba`),
        {
          name: name.replace("-", "_"),
          rootRule: "module",
          metadata: parseMetadata(await Deno.readTextFile(`${dir}/baba.json`)),
          targets: ["wasm"],
        },
      );
      if (!bundle || diagnostics.length) {
        const messages = diagnostics.map((d) => `${d.code}: ${d.message}`);
        throw new Error(`Failed to compile ${dir}:\n${messages.join("\n")}`);
      }
      if (temp === undefined) {
        await applyBundle(bundle, { root: local });
        console.log(`updated ${local}`);
        continue;
      }

      // Check the fresh bundle even when a clean checkout has no local output.
      const fresh = `${temp}/${name}`;
      await applyBundle(bundle, { root: fresh });
      const files = await manifestOwnedFiles(fresh);
      for (
        const required of [
          "wasm/abi.json",
          "wasm/manifest.json",
          "wasm/mod.ts",
          "wasm/parser.plan",
          "wasm/parser.wasm",
          "wasm/syntax.ts",
        ]
      ) {
        if (!files.includes(required)) {
          throw new Error(`${fresh} is missing generated file ${required}.`);
        }
      }
      const { size } = await Deno.stat(`${fresh}/wasm/parser.plan`);
      const limit = budgets.examplePlanBytes[name];
      if (!Number.isSafeInteger(limit) || limit < 1 || size > limit) {
        throw new Error(
          `${dir} parser.plan uses ${size} bytes with a budget of ${limit}.`,
        );
      }
      await compareGeneratedExample(local, fresh, files);
      modules.push(`${fresh}/wasm/mod.ts`);
      console.log(`verified ${dir} parser.plan (${size} / ${limit} bytes)`);
    }
    if (modules.length) await denoCheck(modules);
  } finally {
    if (temp !== undefined) await Deno.remove(temp, { recursive: true });
  }
}

async function compareGeneratedExample(
  localRoot: string,
  freshRoot: string,
  freshFiles: readonly string[],
): Promise<void> {
  let localStat;
  try {
    localStat = await Deno.stat(localRoot);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    console.log(
      `no local ${localRoot}. Run \`deno task bootstrap\` to create it.`,
    );
    return;
  }
  if (!localStat.isDirectory) {
    throw new Error(`${localRoot} exists but is not a directory.`);
  }
  const localFiles = await manifestOwnedFiles(localRoot);
  if (freshFiles.join("\n") !== localFiles.join("\n")) {
    throw new Error(
      [
        `${localRoot} is stale: its manifest lists different files.`,
        `on disk: ${localFiles.join(", ")}`,
        `regenerated: ${freshFiles.join(", ")}`,
        "Run `deno task bootstrap`.",
      ].join("\n"),
    );
  }
  for (const relative of freshFiles) {
    const fresh = await Deno.readFile(`${freshRoot}/${relative}`);
    const local = await Deno.readFile(`${localRoot}/${relative}`);
    if (!equalBytes(fresh, local)) {
      throw new Error(
        `${localRoot}/${relative} is stale (${local.byteLength} bytes on disk, ${fresh.byteLength} bytes regenerated). Run \`deno task bootstrap\`.`,
      );
    }
  }
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function manifestOwnedFiles(root: string): Promise<string[]> {
  const manifest = JSON.parse(
    await Deno.readTextFile(`${root}/.baba-manifest.json`),
  ) as {
    generator?: unknown;
    manifestVersion?: unknown;
    files?: Record<string, unknown>;
  };
  if (
    manifest.generator !== "@mewhhaha/baba" ||
    manifest.manifestVersion !== 1 ||
    !manifest.files ||
    typeof manifest.files !== "object"
  ) {
    throw new Error(`${root}/.baba-manifest.json is not a baba manifest.`);
  }
  return [".baba-manifest.json", ...Object.keys(manifest.files)].sort();
}

async function denoCheck(paths: readonly string[]): Promise<void> {
  const command = new Deno.Command(Deno.execPath(), {
    args: ["check", ...paths],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  if (output.success) return;
  const decoder = new TextDecoder();
  throw new Error(
    [
      `deno check failed for ${paths.join(", ")}`,
      decoder.decode(output.stdout),
      decoder.decode(output.stderr),
    ].join("\n"),
  );
}
