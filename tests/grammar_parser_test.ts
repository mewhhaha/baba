import {
  assert,
  assertEquals,
  assertIncludes,
  formatDiagnostic,
  parseGrammar,
  validateGrammar,
} from "./helpers.ts";
import type { Diagnostic, GrammarDocument } from "./helpers.ts";

Deno.test("grammar syntax errors bound excerpts and keep the first omitted span", () => {
  const exact = validateGrammar("@".repeat(1024));
  assertEquals(exact.length, 1024);
  assertEquals(exact[1023].code, "GRAMMAR_PARSE_ERROR");

  const source = "@".repeat(32768);
  const errors = validateGrammar(source);
  assertEquals(errors.length, 1025);
  assertEquals(errors[0].sourceLine, source);
  assertEquals(errors[1023].span?.start, 1023);
  assertEquals(errors[1024].code, "GRAMMAR_DIAGNOSTIC_LIMIT_REACHED");
  assertEquals(errors[1024].span?.start, 1024);
  assert(JSON.stringify(errors).length < 320000);

  const mixed = parseGrammar("@".repeat(1023) + "\n = ;\n = ;");
  assert(!mixed.grammar);
  assertEquals(mixed.diagnostics.length, 1025);
  assertEquals(mixed.diagnostics[1024].span?.line, 3);
  const [unclosed] = validateGrammar('"a\n' + "x".repeat(65536));
  assertEquals(unclosed.sourceLine, '"a');
  assertEquals(formatDiagnostic(unclosed).split("\n").at(-1), "^^");
});

Deno.test("grammar parser accepts the task syntax example", async () => {
  const source = await Deno.readTextFile(
    "fixtures/grammar/valid/core.grammar",
  );
  const result = parseGrammar(source);

  assertEquals(result.diagnostics.length, 0);
  assert(result.grammar);
  assertEquals(result.grammar.name, "Core");

  const declarations = result.grammar.declarations;
  assertEquals(declarations.length, 11);
  const skipDecl = declarations.find((declaration) =>
    declaration.kind === "skip"
  );
  assert(skipDecl);
  assert(skipDecl.kind === "skip");
  assertEquals(skipDecl.channel, "trivia");

  const moduleRule = declarations.find((declaration) =>
    declaration.kind === "rule" && declaration.name === "module"
  );
  assert(moduleRule);
  assert(moduleRule.kind === "rule");
  assertEquals(moduleRule.expression.kind, "constructor");
  if (moduleRule.expression.kind === "constructor") {
    assertEquals(moduleRule.expression.name, "Module");
    assertEquals(moduleRule.expression.arguments.join(","), "items");
  }

  const exprRule = declarations.find((declaration) =>
    declaration.kind === "rule" && declaration.name === "expr"
  );
  assert(exprRule);
  assert(exprRule.kind === "rule");
  assertEquals(exprRule.expression.kind, "expressionIsland");
  if (exprRule.expression.kind === "expressionIsland") {
    assertEquals(exprRule.expression.operators.length, 4);
    assertEquals(exprRule.expression.operators[0].kind, "infix");
    assertEquals(exprRule.expression.operators[0].associativity, "left");
    assertEquals(exprRule.expression.operators[1].precedence, 20);
    assertEquals(exprRule.expression.operators[3].kind, "postfix");
  }

  const syncRule = declarations.find((declaration) =>
    declaration.kind === "rule" && declaration.name === "item" &&
    declaration.annotations.length === 1
  );
  assert(syncRule);
  assert(syncRule.kind === "rule");
  assertEquals(syncRule.annotations[0].kind, "sync");
});

Deno.test("grammar parser accepts token priority declarations", () => {
  const result = parseGrammar(`
    grammar Priority
    token A priority 10 = /x/ ;
    token B priority 0 = /x/ ;
    start = A | B ;
  `);

  assertEquals(result.diagnostics.length, 0);
  assert(result.grammar);
  const token = result.grammar.declarations[0];
  assertEquals(token.kind, "token");
  if (token.kind === "token") {
    assertEquals(token.priority, 10);
  }
});

