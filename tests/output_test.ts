import type { GeneratedBundle } from "../src/ast.ts";
import { generatedBinaryFile, generatedBundle } from "../src/bundle.ts";
import { applyBundle, assert, assertEquals, BabaError } from "./helpers.ts";

async function assertRejected(
  root: string,
  bundle: GeneratedBundle,
  code = "OUTPUT_REFUSED",
): Promise<void> {
  try {
    await applyBundle(bundle, { root });
  } catch (error) {
    assert(error instanceof BabaError);
    assertEquals(error.code, code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

Deno.test("applyBundle preserves unchanged files and only cleans absent paths", async () => {
  const root = await Deno.makeTempDir();
  try {
    const plan = generatedBinaryFile("wasm/parser.plan", Uint8Array.of(0, 255));
    const bundle = generatedBundle([["mod.ts", "λ"], plan], ["mod.ts"]);
    await applyBundle(bundle, { root });

    const paths = ["mod.ts", plan.path, ".baba-manifest.json"];
    const stamp = new Date("2000-01-01T00:00:00Z");
    for (const path of paths) await Deno.utime(`${root}/${path}`, stamp, stamp);
    await applyBundle(bundle, { root });
    for (const path of paths) {
      const file = await Deno.stat(`${root}/${path}`);
      assertEquals(file.mtime?.getTime(), stamp.getTime());
    }

    await Deno.remove(`${root}/${plan.path}`);
    await applyBundle(bundle, { root });
    assertEquals((await Deno.readFile(`${root}/${plan.path}`)).join(), "0,255");
    await applyBundle(generatedBundle([["mod.ts", "π"]], ["mod.ts"]), { root });
    assertEquals(await Deno.readTextFile(`${root}/mod.ts`), "π");
    assertEquals(Array.from(Deno.readDirSync(`${root}/wasm`)).length, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyBundle checks all ownership before changing any output", async () => {
  const root = await Deno.makeTempDir();
  try {
    const original = generatedBundle([["a", "old"], ["b", "old"]]);
    await applyBundle(original, { root });
    const manifest = await Deno.readTextFile(`${root}/.baba-manifest.json`);
    await assertRejected(
      root,
      generatedBundle([["a", "new"]], ["../outside"]),
      "OUTPUT_INVALID_PATH",
    );
    await Deno.writeTextFile(`${root}/user`, "mine");
    await assertRejected(root, generatedBundle([["a", "new"]], ["user"]));
    assertEquals(await Deno.readTextFile(`${root}/user`), "mine");
    assertEquals(await Deno.readTextFile(`${root}/b`), "old");
    await Deno.writeTextFile(`${root}/b`, "mine");
    await assertRejected(root, original);
    await assertRejected(root, generatedBundle([["a", "new"]]));
    assertEquals(await Deno.readTextFile(`${root}/a`), "old");
    assertEquals(await Deno.readTextFile(`${root}/b`), "mine");
    assertEquals(
      await Deno.readTextFile(`${root}/.baba-manifest.json`),
      manifest,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyBundle rejects conflicting outputs and foreign manifests", async () => {
  const root = await Deno.makeTempDir();
  try {
    for (const path of ["x", "x/y"]) {
      await assertRejected(
        root,
        generatedBundle([[path, ""], ["x", ""]]),
        "OUTPUT_PATH_COLLISION",
      );
    }
    for (const path of [".baba-manifest.json", "../x", "/x", "x\\y"]) {
      await assertRejected(
        root,
        generatedBundle([[path, ""]]),
        "OUTPUT_INVALID_PATH",
      );
    }
    const manifest = `${root}/.baba-manifest.json`;
    for (
      const source of [
        "{",
        "{}",
        '{"generator":"@mewhhaha/baba","manifestVersion":1,"files":{"x":{"ownership":"manual"}}}',
      ]
    ) {
      await Deno.writeTextFile(manifest, source);
      await assertRejected(root, generatedBundle([["x", ""]]));
      assertEquals(await Deno.readTextFile(manifest), source);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyBundle refuses linked output directories on write and cleanup", async () => {
  const root = await Deno.makeTempDir();
  try {
    await applyBundle(generatedBundle([["wasm/plan", "original"]]), { root });
    await Deno.rename(`${root}/wasm`, `${root}/other`);
    await Deno.symlink(`${root}/other`, `${root}/wasm`, { type: "dir" });
    await assertRejected(root, generatedBundle([["wasm/plan", "changed"]]));
    await assertRejected(root, generatedBundle([]));
    assertEquals(await Deno.readTextFile(`${root}/other/plan`), "original");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
