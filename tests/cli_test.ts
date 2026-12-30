import {
  assert,
  assertEquals,
  BabaError,
  compile,
  generate,
  parsePublicGrammar,
  validateGrammar,
} from "./helpers.ts";

const overlap =
  "skip A = /a/; skip B = /a/; token C = /b/; token D = /b/; module = C | D;";

Deno.test("a warning cannot hide the error that prevented generation", () => {
  const options = { wasm: { diagnosticLimit: 1 } };
  const { bundle, diagnostics } = compile(overlap, options);
  assert(!bundle);
  assertEquals(diagnostics.length, 2);
  assertEquals(diagnostics[0].code, "WASM_LEXER_TOKEN_OVERLAP");
  assertEquals(diagnostics[0].severity, "error");
  assertEquals(diagnostics[0].related?.length, 2);
  assertEquals(diagnostics[1].code, "WASM_DIAGNOSTIC_LIMIT_REACHED");
  assertEquals(
    JSON.stringify(validateGrammar(parsePublicGrammar(overlap), options)),
    JSON.stringify(diagnostics),
  );
  try {
    generate(overlap, options);
    throw new Error("Expected generation to fail");
  } catch (error) {
    assert(error instanceof BabaError);
    assertEquals(
      JSON.stringify(error.related),
      JSON.stringify(diagnostics[0].related),
    );
  }
  const warnings = compile(
    'skip A = /a/; skip B = /a/; module = "x";',
    options,
  );
  assert(warnings.bundle);
  assertEquals(warnings.diagnostics.length, 2);
  assert(warnings.diagnostics.every((d) => d.severity === "warning"));
});

async function run(cwd: string, args: string[]) {
  const result = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-read", "--allow-write", ...args],
    cwd,
  }).output();
  const decoder = new TextDecoder();
  return {
    code: result.code,
    stdout: decoder.decode(result.stdout).trim(),
    stderr: decoder.decode(result.stderr).trim(),
  };
}

Deno.test("the README grammar, profile and generated module work together", async () => {
  const readme = await Deno.readTextFile(
    new URL("../README.md", import.meta.url),
  );
  const root = await Deno.makeTempDir();
  try {
    for (
      const [language, file] of [["baba", "grammar.baba"], [
        "json",
        "baba.json",
      ], ["ts", "main.ts"]]
    ) {
      const code = readme.split("```" + language + "\n")[1].split("\n```")[0];
      await Deno.writeTextFile(`${root}/${file}`, code);
    }
    const cli = "@mewhhaha/baba/cli";
    await Deno.writeTextFile(
      `${root}/deno.json`,
      JSON.stringify({
        imports: {
          [cli]: new URL("../src/cli.ts", import.meta.url).href,
          "@mewhhaha/baba/runtime/generated-wasm":
            new URL("../src/runtime/generated_wasm.ts", import.meta.url).href,
        },
      }),
    );
    const generateArgs = [
      cli,
      "grammar.baba",
      "--metadata",
      "baba.json",
      "--out",
      "generated",
    ];
    const built = await run(root, generateArgs);
    assertEquals(built.code, 0, built.stderr);
    const example = await run(root, ["main.ts"]);
    assertEquals(example.code, 0, example.stderr);
    assertEquals(example.stdout, "module\nlet");

    const plan = `${root}/generated/wasm/parser.plan`;
    const before = await Deno.readFile(plan);
    await Deno.writeTextFile(`${root}/grammar.baba`, overlap);
    const failed = await run(root, [
      ...generateArgs,
      "--diagnostic-limit",
      "1",
      "--diagnostic-format",
      "json",
    ]);
    assertEquals(failed.code, 1);
    assertEquals(failed.stdout, "");
    assertEquals(JSON.parse(failed.stderr)[0].code, "WASM_LEXER_TOKEN_OVERLAP");
    assertEquals((await Deno.readFile(plan)).toHex(), before.toHex());
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("CLI check enforces planning limits and returns JSON file errors", async () => {
  const root = await Deno.makeTempDir();
  const cli = new URL("../src/cli.ts", import.meta.url).href;
  try {
    const grammar = 'skip A = /a/; token B = /((bbb))/; module = B "x";';
    await Deno.writeTextFile(`${root}/g.baba`, grammar);
    const args = [cli, "check", "--diagnostic-format", "json"];
    for (
      const [expected, ...extra] of [
        [
          "PORTABLE_REGEX_NESTING_LIMIT",
          "g.baba",
          "--regex-nesting-limit",
          "1",
        ],
        [
          "PORTABLE_REGEX_SOURCE_LIMIT",
          "g.baba",
          "--regex-source-length-limit",
          "2",
        ],
        [
          "WASM_REGEX_OVERLAP_WORK_LIMIT",
          "g.baba",
          "--regex-overlap-pair-limit",
          "1",
        ],
        [
          "WASM_GENERATED_BYTE_LIMIT",
          "g.baba",
          "--wasm-generated-byte-limit",
          "1",
        ],
        ["CLI_BAD_ARGS", "--unknown"],
        ["CLI_BAD_ARGS", "g.baba", "--diagnostic-limit", "9007199254740992"],
        ["CLI_READ_ERROR", "missing.baba"],
        ["CLI_READ_ERROR", "g.baba", "--metadata", "absent.json"],
      ]
    ) {
      const failed = await run(root, [...args, ...extra]);
      assertEquals(failed.code, 1, failed.stderr);
      assertEquals(JSON.parse(failed.stderr)[0].code, expected);
    }
    const valid = await run(root, [
      ...args,
      "g.baba",
      "--regex-overlap-pair-limit",
      "2",
      "--wasm-stats",
    ]);
    assertEquals(valid.code, 0, valid.stderr);
    assertEquals(JSON.parse(valid.stderr)[0].code, "WASM_PLAN_STATS");
    const report = await run(root, [...args, "g.baba", "--explain-targets"]);
    assertEquals(report.code, 0, report.stderr);
    assertEquals(JSON.parse(report.stdout).strict, false);
    const write = await run(root, [
      cli,
      "g.baba",
      "--out",
      "g.baba",
      "--diagnostic-format",
      "json",
    ]);
    assertEquals(write.code, 1);
    assertEquals(JSON.parse(write.stderr)[0].code, "CLI_WRITE_ERROR");
    await Deno.writeTextFile(`${root}/broken.baba`, "x = ;\n".repeat(1500));
    const broken = await run(root, [...args, "broken.baba"]);
    assertEquals(broken.code, 1);
    const issues = JSON.parse(broken.stderr);
    assertEquals(issues.length, 1025);
    assertEquals(issues.at(-1).code, "GRAMMAR_DIAGNOSTIC_LIMIT_REACHED");
    assertEquals(issues.at(-1).span.line, 1025);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
