import type { BabaMetadata } from "../src/mod.ts";
import {
  assert,
  assertEquals,
  assertIncludes,
  compile,
  validateGrammar,
} from "./helpers.ts";

Deno.test("Tree-sitter resolves nested field selectors and preserves diagnostic paths", () => {
  const source = `
    token IDENT = /[a-z]+/ ;
    module = "(" (entry:(left:IDENT | right:IDENT) % ",")? ")" ;
  `;
  const paths = {
    left: { alias_ref: "binding" },
    right: { alias_ref: "value" },
    entry: { alias_node: "selection" },
  };
  const result = compile(source, {
    targets: ["tree-sitter"],
    metadata: { rules: { module: { paths } } },
  });
  const grammar = result.bundle?.files.find((file) =>
    file.path === "grammar.js"
  )?.content;
  assert(typeof grammar === "string");
  assertIncludes(grammar, 'optional(field("entry", $.selection))');
  const choice =
    'choice(field("left", alias($.IDENT, $.binding)), field("right", alias($.IDENT, $.value)))';
  assertIncludes(
    grammar,
    `selection: $ => seq(${choice}, repeat(seq(",", ${choice})))`,
  );

  const invalid = compile(source, {
    targets: ["tree-sitter"],
    metadata: {
      rules: { module: { paths: { right: { alias_node: "invalid" } } } },
    },
  });
  assertEquals(invalid.diagnostics[0].code, "METADATA_PATH_TARGET_MISMATCH");
  assertEquals(
    invalid.diagnostics[0].path,
    "metadata.rules.module.paths.1.0.0.0.1.0.alias_node",
  );

  const ambiguous = compile('module = choice:"yes" | choice:"no" ;', {
    targets: ["tree-sitter"],
    metadata: {
      rules: { module: { paths: { choice: { alias_node: "answer" } } } },
    },
  });
  assertEquals(
    ambiguous.diagnostics[0].code,
    "METADATA_AMBIGUOUS_FIELD_SELECTOR",
  );
  assertEquals(
    ambiguous.diagnostics[0].path,
    "metadata.rules.module.paths.choice",
  );
});

Deno.test("Tree-sitter shares nested list items without expanding every combination", () => {
  let direct = '"x"';
  let grouped = "value:ID";
  for (let depth = 1; depth <= 64; depth++) {
    direct = `(${direct} % "${depth}")`;
    grouped = `("[" ${grouped} "]") % ","`;
    if (depth !== 12 && depth !== 64) continue;
    const source = `token ID = /[a-z]/ ;
      module = codes ":" ${grouped} ;
      codes = ${direct} ;`;
    const { bundle } = compile(source, {
      targets: ["tree-sitter"],
      metadata: { rules: { codes: { token: { kind: "token" } } } },
    });
    const grammar = bundle?.files.find((f) => f.path === "grammar.js")?.content;
    assert(typeof grammar === "string");
    assert(grammar.length < source.length * 8);
    assertIncludes(grammar, 'field("value", $.ID)');
    assertIncludes(grammar, 'codes: $ => token(seq("x", repeat(seq(choice(');
  }
});

Deno.test("Tree-sitter processes long inline paths without recursive rendering", () => {
  const chain = Array.from({ length: 5_000 }, (_, i) => `r${i}`);
  const source = chain.map((name, i) => `${name} = r${i + 1};`).join("\n");
  const rules = Object.fromEntries(chain.map((name) => [
    name,
    { paths: { "": { inline_path: true } } },
  ]));
  const result = compile(source + '\nr5000 = "x";', {
    targets: ["tree-sitter"],
    metadata: { rules },
  });
  assertEquals(result.diagnostics.length, 0);
  const grammar = result.bundle?.files[0].content;
  assert(typeof grammar === "string");
  assertIncludes(grammar, 'r0: $ => "x"');
});

