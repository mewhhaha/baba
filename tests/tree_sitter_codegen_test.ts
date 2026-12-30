import { assert, assertEquals, assertIncludes, compile } from "./helpers.ts";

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
