# Grammar

Status: current public grammar guide.

Baba compiles tokens, skips, literals and rules into a Wasm lexer and typed
cursor definitions. Wasm parsing and validation require a
[strict island profile](wasm.md#api) with a repeated, terminated rule. Semantic
analysis, type checking and formatting belong to the caller.

The grammar syntax also includes contextual tokens, lexer modes, layout rules,
module imports/extensions, sync recovery annotations, AST constructors, and
Pratt expression islands. The Wasm lexer supports contextual tokens. The
remaining features report structured diagnostics when they cannot be encoded by
the shared runtime plan. AST constructors are accepted with a warning because
generated Wasm bundles still expose cursor-shaped parse results.

## Tokens And Skips

Declare named tokens with `token` and trivia with `skip`:

```baba
grammar Tiny

token ident = /[A-Za-z_][A-Za-z0-9_]*/ ;
token integer = /[0-9]+/ ;
skip whitespace = /[ \t\r\n]+/ ;
```

Token regexes use Baba's portable regex syntax. The analyzed regex AST is the
source of truth for generated Wasm tokenization.

Use `priority` when overlapping named tokens need a deterministic standalone
lexer winner:

```baba
token keyword priority 10 = /let/ ;
token ident priority 0 = /[A-Za-z_][A-Za-z0-9_]*/ ;
```

Skips are trivia. Generated runtimes can preserve trivia when requested, but
parser rules should describe significant syntax.

Literal strings in rules are terminals too. At equal priority a literal wins
over a named token of the same length. The Wasm parser keeps that choice even
when it expects the named token. In the [Quick Start](../README.md#quick-start)
grammar, `let let = 42;` fails because the second `let` is a keyword.

## Contextual Tokens

Declare syntax-sensitive tokens with `contextual`. Standalone `lex()` prefers an
overlapping ordinary token or skip. The island frontend rejects contextual
terminals with `GPU_FRONTEND_CONTEXTUAL_TERMINAL`. Only the portable reference
parser uses LR states for contextual promotion.

Contextual regexes may end with one positive lookahead and one negative
lookahead. These assertions inspect the source after the token without consuming
it:

```baba
skip whitespace = /[ \t\r\n]+/ ;
contextual application_space = /[ \t]+(?=[A-Za-z_])(?!(if|in)\b)/ ;
contextual type_application_space = /[ \t]+(?=[A-Za-z_#&]|\(|\[)/ ;
contextual break_value_space = /[ \t]+(?=[^\r\n;}])/ ;
contextual break_terminator_space = /[ \t]+(?=$|[\r\n;}])/ ;
contextual extension_terminator = /[\r\n]/ ;
```

Positive lookahead uses Baba's portable regex subset and may include `$` as a
top-level end-of-input alternative. Negative lookahead accepts the same subset;
the `(word|words)\b` form is encoded as an ASCII identifier-boundary exclusion.
Lookahead is supported only at the end of a contextual regex. It does not enable
callbacks, mutable scanner state, or arbitrary JavaScript regular-expression
features.

The Wasm target encodes these guards in its lexer tables. The Tree-sitter target
emits unguarded contextual tokens as named lexical rules. When a contextual
token has non-nullable positive lookahead that does not overlap a longer match
of the consumed token, the target emits a named external token and a
table-driven `src/scanner.c`. Negative regex and excluded-word guards on that
same token are evaluated by the generated scanner.

Tree-sitter's scanner API is forward-only, so it cannot preserve every guarded
longest-match fallback. Negative-only guards, nullable positive guards, and
positive guards that overlap a longer consumed match report
`TREE_SITTER_UNSUPPORTED_CONTEXTUAL_GUARD` instead of changing tokenization
semantics.

## Rules

Rules are named grammar expressions:

```baba
module = statement* ;
statement = "let" name:ident "=" value:expression ";" ;
expression = integer | ident ;
```

String literals become literal terminals. Rule references name other rules.
Groups, alternatives, optionals, repetitions, repeat-one, and separated lists
are checked against the selected target and metadata.

Field bindings use `name:expression`. Generated cursor types include typed
accessors for these fields so TypeScript consumers can read parsed structure
without materializing an object tree.

Common expression forms:

```baba
item = ident | integer ;
block = "{" statement* "}" ;
maybe_type = (":" ident)? ;
arguments = "(" (expression % ",")? ")" ;
nonempty_list = expression % "," ;
```

Use parentheses when precedence would otherwise be unclear. Keep grammar rules
focused on syntax; downstream interpreters or compilers should own semantic
validation.

## Portability

External scanner callbacks are not part of the grammar or metadata contract. Use
contextual tokens with portable trailing guards for syntax-sensitive lexing.

The default target is the generated Wasm bundle. `--target tree-sitter` emits
`grammar.js`, while `--target all` emits both targets. Target-specific metadata
or token behavior that cannot be represented by the selected target produces a
structured diagnostic instead of changing semantics silently.

For Tree-sitter, `--name` must match `[A-Za-z_][A-Za-z0-9_]*`. Baba emits a
single `source_file` entry for the root. The root rule may use that name. Other
emitted rules, tokens and alias nodes must choose another name.

Tree-sitter allows only the entry rule to match empty input. For a rule such as
`module = statement* ;`, Baba makes the reference to `module` optional and
requires at least one statement in the named node. Empty files have just the
`source_file` root. Nested nullable rules and aliases also appear only when they
consume input. The root must accept at least one nonempty input.

## Diagnostics

Expected user failures are reported as structured diagnostics. Grammar syntax
errors, unreachable rules, unsupported portable constructs, resource limits, and
target-specific packaging errors should not appear as generic internal
exceptions.
