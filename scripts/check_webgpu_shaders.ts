import { generate } from "../src/mod.ts";
import { buildAlphabetTables } from "../src/runtime/webgpu/alphabet.ts";
import { buildIslandExecutorWgsl } from "../src/runtime/webgpu/island_executor.ts";
import {
  buildKernel,
  chooseChunkLog2,
  packTables,
} from "../src/runtime/webgpu/kernel_wgsl.ts";
import { decodeLexerPlanTables } from "../src/runtime/webgpu/plan_tables.ts";

const [executable = "chromium"] = Deno.args;
const plan = generate('module = "x" ;', { targets: ["wasm"] }).files.find(
  (f) => f.path === "wasm/parser.plan",
);
if (plan?.encoding !== "binary") throw new Error("Missing parser plan");
const tables = decodeLexerPlanTables(plan.content);
const packed = packTables(tables, buildAlphabetTables(tables));
const chunkLog2 = chooseChunkLog2(16384);
const shaders = {
  lexer: buildKernel(packed, chunkLog2, 16384, false).source,
  softwareLexer: buildKernel(packed, chunkLog2, 16384, true).source,
  islands: buildIslandExecutorWgsl(),
  softwareIslands: buildIslandExecutorWgsl(true),
};

// Chromium's Dawn checks WGSL uniformity even when Deno accepts a shader.
const html = `<!doctype html><meta charset="utf-8"><script type=module>
let report = "ok";
try {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("No WebGPU adapter");
  const device = await adapter.requestDevice();
  const shaders = ${JSON.stringify(shaders).replaceAll("<", "\\u003c")};
  for (const [label, code] of Object.entries(shaders)) {
    const info = await device.createShaderModule({label, code}).getCompilationInfo();
    for (const m of info.messages) {
      if (m.type === "error") throw Error(label + ":" + m.lineNum + ":" + m.linePos + " " + m.message);
    }
  }
} catch (e) {
  report = String(e);
}
await fetch(location.href, {method: "POST", body: report});
</script>`;

const path = "/" + crypto.randomUUID();
const { promise, resolve } = Promise.withResolvers<string>();
await using server = Deno.serve(
  { hostname: "127.0.0.1", port: 0 },
  async (req) => {
    if (new URL(req.url).pathname !== path) {
      return new Response(null, { status: 404 });
    }
    if (req.method === "POST") {
      resolve(await req.text());
      return new Response(null, { status: 204 });
    }
    return new Response(html, { headers: { "content-type": "text/html" } });
  },
);
async function removeProfile(path: string) {
  // Chromium helpers may finish writing the profile after the parent exits.
  for (let attempt = 1;; attempt++) {
    try {
      await Deno.remove(path, { recursive: true });
      return;
    } catch (error) {
      if (attempt === 5) throw error;
      await new Promise((done) => setTimeout(done, 50 * attempt));
    }
  }
}

const profile = await Deno.makeTempDir();
try {
  await using browser = new Deno.Command(executable, {
    env: { TMPDIR: profile },
    args: [
      "--headless",
      "--no-first-run",
      "--log-level=3",
      "--disable-background-networking",
      "--disable-component-update",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--enable-unsafe-webgpu",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--user-data-dir=" + profile,
      "http://127.0.0.1:" + server.addr.port + path,
    ],
  }).spawn();
  const timer = setTimeout(() => {
    resolve("Chromium shader validation timed out");
    browser.kill("SIGKILL");
  }, 90_000);
  browser.status.then(({ code }) => {
    clearTimeout(timer);
    resolve(`Chromium exited before reporting shader results (code ${code})`);
  });
  const result = await promise;
  if (result !== "ok") throw new Error(result);
  console.log("Chromium compiled the WebGPU lexer and island executor.");
} finally {
  await removeProfile(profile);
}