Deno.test("grammar parser covers imports and separated-list expressions", async () => {
  const source = await Deno.readTextFile(
    "fixtures/grammar/valid/lists.grammar",
  );
  const result = parseGrammar(source);

  assertEquals(result.diagnostics.length, 0);
  assert(result.grammar);
  const importDecl = result.grammar.declarations[0];
  assertEquals(importDecl.kind, "import");
  if (importDecl.kind === "import") {
    assertEquals(importDecl.source, "core");
  }

  const listRule = result.grammar.declarations.find((declaration) =>
    declaration.kind === "rule" && declaration.name === "list"
  );
  assert(listRule);
  assert(listRule.kind === "rule");
  assertEquals(listRule.expression.kind, "constructor");
  if (listRule.expression.kind === "constructor") {
    assertEquals(listRule.expression.expression.kind, "field");
    if (listRule.expression.expression.kind === "field") {
      assertEquals(listRule.expression.expression.expression.kind, "separated");
    }
  }
});

Deno.test("grammar parser covers modes, transitions, layout, modules, and extensions", async () => {
  const source = await Deno.readTextFile(
    "fixtures/grammar/valid/modes-layout-modules.grammar",
  );
  const result = parseGrammar(source);

  assertEquals(result.diagnostics.length, 0);
  assert(result.grammar);

  const moduleDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "module"
  );
  assert(moduleDecl);
  assert(moduleDecl.kind === "module");
  assertEquals(moduleDecl.name, "Core.Syntax");

  const importDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "import"
  );
  assert(importDecl);
  assert(importDecl.kind === "import");
  assertEquals(importDecl.source, "Core.Base");

  const exportDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "export"
  );
  assert(exportDecl);
  assert(exportDecl.kind === "export");
  assertEquals(exportDecl.name, "Core.Syntax.module");

  const modeDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "mode"
  );
  assert(modeDecl);
  assert(modeDecl.kind === "mode");
  assertEquals(modeDecl.name, "String");
  assertEquals(modeDecl.declarations.length, 2);
  assertEquals(modeDecl.declarations[0].mode, "String");
  assert(modeDecl.declarations[0].transition);
  assertEquals(modeDecl.declarations[0].transition.kind, "pop");

  const quoteDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "token" && declaration.name === "Quote"
  );
  assert(quoteDecl);
  assert(quoteDecl.kind === "token");
  assert(quoteDecl.transition);
  assertEquals(quoteDecl.transition.kind, "push");
  if (quoteDecl.transition.kind === "push") {
    assertEquals(quoteDecl.transition.mode, "String");
  }

  const identDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "token" && declaration.name === "Ident"
  );
  assert(identDecl);
  assert(identDecl.kind === "token");
  assertEquals(identDecl.mode, "default");

  const layoutDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "layout"
  );
  assert(layoutDecl);
  assert(layoutDecl.kind === "layout");
  assertEquals(layoutDecl.name, "indent");
  assertEquals(layoutDecl.expression.kind, "choice");

  const extensionDecl = result.grammar.declarations.find((declaration) =>
    declaration.kind === "extend"
  );
  assert(extensionDecl);
  assert(extensionDecl.kind === "extend");
  assertEquals(extensionDecl.target, "item");
  assertEquals(extensionDecl.expression.kind, "constructor");
});

Deno.test("grammar parser reports multiple syntax diagnostics with spans", async () => {
  const source = await Deno.readTextFile(
    "fixtures/grammar/invalid/broken.grammar",
  );
  const result = parseGrammar(source);

  assert(result.grammar);
  assert(result.diagnostics.length >= 3);
  for (const diagnostic of result.diagnostics) {
    assertEquals(diagnostic.code, "GRAMMAR_PARSE_ERROR");
    assert(diagnostic.span);
    assert(diagnostic.sourceLine);
  }
  assertIncludes(
    result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
    "Expected '='.",
  );
  assertIncludes(
    result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
    "Unexpected character '@'.",
  );
  assert(
    result.grammar.declarations.some((declaration) =>
      declaration.kind === "rule" && declaration.name === "rule"
    ),
    "Expected parser to recover and parse the valid rule after earlier errors.",
  );
});

