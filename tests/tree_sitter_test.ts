import type { GeneratedBundle } from "../src/mod.ts";
import {
  applyBundle,
  assert,
  assertEquals,
  assertIncludes,
  assertNotIncludes,
  assertThrowsIncludes,
  BabaError,
  compile,
  parseMetadata,
  validateGrammar,
} from "./helpers.ts";

Deno.test("Tree-sitter target emits grammar.js and query files", () => {
  const metadata = parseMetadata(JSON.stringify({
    version: 2,
    queries: {
      highlights: {
        entries: [{ node: "IDENT", capture: "variable" }],
      },
    },
  }));
  const result = compile(
    `
      token IDENT = /[a-z]+/ ;
      skip WS = /[ \\t\\r\\n]+/ ;
      module = name:IDENT ;
    `,
    { name: "tiny", targets: ["tree-sitter"], metadata },
  );

  assertEquals(result.diagnostics.length, 0);
  assert(result.bundle);
  assertEquals(
    result.bundle.files.map((file) => file.path).join(","),
    "grammar.js,queries/generated-highlights.scm",
  );
  const grammar = generatedText(result.bundle.files, "grammar.js");
  assertIncludes(grammar, 'name: "tiny"');
  assertIncludes(grammar, "source_file: $ => $.module");
  assertIncludes(grammar, 'field("name", $.IDENT)');
  assertIncludes(grammar, "IDENT: $ => token(/[a-z]+/)");
  assertIncludes(grammar, "WS: $ => /[ \\t\\r\\n]+/");
});

Deno.test("Tree-sitter checks grammar names with and without a scanner", () => {
  const options = { targets: ["tree-sitter"], name: "gpu-duck" } as const;
  const source = 'module = "only" ;';
  const invalid = compile(source, options);
  assertEquals(invalid.bundle, undefined);
  assertEquals(invalid.diagnostics[0].code, "TREE_SITTER_INVALID_NAME");
  assertEquals(invalid.diagnostics[0].backend, "tree-sitter");
  const guarded = compile(
    'contextual GAP = /[ ]+(?=a)/ ; module = GAP "a" ;',
    options,
  );
  assertEquals(guarded.diagnostics[0].code, "TREE_SITTER_INVALID_SCANNER_NAME");
  assert(compile(source, { name: options.name }).bundle);
});

Deno.test("Tree-sitter reserves source_file for the root", () => {
  const targets = ["tree-sitter"] as const;
  for (
    const source of [
      'module = "prefix" source_file ; source_file = "body" ;',
      "token source_file = /b/ ; module = source_file ;",
      'skip source_file = /[ ]+/ ; module = "a" ;',
      'contextual source_file = /[ ]+(?=a)/ ; module = source_file "a" ;',
    ]
  ) {
    const { diagnostics, bundle } = compile(source, { targets });
    assertEquals(bundle, undefined);
    assertEquals(diagnostics[0].code, "TREE_SITTER_RESERVED_SYMBOL");
    assertEquals(diagnostics[0].backend, "tree-sitter");
    assert(diagnostics[0].span);
  }
  const paths = { value: { alias_node: "source_file" } };
  const collision = compile('module = value:"ok" ;', {
    targets,
    metadata: { rules: { module: { paths } } },
  });
  assertEquals(collision.diagnostics[0].code, "METADATA_ALIAS_CONFLICT");
  assert(
    compile('module = "ok" ; source_file = "unused" ;', { targets }).bundle,
  );
});

Deno.test("Tree-sitter rejects a root that can only match empty text", () => {
  const options = { targets: ["tree-sitter"] } as const;
  for (const source of ['module = "" ;', 'source_file = gap* ; gap = "" ;']) {
    const result = compile(source, options);
    assertEquals(result.bundle, undefined);
    const error = result.diagnostics.find((d) => d.severity === "error");
    assertEquals(error?.code, "TREE_SITTER_EMPTY_ONLY_ROOT");
    assertEquals(error?.backend, "tree-sitter");
    assertEquals(error?.span?.start, 0);
    assertEquals(
      JSON.stringify(validateGrammar(source, options)),
      JSON.stringify(result.diagnostics),
    );
  }
});