Deno.test("Tree-sitter bounds duplicated inline and lexical expressions", () => {
  const chain = Array.from({ length: 20 }, (_, i) => `r${i}`);
  const source = chain.map((name, i) => `${name} = a:r${i + 1} b:r${i + 1};`)
    .join("\n");
  const paths = { a: { inline_path: true }, b: { hidden_path: true } };
  const rules = Object.fromEntries(chain.map((name) => [name, { paths }]));
  const token = { kind: "token" } as const;
  let repeated = '"x"';
  let grouped = '"x"';
  for (const _ of chain) {
    repeated = `(${repeated})* % ","`;
    grouped = `("[" ${grouped} "]") % ","`;
  }
  const targets = ["tree-sitter"] as const;
  const metadata = { rules: { codes: { token } } };
  const compact = compile(`codes = ${repeated};`, { targets, metadata });
  const grammar = compact.bundle?.files[0].content;
  assert(typeof grammar === "string" && grammar.length < 1_500);
  for (
    const [input, meta] of [
      [source + '\nr20 = "x";', { rules }],
      [`codes = ${grouped};`, metadata],
    ] as const
  ) {
    const options = { targets, metadata: meta };
    const { diagnostics, bundle } = compile(input, options);
    assertEquals(bundle, undefined);
    assertEquals(diagnostics[0].code, "TREE_SITTER_EXPANSION_LIMIT");
    assertEquals(diagnostics[0].backend, "tree-sitter");
    assert(diagnostics[0].span);
    assertEquals(
      JSON.stringify(validateGrammar(input, options)),
      JSON.stringify(diagnostics),
    );
  }
});

Deno.test("Tree-sitter reports recursive inlining at the original reference", () => {
  const result = compile('module = a ; a = one:b | "x" ; b = two:a | "y" ;', {
    targets: ["tree-sitter"],
    metadata: {
      rules: {
        a: { paths: { one: { inline_path: true } } },
        b: { paths: { two: { inline_path: true } } },
      },
    },
  });
  assertEquals(result.diagnostics[0].code, "METADATA_RECURSIVE_INLINE");
  assertEquals(
    result.diagnostics[0].message,
    "Rule 'a' cannot inline recursive rule 'b'.",
  );
});

Deno.test("Tree-sitter preserves literal wrappers, scoped suppression and capture order", () => {
  const source = `
    token IDENT = /[a-z]+/ ;
    skip LINE_COMMENT = /[ _]+/ ;
    token INT_STRING = /[0-9]+/ ;
    module = function_decl | type_name | operator | if_word | kw | duplicate ;
    function_decl = "fn" name:IDENT "(" (binding:IDENT % ",")? ")" "=" callee:IDENT "@" member:IDENT INT_STRING
                  | "fn" name:IDENT ";" ;
    type_name = "class" name:IDENT ;
    operator = "+" | "-" | mark:"*" ;
    if_word = "if" ;
    kw = "if" ;
    duplicate = "fn" ;
  `;
  const entries = [
    { pattern: "; hand-written" },
    { literal: "if", capture: "conditional" },
    { literal: "fn", capture: "fn.explicit" },
    {
      node: "IDENT",
      parent: "function_decl",
      field: "name",
      capture: "method",
    },
  ];
  const suppress = [
    { literal: "@" },
    { parent: "function_decl", node: "IDENT", field: "member" },
    { parent: "type_name", node: "IDENT" },
    { literal: "class", parent: "type_name" },
  ];
  const common = `; hand-written
(kw) @conditional
"fn" @fn.explicit
(function_decl name: (IDENT) @method)
"(" @punctuation.bracket
")" @punctuation.bracket
"," @punctuation.delimiter
";" @punctuation.delimiter
"=" @operator
`;
  const rich = `(type_name) @type
(LINE_COMMENT) @comment
(INT_STRING) @string
(function_decl binding: (IDENT) @variable)
(function_decl callee: (IDENT) @function.call)
`;
  for (
    const [mode, tail] of [["rich", rich], [
      "minimal",
      '"class" @keyword\n',
    ]] as const
  ) {
    const highlights = { entries, defaults: { mode, suppress } };
    const result = compile(source, {
      targets: ["tree-sitter"],
      metadata: { queries: { highlights } },
    });
    const output = result.bundle?.files.find((file) =>
      file.path === "queries/generated-highlights.scm"
    );
    assertEquals(output?.content, common + tail);
  }
});

Deno.test("Tree-sitter contextual guards check interleaved ranges and inclusive ends", () => {
  const disjoint = compile(
    "contextual SPACE = /[aceg]+(?=[bdfh])/ ; module = SPACE ;",
    { targets: ["tree-sitter"] },
  );
  assert(disjoint.bundle?.files.some((file) => file.path === "src/scanner.c"));
  const overlap = compile(
    "contextual SPACE = /[aceg]+(?=[bdfg])/ ; module = SPACE ;",
    { targets: ["tree-sitter"] },
  );
  assertEquals(
    overlap.diagnostics[0].code,
    "TREE_SITTER_UNSUPPORTED_CONTEXTUAL_GUARD",
  );
});