Deno.test("grammar fixture snapshots stay stable without source spans", async () => {
  const validFixtures = [
    "fixtures/grammar/valid/core.grammar",
    "fixtures/grammar/valid/lists.grammar",
    "fixtures/grammar/valid/modes-layout-modules.grammar",
  ];
  const validSnapshots: Record<string, unknown> = {};
  for (const path of validFixtures) {
    const result = parseGrammar(await Deno.readTextFile(path));
    assertEquals(result.diagnostics.length, 0);
    assert(result.grammar);
    validSnapshots[path] = normalizeGrammar(result.grammar);
  }
  assertEquals(
    JSON.stringify(validSnapshots, null, 2),
    `{
  "fixtures/grammar/valid/core.grammar": {
    "name": "Core",
    "declarations": [
      {
        "kind": "token",
        "name": "Ident",
        "pattern": {
          "kind": "regex",
          "pattern": "[_\\\\p{L}][_\\\\p{L}\\\\p{N}]*"
        }
      },
      {
        "kind": "token",
        "name": "Int",
        "pattern": {
          "kind": "regex",
          "pattern": "[0-9]+"
        }
      },
      {
        "kind": "skip",
        "name": "Space",
        "pattern": {
          "kind": "regex",
          "pattern": "[ \\\\t\\\\r\\\\n]+"
        },
        "channel": "trivia"
      },
      {
        "kind": "contextual",
        "name": "Async",
        "pattern": {
          "kind": "literal",
          "value": "async"
        }
      },
      {
        "kind": "export",
        "name": "module"
      },
      {
        "kind": "export",
        "name": "expr"
      },
      {
        "kind": "rule",
        "name": "module",
        "annotations": [],
        "expression": {
          "kind": "constructor",
          "expression": {
            "kind": "sequence",
            "items": [
              {
                "kind": "field",
                "name": "items",
                "expression": {
                  "kind": "repeat",
                  "expression": {
                    "kind": "ref",
                    "name": "item"
                  }
                }
              },
              {
                "kind": "ref",
                "name": "EOF"
              }
            ]
          },
          "name": "Module",
          "arguments": [
            "items"
          ]
        }
      },
      {
        "kind": "rule",
        "name": "item",
        "annotations": [
          {
            "kind": "sync",
            "expression": {
              "kind": "choice",
              "options": [
                {
                  "kind": "literal",
                  "value": ";"
                },
                {
                  "kind": "literal",
                  "value": "}"
                },
                {
                  "kind": "ref",
                  "name": "EOF"
                }
              ]
            }
          }
        ],
        "expression": {
          "kind": "sequence",
          "items": []
        }
      },
      {
        "kind": "rule",
        "name": "item",
        "annotations": [],
        "expression": {
          "kind": "choice",
          "options": [
            {
              "kind": "constructor",
              "expression": {
                "kind": "sequence",
                "items": [
                  {
                    "kind": "literal",
                    "value": "let"
                  },
                  {
                    "kind": "field",
                    "name": "name",
                    "expression": {
                      "kind": "ref",
                      "name": "Ident"
                    }
                  },
                  {
                    "kind": "literal",
                    "value": "="
                  },
                  {
                    "kind": "field",
                    "name": "value",
                    "expression": {
                      "kind": "ref",
                      "name": "expr"
                    }
                  },
                  {
                    "kind": "literal",
                    "value": ";"
                  }
                ]
              },
              "name": "Let",
              "arguments": [
                "name",
                "value"
              ]
            },
            {
              "kind": "constructor",
              "expression": {
                "kind": "sequence",
                "items": [
                  {
                    "kind": "optional",
                    "expression": {
                      "kind": "ref",
                      "name": "Async"
                    }
                  },
                  {
                    "kind": "literal",
                    "value": "fn"
                  },
                  {
                    "kind": "field",
                    "name": "name",
                    "expression": {
                      "kind": "ref",
                      "name": "Ident"
                    }
                  },
                  {
                    "kind": "literal",
                    "value": "("
                  },
                  {
                    "kind": "field",
                    "name": "params",
                    "expression": {
                      "kind": "optional",
                      "expression": {
                        "kind": "ref",
                        "name": "param_list"
                      }
                    }
                  },
                  {
                    "kind": "literal",
                    "value": ")"
                  },
                  {
                    "kind": "field",
                    "name": "body",
                    "expression": {
                      "kind": "ref",
                      "name": "block"
                    }
                  }
                ]
              },
              "name": "Fn",
              "arguments": [
                "name",
                "params",
                "body"
              ]
            }
          ]
        }
      },
      {
        "kind": "rule",
        "name": "expr",
        "annotations": [],
        "expression": {
          "kind": "expressionIsland",
          "atom": {
            "kind": "ref",
            "name": "atom"
          },
          "operators": [
            {
              "kind": "infix",
              "precedence": 10,
              "token": {
                "kind": "literal",
                "value": "+"
              },
              "associativity": "left"
            },
            {
              "kind": "infix",
              "precedence": 20,
              "token": {
                "kind": "literal",
                "value": "*"
              },
              "associativity": "left"
            },
            {
              "kind": "prefix",
              "precedence": 30,
              "token": {
                "kind": "literal",
                "value": "-"
              }
            },
            {
              "kind": "postfix",
              "precedence": 40,
              "token": {
                "kind": "literal",
                "value": "?"
              }
            }
          ]
        }
      },
      {
        "kind": "rule",
        "name": "atom",
        "annotations": [],
        "expression": {
          "kind": "choice",
          "options": [
            {
              "kind": "constructor",
              "expression": {
                "kind": "ref",
                "name": "Int"
              },
              "name": "IntLiteral",
              "arguments": [
                "text"
              ]
            },
            {
              "kind": "constructor",
              "expression": {
                "kind": "ref",
                "name": "Ident"
              },
              "name": "Name",
              "arguments": [
                "text"
              ]
            },
            {
              "kind": "sequence",
              "items": [
                {
                  "kind": "literal",
                  "value": "("
                },
                {
                  "kind": "ref",
                  "name": "expr"
                },
                {
                  "kind": "literal",
                  "value": ")"
                }
              ]
            }
          ]
        }
      }
    ]
  },
  "fixtures/grammar/valid/lists.grammar": {
    "name": "Lists",
    "declarations": [
      {
        "kind": "import",
        "source": "core"
      },
      {
        "kind": "token",
        "name": "Ident",
        "pattern": {
          "kind": "regex",
          "pattern": "[A-Za-z_][A-Za-z0-9_]*"
        }
      },
      {
        "kind": "token",
        "name": "Comma",
        "pattern": {
          "kind": "regex",
          "pattern": ","
        }
      },
      {
        "kind": "rule",
        "name": "list",
        "annotations": [],
        "expression": {
          "kind": "constructor",
          "expression": {
            "kind": "field",
            "name": "item",
            "expression": {
              "kind": "separated",
              "item": {
                "kind": "ref",
                "name": "Ident"
              },
              "separator": {
                "kind": "literal",
                "value": ","
              }
            }
          },
          "name": "List",
          "arguments": [
            "item"
          ]
        }
      }
    ]
  },
  "fixtures/grammar/valid/modes-layout-modules.grammar": {
    "name": "FeatureSyntax",
    "declarations": [
      {
        "kind": "module",
        "name": "Core.Syntax"
      },
      {
        "kind": "import",
        "source": "Core.Base"
      },
      {
        "kind": "export",
        "name": "Core.Syntax.module"
      },
      {
        "kind": "mode",
        "name": "String",
        "declarations": [
          {
            "kind": "token",
            "name": "StringText",
            "pattern": {
              "kind": "regex",
              "pattern": "[^\\"]+"
            },
            "mode": "String",
            "transition": {
              "kind": "pop"
            }
          },
          {
            "kind": "token",
            "name": "Escape",
            "pattern": {
              "kind": "regex",
              "pattern": "\\\\\\\\."
            },
            "mode": "String"
          }
        ]
      },
      {
        "kind": "token",
        "name": "Quote",
        "pattern": {
          "kind": "regex",
          "pattern": "\\""
        },
        "transition": {
          "kind": "push",
          "mode": "String"
        }
      },
      {
        "kind": "token",
        "name": "Ident",
        "pattern": {
          "kind": "regex",
          "pattern": "[A-Za-z_][A-Za-z0-9_]*"
        },
        "mode": "default"
      },
      {
        "kind": "skip",
        "name": "Space",
        "pattern": {
          "kind": "regex",
          "pattern": "[ \\\\t\\\\r\\\\n]+"
        },
        "channel": "trivia"
      },
      {
        "kind": "layout",
        "name": "indent",
        "expression": {
          "kind": "choice",
          "options": [
            {
              "kind": "ref",
              "name": "INDENT"
            },
            {
              "kind": "ref",
              "name": "DEDENT"
            },
            {
              "kind": "ref",
              "name": "NEWLINE"
            }
          ]
        }
      },
      {
        "kind": "extend",
        "target": "item",
        "expression": {
          "kind": "constructor",
          "expression": {
            "kind": "sequence",
            "items": [
              {
                "kind": "literal",
                "value": "trace"
              },
              {
                "kind": "field",
                "name": "value",
                "expression": {
                  "kind": "ref",
                  "name": "expr"
                }
              },
              {
                "kind": "literal",
                "value": ";"
              }
            ]
          },
          "name": "Trace",
          "arguments": [
            "value"
          ]
        }
      },
      {
        "kind": "rule",
        "name": "module",
        "annotations": [],
        "expression": {
          "kind": "constructor",
          "expression": {
            "kind": "sequence",
            "items": [
              {
                "kind": "repeat",
                "expression": {
                  "kind": "ref",
                  "name": "item"
                }
              },
              {
                "kind": "ref",
                "name": "EOF"
              }
            ]
          },
          "name": "Module",
          "arguments": [
            "item"
          ]
        }
      },
      {
        "kind": "rule",
        "name": "item",
        "annotations": [],
        "expression": {
          "kind": "ref",
          "name": "Ident"
        }
      },
      {
        "kind": "rule",
        "name": "expr",
        "annotations": [],
        "expression": {
          "kind": "ref",
          "name": "Ident"
        }
      }
    ]
  }
}`,
  );

  const invalid = parseGrammar(
    await Deno.readTextFile("fixtures/grammar/invalid/broken.grammar"),
  );
  assertEquals(
    JSON.stringify(normalizeDiagnostics(invalid.diagnostics), null, 2),
    `[
  {
    "code": "GRAMMAR_PARSE_ERROR",
    "message": "Expected '='.",
    "line": 2,
    "column": 21
  },
  {
    "code": "GRAMMAR_PARSE_ERROR",
    "message": "Expected ';'.",
    "line": 4,
    "column": 1
  },
  {
    "code": "GRAMMAR_PARSE_ERROR",
    "message": "Unexpected character '@'.",
    "line": 5,
    "column": 1
  },
  {
    "code": "GRAMMAR_PARSE_ERROR",
    "message": "Expected expression.",
    "line": 6,
    "column": 9
  }
]`,
  );
});