Deno.test("Tree-sitter metadata renders conflicts precedence aliases and hidden rules", () => {
  const metadata = parseMetadata(JSON.stringify({
    version: 2,
    conflicts: [["expression", "application"]],
    inline: ["hidden_name"],
    rules: {
      expression: {
        wrap: { kind: "prec.left", value: 4 },
        paths: {
          name: { alias_ref: "function_name" },
          value: { alias_node: "optional_name" },
        },
      },
      application: {
        wrap: { kind: "prec.right", value: 3 },
      },
      hidden_name: {
        paths: { "": { hidden_path: true } },
      },
    },
  }));
  const result = compile(
    `
      token IDENT priority 7 = /[a-z]+/ ;
      contextual APPLICATION_WS = /[ \\t]+/ ;
      module = expression ;
      expression = name:IDENT value:(IDENT | "none") | application ;
      application = IDENT APPLICATION_WS hidden_name ;
      hidden_name = IDENT ;
    `,
    { name: "duck", targets: ["tree-sitter"], metadata },
  );

  assertEquals(result.diagnostics.length, 0);
  assert(result.bundle);
  const grammar = generatedText(result.bundle.files, "grammar.js");
  assertIncludes(grammar, "[$.expression, $.application]");
  assertIncludes(grammar, "inline: $ => [$.hidden_name]");
  assertIncludes(grammar, "prec.left(4, choice(");
  assertIncludes(grammar, "alias($.IDENT, $.function_name)");
  assertIncludes(grammar, "$.optional_name");
  assertIncludes(grammar, 'optional_name: $ => choice($.IDENT, "none")');
  assertIncludes(grammar, "prec.right(3, seq(");
  assertIncludes(grammar, "IDENT: $ => token(prec(7, /[a-z]+/))");
  assertIncludes(grammar, "APPLICATION_WS: $ => token(/[ \\t]+/)");
});

Deno.test("Tree-sitter target emits guarded contextual tokens as externals", () => {
  const result = compile(
    `
      contextual APPLICATION_WS = /[ \\t]+(?=[a-z])(?!(if|in)\\b)/ ;
      module = "f" APPLICATION_WS "x" ;
    `,
    {
      name: "duck",
      targets: ["tree-sitter"],
    },
  );

  assertEquals(result.diagnostics.length, 0);
  assert(result.bundle);
  assertEquals(
    result.bundle.files.map((file) => file.path).join(","),
    "grammar.js,queries/generated-highlights.scm,src/scanner.c",
  );
  const grammar = generatedText(result.bundle.files, "grammar.js");
  assertIncludes(grammar, "externals: $ => [");
  assertIncludes(grammar, "$.APPLICATION_WS");
  assertIncludes(grammar, "$._baba_error_sentinel");
  assertNotIncludes(grammar, "APPLICATION_WS: $ =>");
  const scanner = generatedText(result.bundle.files, "src/scanner.c");
  assertIncludes(
    scanner,
    "bool tree_sitter_duck_external_scanner_scan(",
  );
  assertIncludes(scanner, "BABA_WORD_CODE_POINTS");
});

Deno.test("Tree-sitter target rejects negative-only contextual guards", () => {
  const result = compile(
    `
      contextual APPLICATION_WS = /[ \\t]+(?!;)/ ;
      module = "f" APPLICATION_WS "x" ;
    `,
    { name: "duck", targets: ["tree-sitter"] },
  );

  assertEquals(result.bundle, undefined);
  assert(
    result.diagnostics.some((diagnostic) =>
      diagnostic.code === "TREE_SITTER_UNSUPPORTED_CONTEXTUAL_GUARD"
    ),
  );
});

