import type { GeneratedBundle, GeneratedFile } from "../src/ast.ts";
import { applyBundle, assert, assertEquals, BabaError } from "./helpers.ts";

function testBundle(
  entries: [string, string | Uint8Array][],
  cleanupPaths?: string[],
): GeneratedBundle {
  const files = entries.map(([path, content]): GeneratedFile => {
    if (typeof content === "string") {
      return { path, content, encoding: "utf-8", kind: "source" };
    }
    return { path, content, encoding: "binary", kind: "binary" };
  });
  return { files, cleanupPaths };
}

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
    const plan = "wasm/parser.plan";
    const bundle = testBundle(
      [["mod.ts", "λ"], [plan, Uint8Array.of(0, 255)]],
      ["mod.ts"],
    );
    await applyBundle(bundle, { root });

    const paths = ["mod.ts", plan, ".baba-manifest.json"];
    const stamp = new Date("2000-01-01T00:00:00Z");
    for (const path of paths) await Deno.utime(`${root}/${path}`, stamp, stamp);
    await applyBundle(bundle, { root });
    for (const path of paths) {
      const file = await Deno.stat(`${root}/${path}`);
      assertEquals(file.mtime?.getTime(), stamp.getTime());
    }

    await Deno.remove(`${root}/${plan}`);
    await applyBundle(bundle, { root });
    assertEquals((await Deno.readFile(`${root}/${plan}`)).join(), "0,255");
    await applyBundle(testBundle([["mod.ts", "π"]], ["mod.ts"]), { root });
    assertEquals(await Deno.readTextFile(`${root}/mod.ts`), "π");
    assertEquals(Array.from(Deno.readDirSync(`${root}/wasm`)).length, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyBundle resumes only exact replacements of owned files", async () => {
  const root = await Deno.makeTempDir();
  try {
    const plan = Uint8Array.of(0, 255);
    const next = testBundle([["plan", plan], ["mod.ts", "new"]]);
    await applyBundle(
      testBundle([
        ["plan", Uint8Array.of(1)],
        ["mod.ts", "old"],
        ["stale", "old"],
      ]),
      { root },
    );
    await Deno.writeTextFile(`${root}/user`, "mine");
    await assertRejected(root, testBundle([["user", "mine"]]));

    // The binary was installed before the manifest could be replaced.
    await Deno.writeFile(`${root}/plan`, plan);
    await Deno.remove(`${root}/mod.ts`);
    await assertRejected(root, testBundle([]));
    await assertRejected(root, testBundle([["plan", Uint8Array.of(2)]]));
    const stamp = new Date("2000-01-01T00:00:00Z");
    await Deno.utime(`${root}/plan`, stamp, stamp);
    await applyBundle(next, { root });
    await applyBundle(next, { root });
    assertEquals(
      (await Deno.stat(`${root}/plan`)).mtime?.getTime(),
      stamp.getTime(),
    );
    assertEquals(await Deno.readTextFile(`${root}/mod.ts`), "new");
    assertEquals(await Deno.readTextFile(`${root}/user`), "mine");
    const names = () =>
      Array.from(Deno.readDirSync(root), (e) => e.name).sort().join();
    assertEquals(names(), ".baba-manifest.json,mod.ts,plan,user");
    await applyBundle(testBundle([]), { root });
    assertEquals(names(), ".baba-manifest.json,user");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyBundle checks all ownership before changing any output", async () => {
  const root = await Deno.makeTempDir();
  try {
    const original = testBundle([["a", "old"], ["b", "old"]]);
    await applyBundle(original, { root });
    const manifest = await Deno.readTextFile(`${root}/.baba-manifest.json`);
    await assertRejected(
      root,
      testBundle([["a", "new"]], ["../outside"]),
      "OUTPUT_INVALID_PATH",
    );
    await Deno.writeTextFile(`${root}/user`, "mine");
    await assertRejected(root, testBundle([["a", "new"]], ["user"]));
    assertEquals(await Deno.readTextFile(`${root}/user`), "mine");
    assertEquals(await Deno.readTextFile(`${root}/b`), "old");
    await Deno.writeTextFile(`${root}/b`, "mine");
    await assertRejected(root, original);
    await assertRejected(root, testBundle([["a", "new"]]));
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
        testBundle([[path, ""], ["x", ""]]),
        "OUTPUT_PATH_COLLISION",
      );
    }
    for (
      const path of [
        ".baba-manifest.json",
        ".baba-lock/x",
        "../x",
        "/x",
        "x\\y",
      ]
    ) {
      await assertRejected(
        root,
        testBundle([[path, ""]]),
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
      await assertRejected(root, testBundle([["x", ""]]));
      assertEquals(await Deno.readTextFile(manifest), source);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applyBundle refuses linked output directories on write and cleanup", async () => {
  const root = await Deno.makeTempDir();
  try {
    await applyBundle(testBundle([["wasm/plan", "original"]]), { root });
    await Deno.rename(`${root}/wasm`, `${root}/other`);
    await Deno.symlink(`${root}/other`, `${root}/wasm`, { type: "dir" });
    await assertRejected(root, testBundle([["wasm/plan", "changed"]]));
    await assertRejected(root, testBundle([]));
    assertEquals(await Deno.readTextFile(`${root}/other/plan`), "original");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("overlapping generators keep one consistent manifest per output root", async () => {
  const root = await Deno.makeTempDir();
  const first = testBundle([["wasm/mod.ts", "original"]]);
  const second = testBundle([["grammar.js", "next"]]);
  try {
    const lock = `${root}/.baba-lock`;
    await Deno.mkdir(lock);
    await assertRejected(root, first, "OUTPUT_BUSY");
    await Deno.remove(lock);
    const results = await Promise.allSettled([
      applyBundle(first, { root }),
      applyBundle(second, { root: root + "/." }),
    ]);
    assert(results.some((result) => result.status === "fulfilled"));
    for (const result of results) {
      if (result.status === "rejected") {
        assert(result.reason instanceof BabaError);
        assertEquals(result.reason.code, "OUTPUT_BUSY");
      }
    }
    // A stranded output would be unowned and refuse this next write.
    await applyBundle({ files: [...first.files, ...second.files] }, { root });
    assertEquals(await Deno.readTextFile(`${root}/wasm/mod.ts`), "original");
    assertEquals(await Deno.readTextFile(`${root}/grammar.js`), "next");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
