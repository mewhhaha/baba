import {
  analyzeGrammar,
  assert,
  assertEquals,
  assertThrowsIncludes,
  parseGrammar,
  parseMetadata,
  validateGrammar,
} from "./helpers.ts";

Deno.test("metadata rejects external scanner declarations", () => {
  assertThrowsIncludes(
    () => parseMetadata('{"version":2,"externals":["INDENT"]}'),
    "Unknown metadata key 'externals'",
  );
});

Deno.test("metadata rejects retired LR conflict policy", () => {
  assertThrowsIncludes(
    () => parseMetadata('{"version":2,"parser":{"conflicts":[]}}'),
    "Unknown metadata key 'parser'",
  );
});

Deno.test("grammar diagnostics are stable and keep related spans", () => {
  const source = `
    grammar Bad
    token Ident = /[a-z]+/ ;
    token Ident = /[A-Z]+/ ;
    mode String {
      token Text push Missing = /x+/ ;
    }
    start = known MissingToken ;
    known = Ident ;
    orphan = "x" ;
  `;
  const parsed = parseGrammar(source);
  assertEquals(parsed.diagnostics.length, 0);
  assert(parsed.grammar);

  const analyzed = analyzeGrammar(parsed.grammar);
  const diagnostics = analyzed.diagnostics.map((diagnostic) => {
    assert(diagnostic.span);
    let related = 0;
    if (diagnostic.related !== undefined) {
      related = diagnostic.related.length;
    }
    return {
      code: diagnostic.code,
      line: diagnostic.span.line,
      column: diagnostic.span.column,
      related,
    };
  });
  assertEquals(
    JSON.stringify(diagnostics, null, 2),
    `[
  {
    "code": "GRAMMAR_DUPLICATE_TOKEN",
    "line": 4,
    "column": 5,
    "related": 1
  },
  {
    "code": "GRAMMAR_UNKNOWN_MODE",
    "line": 6,
    "column": 18,
    "related": 0
  },
  {
    "code": "GRAMMAR_UNKNOWN_REFERENCE",
    "line": 8,
    "column": 19,
    "related": 0
  },
  {
    "code": "GRAMMAR_UNREACHABLE_RULE",
    "line": 10,
    "column": 5,
    "related": 0
  },
  {
    "code": "GRAMMAR_UNUSED_TOKEN",
    "line": 6,
    "column": 7,
    "related": 0
  }
]`,
  );
});

Deno.test("grammar diagnostics reject invalid ast and recovery metadata", () => {
  const source = `
    grammar BadMetadata
    token Ident = /[a-z]+/ ;
    start = stmt expr ;
    stmt sync = start ;
    stmt = name:Ident -> Name(name, missing, text, text) ;
    expr = atom {
      infix left 10 "+"
      infix left 10 "+"
    }
    atom = Ident ;
  `;
  const parsed = parseGrammar(source);
  assertEquals(parsed.diagnostics.length, 0);
  assert(parsed.grammar);

  const analyzed = analyzeGrammar(parsed.grammar);
  const diagnostics = analyzed.diagnostics.map((diagnostic) => {
    let related = 0;
    if (diagnostic.related !== undefined) {
      related = diagnostic.related.length;
    }
    return {
      code: diagnostic.code,
      related,
    };
  });
  assertEquals(
    JSON.stringify(diagnostics, null, 2),
    `[
  {
    "code": "GRAMMAR_INVALID_SYNC_REFERENCE",
    "related": 0
  },
  {
    "code": "GRAMMAR_INVALID_CONSTRUCTOR_FIELD",
    "related": 0
  },
  {
    "code": "GRAMMAR_DUPLICATE_CONSTRUCTOR_FIELD",
    "related": 1
  },
  {
    "code": "GRAMMAR_DUPLICATE_PRECEDENCE",
    "related": 1
  }
]`,
  );
});

Deno.test("grammar diagnostics classify token pattern conflicts", () => {
  const source = `
    grammar TokenProblems
    token Word = /[a-z]+/ ;
    token Let = "let" ;
    token Bad = /\\d+/ ;
    start = Word Let Bad ;
  `;
  const parsed = parseGrammar(source);
  assertEquals(parsed.diagnostics.length, 0);
  assert(parsed.grammar);

  const analyzed = analyzeGrammar(parsed.grammar);
  const diagnostics = analyzed.diagnostics.map((diagnostic) => {
    let related = 0;
    if (diagnostic.related !== undefined) {
      related = diagnostic.related.length;
    }
    return {
      code: diagnostic.code,
      line: diagnostic.span?.line,
      related,
    };
  });
  assertEquals(
    JSON.stringify(diagnostics, null, 2),
    `[
  {
    "code": "GRAMMAR_INVALID_TOKEN_PATTERN",
    "line": 5,
    "related": 0
  },
  {
    "code": "GRAMMAR_TOKEN_OVERLAP",
    "line": 4,
    "related": 1
  },
  {
    "code": "GRAMMAR_TOKEN_SHADOWED",
    "line": 4,
    "related": 1
  }
]`,
  );
});

Deno.test("grammar diagnostics reject pratt atom left recursion", () => {
  const source = `
    grammar PrattBad
    token Ident = /[a-z]+/ ;
    expr = atom {
      infix left 10 "."
    }
    atom = expr "." Ident -> Member(expr, Ident) | Ident ;
  `;
  const parsed = parseGrammar(source);
  assertEquals(parsed.diagnostics.length, 0);
  assert(parsed.grammar);

  const analyzed = analyzeGrammar(parsed.grammar);
  const diagnostics = analyzed.diagnostics.map((diagnostic) => {
    let related = 0;
    if (diagnostic.related !== undefined) {
      related = diagnostic.related.length;
    }
    return {
      code: diagnostic.code,
      line: diagnostic.span?.line,
      related,
    };
  });
  assertEquals(
    JSON.stringify(diagnostics, null, 2),
    `[
  {
    "code": "EXPR_LEFT_RECURSION",
    "line": 4,
    "related": 2
  }
]`,
  );
});

Deno.test("shared grammar diagnostics describe the restriction for both targets", async () => {
  for (const name of ["core", "modes-layout-modules"]) {
    const source = await Deno.readTextFile(
      `fixtures/grammar/valid/${name}.grammar`,
    );
    const diagnostics = validateGrammar(source, { targets: ["tree-sitter"] });
    assert(diagnostics.some((d) => d.code.startsWith("GRAMMAR_UNSUPPORTED_")));
    assert(diagnostics.every((d) => !d.message.includes("Wasm")));
    assertEquals(
      JSON.stringify(diagnostics),
      JSON.stringify(validateGrammar(source, { targets: ["wasm"] })),
    );
  }
});

Deno.test("deep Pratt atom aliases preserve the Wasm eligibility diagnostic", () => {
  const rules = ['expr = r0 { infix left 10 "+" } ;'];
  for (let i = 0; i < 9_000; i++) rules.push(`r${i} = r${i + 1} ;`);
  rules.push('r9000 = "x" ;');
  const diagnostics = validateGrammar(rules.join("\n"));
  assertEquals(diagnostics.length, 1);
  assertEquals(diagnostics[0].code, "GRAMMAR_UNSUPPORTED_EXPRESSION_ISLAND");
});