Deno.test("Tree-sitter target rejects guarded token fallback it cannot preserve", () => {
  const result = compile(
    `
      contextual PREFIX = /a+(?=a)/ ;
      module = PREFIX ;
    `,
    { name: "fallback", targets: ["tree-sitter"] },
  );

  assertEquals(result.bundle, undefined);
  assert(
    result.diagnostics.some((diagnostic) =>
      diagnostic.code === "TREE_SITTER_UNSUPPORTED_CONTEXTUAL_GUARD" &&
      diagnostic.message.includes("overlaps a longer guarded token match")
    ),
  );
});

Deno.test("external scanner metadata remains rejected", () => {
  assertThrowsIncludes(
    () =>
      parseMetadata(JSON.stringify({
        version: 2,
        externals: ["APPLICATION_WS"],
      })),
    "Unknown metadata key 'externals'",
  );
});

Deno.test("Tree-sitter-only generation does not plan a Wasm runtime", () => {
  const result = compile(`module = "ok" ;`, {
    targets: ["tree-sitter"],
  });

  assert(result.bundle);
  assertEquals(result.diagnostics.length, 0);
  assertEquals(
    result.bundle.files.map((file) => file.path).join(","),
    "grammar.js",
  );
});

Deno.test("all targets emit grammar.js and the Wasm bundle", () => {
  const result = compile(`module = "ok" ;`, {
    targets: ["wasm", "tree-sitter"],
  });

  assert(result.bundle);
  const paths = result.bundle.files.map((file) => file.path);
  assert(paths.includes("grammar.js"));
  assert(paths.includes("wasm/parser.wasm"));
});

Deno.test("Tree-sitter queries match aliases, inline rules and token wrappers", async () => {
  const metadata = parseMetadata(JSON.stringify({
    version: 2,
    inline: ["flags", "mark"],
    queries: {
      highlights: {
        entries: [
          { literal: "yes", capture: "keyword" },
          {
            literal: "yes",
            parent: "module",
            field: "second",
            capture: "constant",
          },
          { literal: "on", capture: "keyword" },
        ],
      },
    },
    rules: {
      module: {
        paths: {
          name: { alias_ref: "function_name" },
          words: { alias_ref: "entries" },
          body: { alias_node: "commands" },
          first: { alias_ref: "start" },
          second: { alias_ref: "finish" },
          third: { inline_path: true },
        },
      },
      unit: { token: { kind: "token" } },
      hidden_name: {
        paths: { "": { hidden_path: true } },
      },
    },
  }));
  const result = compile(
    `
      token IDENT = /[a-z]+/ ;
      skip WS = /[ \\t\\r\\n]+/ ;
      module = name:IDENT hidden_name words:list body:("do"+) flags mark unit
               first:answer number second:answer third:answer ;
      answer = "yes" ;
      number = "" ;
      hidden_name = "(" "fn" IDENT ")" ;
      list = "as"+ ;
      flags = "var"+ ;
      mark = "on" ;
      unit = "x" "y" ;
    `,
    { name: "tiny", targets: ["tree-sitter"], metadata },
  );
  assert(result.bundle);

  await withTreeSitter(result.bundle, async (directory) => {
    await Deno.writeTextFile(
      `${directory}/sample.tiny`,
      "name(fn other) as do var on xy yes yes yes",
    );
    const parsed = await runTreeSitter(directory, ["parse", "sample.tiny"]);
    assertIncludes(parsed, "(source_file");
    assertNotIncludes(parsed, "ERROR");
    const captures = await runTreeSitter(directory, [
      "query",
      "queries/generated-highlights.scm",
      "sample.tiny",
    ]);
    assertEquals(captures.match(/ - keyword,/g)?.length, 8);
    assertEquals(captures.match(/ - constant,/g)?.length, 1);
  });
});