Deno.test("Tree-sitter includes metadata-only word, extras and their dependencies", () => {
  const source = String.raw`
    skip gap = /[ ]+/ ;
    token identifier = /[a-z]+/ ;
    token doc_comment = /#[^\n]*/ ;
    token BODY = /[^*]+/ ;
    contextual annotation = /![a-z]+(?=;)/ ;
    module = "let" ";" "end" ;
    block_comment = "/*" empty body "*/" ;
    body = BODY ;
    empty = "" ;
  `;
  const metadata: BabaMetadata = {
    word: "identifier",
    extras: ["doc_comment", "block_comment", "annotation", "gap"].map(
      (name) => ({ kind: "rule", name }),
    ),
  };
  const result = compile(source, {
    targets: ["wasm", "tree-sitter"],
    metadata,
  });
  assert(result.bundle, JSON.stringify(result.diagnostics));
  const files = new Map(
    result.bundle.files.map((file) => [file.path, file.content]),
  );
  const grammar = files.get("grammar.js");
  const highlights = files.get("queries/generated-highlights.scm");
  assert(typeof grammar === "string" && typeof highlights === "string");
  assertIncludes(grammar, "gap: $ => /[ ]+/");
  assertIncludes(grammar, "identifier: $ => token(/[a-z]+/)");
  assertIncludes(grammar, String.raw`doc_comment: $ => token(/#[^\n]*/)`);
  assertIncludes(grammar, 'block_comment: $ => seq("/*", $.body, "*/")');
  assertIncludes(grammar, "body: $ => $.BODY");
  assertIncludes(grammar, "BODY: $ => token(/[^*]+/)");
  assertIncludes(highlights, "(block_comment) @comment");
  assertIncludes(highlights, "(doc_comment) @comment");
  assert(files.has("src/scanner.c"));
  for (const targets of [["wasm"], ["tree-sitter"]] as const) {
    const single = compile(source, { metadata, targets });
    const query = single.bundle?.files.find((file) =>
      file.path === "queries/generated-highlights.scm"
    );
    assertEquals(query?.content, highlights);
  }
  const wasm = compile(source).bundle?.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(wasm);
  assertEquals(
    JSON.stringify(files.get(wasm.path)),
    JSON.stringify(wasm.content),
  );
});

Deno.test("Tree-sitter diagnoses invalid metadata-only references at their paths", () => {
  const source = 'module = "x" ; empty = "" ; cycle = cycle ; spare = "s" ;';
  const targets = ["tree-sitter"] as const;
  const [word] = validateGrammar(source, {
    targets,
    metadata: { word: "missing" },
  });
  assertEquals(word.code, "METADATA_UNKNOWN_REFERENCE");
  assertEquals(word.path, "metadata.word");
  for (
    const [metadata, path] of [
      [{ supertypes: ["spare"] }, "metadata.supertypes[0]"],
      [{ inline: ["spare"] }, "metadata.inline[0]"],
      [{ conflicts: [["module", "spare"]] }, "metadata.conflicts[0][1]"],
      [{ rules: { spare: {} } }, "metadata.rules.spare"],
    ] satisfies [BabaMetadata, string][]
  ) {
    const [diagnostic] = validateGrammar(source, { targets, metadata });
    assertEquals(diagnostic.code, "METADATA_UNREACHABLE_RULE");
    assertEquals(diagnostic.path, path);
  }
  for (
    const [name, code] of [
      ["missing", "METADATA_UNKNOWN_REFERENCE"],
      ["module", "METADATA_INVALID_EXTRA"],
      ["empty", "METADATA_INVALID_EXTRA"],
      ["cycle", "NONPRODUCTIVE_RULE"],
    ]
  ) {
    const [diagnostic] = validateGrammar(source, {
      targets,
      metadata: {
        extras: [{ kind: "regex", value: " +" }, { kind: "rule", name }],
      },
    });
    assertEquals(diagnostic.code, code);
    assertEquals(diagnostic.path, "metadata.extras[1].name");
  }
});