function normalizeGrammar(grammar: GrammarDocument): unknown {
  const normalized: Record<string, unknown> = {};
  if (grammar.name !== undefined) {
    normalized.name = grammar.name;
  }
  normalized.declarations = stripUnstable(grammar.declarations);
  return normalized;
}

function normalizeDiagnostics(diagnostics: readonly Diagnostic[]): unknown {
  const normalized = diagnostics.map((diagnostic) => {
    const span = diagnostic.span;
    assert(span);
    return {
      code: diagnostic.code,
      message: diagnostic.message,
      line: span.line,
      column: span.column,
    };
  });
  normalized.sort((left, right) => {
    if (left.line !== right.line) {
      return left.line - right.line;
    }
    if (left.column !== right.column) {
      return left.column - right.column;
    }
    return left.message.localeCompare(right.message);
  });
  return normalized;
}

function stripUnstable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUnstable);
  }
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "span" || key === "sourceLine") {
        continue;
      }
      const normalized = stripUnstable(entry);
      if (normalized === undefined) {
        continue;
      }
      output[key] = normalized;
    }
    return output;
  }
  return value;
}

Deno.test("quoted grammar operators stay literal in sequences and fields", () => {
  const { grammar, diagnostics } = parseGrammar(
    'token ID = /[a-z]/; root = ID ":" "+" "*" "?" "%" "{" "infix" ";";',
  );
  assertEquals(diagnostics.length, 0);
  const rule = grammar?.declarations[1];
  assert(rule?.kind === "rule" && rule.expression.kind === "sequence");
  const [id, ...rest] = rule.expression.items;
  assert(id.kind === "ref" && id.name === "ID");
  assertEquals(
    rest.map((part) => {
      assert(part.kind === "literal");
      return part.value;
    }).join(" "),
    ": + * ? % { infix ;",
  );
});