Deno.test("nullable Tree-sitter rules keep fields, aliases and captures on populated input", async () => {
  const result = compile(
    `
      module = groups:group* ;
      group = "[" body:items "]" ;
      items = prefix:"!"? values:item* ;
      item = "x" ;
    `,
    {
      name: "nullable",
      targets: ["tree-sitter"],
      metadata: {
        rules: { items: { paths: { values: { alias_node: "entries" } } } },
        queries: {
          highlights: { entries: [{ node: "item", capture: "variable" }] },
        },
      },
    },
  );
  assert(result.bundle);
  await withTreeSitter(result.bundle, async (directory) => {
    await Deno.writeTextFile(`${directory}/empty.txt`, "");
    await Deno.writeTextFile(`${directory}/full.txt`, "[][!][x][!xx]");
    const empty = await runTreeSitter(directory, ["parse", "empty.txt"]);
    assertIncludes(empty, "(source_file");
    assertNotIncludes(empty, "(module");
    const full = await runTreeSitter(directory, ["parse", "full.txt"]);
    assertIncludes(full, "(module");
    assertEquals(full.match(/groups: \(group /g)?.length, 4);
    assertEquals(full.match(/body: \(items /g)?.length, 3);
    assertEquals(full.match(/values: \(entries /g)?.length, 2);
    const captures = await runTreeSitter(directory, [
      "query",
      "queries/generated-highlights.scm",
      "full.txt",
    ]);
    assertEquals(captures.match(/ - variable,/g)?.length, 3);
  });
});

Deno.test("a nullable recursive source_file consumes delimiters and list elements", async () => {
  const result = compile(
    `
      source_file = ("(" nested:source_file ")" gap tail:list)? ;
      gap = "" ;
      list = piece % separator ;
      piece = "x"? ;
      separator = ","? ;
    `,
    { name: "recursive", targets: ["tree-sitter"] },
  );
  assertEquals(result.diagnostics.map((d) => d.code).join(), "EMPTY_ONLY_RULE");
  assert(result.bundle);
  await withTreeSitter(result.bundle, async (directory) => {
    await Deno.writeTextFile(`${directory}/nested.txt`, "(()xx,),x,");
    const tree = await runTreeSitter(directory, ["parse", "nested.txt"]);
    assertIncludes(tree, "nested: (source_file");
    assertEquals(tree.match(/tail: \(list /g)?.length, 2);
    assertEquals(tree.match(/\(piece /g)?.length, 3);
    assertEquals(tree.match(/\(separator /g)?.length, 3);
    const captures = await runTreeSitter(directory, [
      "query",
      "queries/generated-highlights.scm",
      "nested.txt",
    ]);
    assertEquals(captures.match(/ - keyword,/g)?.length, 3);
  });
});

Deno.test("recursive Tree-sitter extras preserve required children and captures", async () => {
  const result = compile(
    String.raw`token TEXT = /[b-y]+/ ;
     skip _line_comment = /#[^\n]*/ ;
     _module = "a" required:comment "z" ;
     comment = "[" (TEXT | child:comment) "]" ;`,
    {
      name: "nested",
      targets: ["tree-sitter"],
      metadata: {
        extras: [{ kind: "rule", name: "comment" }],
        rules: {
          comment: { paths: { child: { alias_ref: "nested_comment" } } },
        },
      },
    },
  );
  assert(result.bundle, JSON.stringify(result.diagnostics));
  await withTreeSitter(result.bundle, async (directory) => {
    await Deno.writeTextFile(`${directory}/nested.txt`, "a[[[x]]]z");
    const tree = await runTreeSitter(directory, ["parse", "nested.txt"]);
    assertIncludes(tree, "required: (comment [0, 1] - [0, 8]");
    assertIncludes(tree, "child: (nested_comment [0, 2] - [0, 7]");
    assertIncludes(tree, "child: (nested_comment [0, 3] - [0, 6]");
    const captures = await runTreeSitter(directory, [
      "query",
      "queries/generated-highlights.scm",
      "nested.txt",
    ]);
    assertEquals(captures.match(/ - comment,/g)?.length, 3);
  });
});

Deno.test("Tree-sitter inlines explicit extras and captures implicit ones", async () => {
  const source = `token TEXT = /[b-y]+/ ;
    module = "a" required:comment "z" named:comment ;
    comment = "doc" TEXT ";" ;`;
  const options = { name: "annotated", targets: ["tree-sitter"] } as const;
  const extras = [{ kind: "rule" as const, name: "comment" }];
  const module = { paths: { named: { alias_ref: "named_doc" } } };
  const inline = compile(source, {
    ...options,
    metadata: { extras, inline: ["comment"], rules: { module } },
  });
  const hidden = compile(source, {
    ...options,
    metadata: {
      extras,
      rules: { module, comment: { paths: { "": { hidden_path: true } } } },
    },
  });
  assert(inline.bundle && hidden.bundle);
  for (const path of ["grammar.js", "queries/generated-highlights.scm"]) {
    assertEquals(
      generatedText(inline.bundle.files, path),
      generatedText(hidden.bundle.files, path),
    );
  }
  await withTreeSitter(inline.bundle, async (directory) => {
    await Deno.writeTextFile(`${directory}/doc.txt`, "docx;adocy;zdocx;");
    const tree = await runTreeSitter(directory, ["parse", "doc.txt"]);
    assertIncludes(tree, "(comment [0, 0] - [0, 5]");
    assertIncludes(tree, "required: (TEXT [0, 9] - [0, 10]");
    assertIncludes(tree, "named: (named_doc [0, 12] - [0, 17]");
    const captures = await runTreeSitter(directory, [
      "query",
      "queries/generated-highlights.scm",
      "doc.txt",
    ]);
    assertEquals(captures.match(/ - comment,/g)?.length, 2);
    assertEquals(captures.match(/ - keyword,/g)?.length, 5);
  });
});

Deno.test("generated Tree-sitter scanner enforces contextual guards", async () => {
  const result = compile(
    `
      token IDENT = /[A-Za-z_][A-Za-z0-9_]*/ ;
      skip WS = /[ \\t\\r\\n]+/ ;
      contextual APPLICATION_SPACE =
        /[ \\t]+(?=[A-Za-z_])(?!(if|in)\\b)/ ;
      contextual TYPE_APPLICATION_SPACE =
        /[ \\t]+(?=[A-Za-z_#&]|\\(|\\[)/ ;
      contextual TERMINATOR_SPACE =
        /[ \\t]+(?=$|[\\r\\n;}])/ ;

      document = application_case | type_case | terminator_case ;
      application_case = "app:" first:application "if" second:application ;
      application = head:IDENT (APPLICATION_SPACE arguments:IDENT)* ;
      type_case =
        "type:" constructor:IDENT TYPE_APPLICATION_SPACE argument:IDENT ;
      terminator_case = "end:" value:IDENT TERMINATOR_SPACE ;
    `,
    { name: "guarded", targets: ["tree-sitter"] },
  );
  assertEquals(result.diagnostics.length, 0);
  assert(result.bundle);

  await withTreeSitter(result.bundle, async (directory) => {
    await Deno.writeTextFile(
      `${directory}/application.guarded`,
      "app:f x if y z",
    );
    await Deno.writeTextFile(
      `${directory}/type.guarded`,
      "type:Option Value",
    );
    await Deno.writeTextFile(
      `${directory}/terminator.guarded`,
      "end:value   ",
    );
    const parsed = await runTreeSitter(directory, [
      "parse",
      "application.guarded",
      "type.guarded",
      "terminator.guarded",
    ]);
    assertNotIncludes(parsed, "ERROR");
  });
});

Deno.test("generated Tree-sitter scanner resolves guarded alternatives together", async () => {
  const result = compile(
    `
      token IDENT = /[a-z]+/ ;
      skip WS = /[ \\t\\r\\n]+/ ;
      contextual LONG priority 2 = /[ \\t]+(?=ab)/ ;
      contextual SHORT priority 1 = /[ \\t]+(?=a)/ ;
      module = "value:" (LONG | SHORT) IDENT ;
      source_file = module ;
    `,
    { name: "alternatives", targets: ["tree-sitter"], rootRule: "source_file" },
  );
  assertEquals(result.diagnostics.length, 0);
  assert(result.bundle);
  const grammar = generatedText(result.bundle.files, "grammar.js");
  assertEquals(grammar.split("source_file: $ =>").length, 2);
  assertIncludes(grammar, "source_file: $ => $.module");

  await withTreeSitter(result.bundle, async (directory) => {
    await Deno.writeTextFile(`${directory}/sample.alt`, "value: ax");
    const parsed = await runTreeSitter(directory, ["parse", "sample.alt"]);
    assertIncludes(parsed, "(source_file ");
    assertIncludes(parsed, "(SHORT ");
    assertNotIncludes(parsed, "ERROR");
  });
});

async function withTreeSitter(
  bundle: GeneratedBundle,
  verify: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await Deno.makeTempDir();
  try {
    await applyBundle(bundle, { root: directory });
    await runTreeSitter(directory, ["generate"]);
    await runTreeSitter(directory, ["build"]);
    await verify(directory);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function runTreeSitter(
  directory: string,
  args: string[],
): Promise<string> {
  const command = new Deno.Command("tree-sitter", {
    args,
    cwd: directory,
    stdout: "piped",
    stderr: "piped",
    env: {
      HOME: `${directory}/home`,
      XDG_CACHE_HOME: `${directory}/cache`,
    },
  });
  const output = await command.output();
  const stdout = new TextDecoder().decode(output.stdout);
  const stderr = new TextDecoder().decode(output.stderr);
  assert(output.success, `${args.join(" ")} failed:\n${stderr}`);
  assertNotIncludes(stderr, "Error");
  return stdout;
}

Deno.test("Tree-sitter capture metadata flattens deep and wide queries in source order", () => {
  const count = 150_000;
  const depth = 9_000;
  const patterns = JSON.stringify(Array(count).fill("(id) @variable"));
  const nested = '{"entries":'.repeat(depth) +
    '{"patterns":["(name) @type"],"entries":[{"node":"id","capture":"@property"}]}' +
    "}".repeat(depth);
  const input = `{"queries":{"highlights":{
    "patterns":${patterns},"entries":${nested},
    "defaults":{"ignore":[{"parent":"root","node":"id"}]}
  }}}`;
  const highlights = parseMetadata(input).queries?.highlights;
  assert(highlights);
  assertEquals(highlights.defaults?.ignore?.[0].node, "id");
  const { entries } = highlights;
  assertEquals(entries.length, count + 2);
  assertEquals(
    JSON.stringify(entries.slice(-3)),
    JSON.stringify([
      { pattern: "(id) @variable" },
      { pattern: "(name) @type" },
      { node: "id", capture: "property" },
    ]),
  );
});

Deno.test("Tree-sitter capture errors identify the invalid selector or nested entry", () => {
  for (
    const [highlights, path] of [
      [{
        defaults: { ignore: [{ node: "id", literal: "let", parent: "root" }] },
      }, "defaults.ignore[0]"],
      [
        { defaults: { ignore: [{ literal: "let" }] } },
        "defaults.ignore[0].parent",
      ],
      [{ entries: { entries: { defaults: {} } } }, "entries.entries"],
      [{ entries: { patterns: ["ok", 0] } }, "entries.patterns[1]"],
    ] as const
  ) {
    try {
      parseMetadata(JSON.stringify({ queries: { highlights } }));
      throw new Error("expected invalid metadata");
    } catch (error) {
      assert(error instanceof BabaError);
      assertEquals(error.code, "METADATA_SHAPE_ERROR");
      assertEquals(error.path, "metadata.queries.highlights." + path);
    }
  }
});

function generatedText(
  files: readonly {
    readonly path: string;
    readonly content: string | Uint8Array;
  }[],
  path: string,
): string {
  const file = files.find((candidate) => candidate.path === path);
  assert(file, `Expected generated file '${path}'.`);
  assert(typeof file.content === "string", `Expected '${path}' to be text.`);
  return file.content;
}