Deno.test("grammar spans count UTF-16 across comments, CRLF and non-BMP text", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const source = ["// 🧭", "token T = /[é🌟]/;", 'root = T "λ🧭" ; 🦆'].join(
      newline,
    );
    const { grammar, diagnostics } = parseGrammar(source);
    assert(grammar);
    const rule = grammar.declarations[1];
    assertEquals(
      source.slice(rule.span.start, rule.span.end),
      'root = T "λ🧭" ;',
    );
    assertEquals(grammar.span.end, source.length);
    assertEquals(diagnostics.length, 1);
    const { message, span, sourceLine } = diagnostics[0];
    assert(span);
    assertEquals(message, "Unexpected character '🦆'.");
    assertEquals(span.line, 3);
    assertEquals(span.column, 'root = T "λ🧭" ; '.length + 1);
    assertEquals(source.slice(span.start, span.end), "🦆");
    assertEquals(sourceLine, 'root = T "λ🧭" ; 🦆');
  }
});

Deno.test("grammar grouping and postfix limits fail with syntax diagnostics", () => {
  const nested = (depth: number) =>
    "m = " + "(".repeat(depth) + '"x"' + ")".repeat(depth) + ";";
  assertEquals(parseGrammar(nested(256)).diagnostics.length, 0);
  const suffix = "?".repeat(512);
  assertEquals(
    parseGrammar(`m = "x"${suffix} "y"${suffix} "z"${suffix};`).diagnostics
      .length,
    0,
  );
  for (
    const source of [
      nested(257),
      'm = "x"' + "?".repeat(1025) + ";",
      `m = (("x"${suffix})${suffix})${suffix};`,
    ]
  ) {
    const { diagnostics } = parseGrammar(source);
    assertEquals(diagnostics.length, 1);
    assertEquals(diagnostics[0].code, "GRAMMAR_PARSE_ERROR");
    assertIncludes(diagnostics[0].message, "nesting");
  }
  assertEquals(parseGrammar('m = "x";').diagnostics.length, 0);
});

Deno.test("grammar values survive Wasm memory growth and reuse", () => {
  const source =
    'import "\uFEFF🧡\\"z\\\\\0";\r\nmode A { token X = /x/; skip Y in B = /y/; }';
  const parsed = parseGrammar(source);
  assertEquals(parsed.diagnostics.length, 0);
  assert(parsed.grammar);
  const [imported, mode] = parsed.grammar.declarations;
  assert(imported.kind === "import" && mode.kind === "mode");
  assertEquals(imported.source, '\uFEFF🧡"z\\\0');
  assertEquals(mode.declarations[0].mode, "A");
  assertEquals(mode.declarations[1].mode, "B");
  assertEquals(mode.span.line, 2);
  assertEquals(mode.span.end, source.length);

  const snapshot = JSON.stringify(parsed);
  const large = parseGrammar('main = "' + "λ".repeat(65_536) + '";');
  assertEquals(large.diagnostics.length, 0);
  assert(parseGrammar("broken = ;").diagnostics.length > 0);
  assertEquals(JSON.stringify(parsed), snapshot);
  assertEquals(JSON.stringify(parseGrammar(source)), snapshot);
});

Deno.test("malformed siblings preserve the enclosing postfix depth", () => {
  const source = 'm = ("x"' + "?".repeat(1024) + " ())?;";
  const { diagnostics } = parseGrammar(source);
  assertEquals(diagnostics.length, 2);
  assertEquals(diagnostics[0].message, "Expected expression.");
  assertIncludes(diagnostics[1].message, "postfix nesting");
  assertEquals(diagnostics[1].span?.start, source.length - 2);
});
