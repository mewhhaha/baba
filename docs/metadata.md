# Metadata

Status: current metadata guide.

Pass optional JSON metadata with `--metadata baba.json` or supply the result of
`parseMetadata()` as the API's `metadata` option. It controls the island
frontend, Tree-sitter grammar and editor queries.

## Versioning

Metadata files should declare:

```json
{
  "version": 2
}
```

Omitting `version` uses the current schema. Explicit schema version `1` is no
longer accepted. Schema version `2` is the current stable metadata schema.
Additive fields may be accepted in compatible releases; incompatible selector or
default changes need a new schema version or a documented breaking release.

## Runtime Metadata

The Wasm compiler builds a lexer plan directly from the analyzed grammar. The
optional `gpuFrontend` section describes the islands used for parsing.
Tree-sitter rule metadata shapes the generated grammar independently. Baba
rejects external scanner metadata. Use contextual tokens and check the trailing
guard limitations in the [grammar guide](grammar.md).

### GPU Frontend Profile

`gpuFrontend` opts a grammar into the separately versioned island-regular
runtime section stored in `parser.plan`:

```json
{
  "version": 2,
  "gpuFrontend": {
    "version": 3,
    "throughput": "strict",
    "limits": {
      "maxContractionRounds": 8
    },
    "root": "module",
    "islands": [
      { "rule": "module", "boundary": { "kind": "root" } },
      {
        "rule": "statement",
        "boundary": { "kind": "terminated", "terminal": ";" }
      }
    ],
    "semantics": {
      "rules": {
        "module": { "opcode": "module" },
        "statement": {
          "opcode": "binding",
          "fields": { "name": "binder", "value": "value" }
        }
      },
      "scopes": ["module"],
      "binders": ["statement"]
    }
  }
}
```

Boundary kinds are `root`, `paired`, `terminated`, and `separated`. Boundary
terminals must resolve to one lexical terminal.

The profile is accepted only when the compiler can prove all of these
properties:

- `root` names the parser root and that rule is the first island;
- every token has parser-state-independent terminal identity: contextual tokens
  and trailing-context guards are not eligible;
- every parser action is deterministic after declared conflict resolution;
- every island has at least one lexically identifiable FIRST terminal after
  nested islands become typed placeholders;
- a `terminated` boundary has one lexically unique terminator; a `paired` or
  `separated` boundary has lexically unique opener and closer terminals;
- one opener never selects different closer terminals, and no structural
  terminal serves as both opener and closer;
- a `separated` boundary uses a separator distinct from its opener and closer;
- replacing nested islands with typed placeholders leaves a finite,
  deterministic transducer with no residual recursion, ambiguous output, or
  zero-width output cycle;
- the dense transition table, contraction descriptors, output bounds, and packed
  plan fit the configured limits.

Omit `throughput` for the general profile used by both GPU Duck and Funcfuck.
Set `"throughput": "strict"` for [Wasm parsing and validation](wasm.md#api). The
root must repeat one terminated, terminal-only island with at most seven states.
GPU Duck has a root loop but its declarations contain nested islands. Funcfuck
has no single repeated root island.

`limits.maxIslandExpressions` defaults to 100,000 expression visits per island.
The compiler counts each use of a helper rule when it expands that rule inline.
Exceeding the limit reports `GPU_FRONTEND_ISLAND_EXPANSION_LIMIT` before the
compiler builds transition tables. Use a smaller positive integer to bound
expansion more tightly, or raise it for grammars that require more inlining.

`limits.maxContractionRounds` is an explicit source-shape budget. Each pass
resolves one additional level in a nested island chain. Lower values remove two
GPU dispatches per omitted round, one during contraction and one during the
reachability down-sweep, but inputs with deeper island nesting are outside that
profile. The CPU and GPU frontends both enforce this budget. The root runs after
contraction, so a bound of two allows a child island and its child. Inputs
requiring another level report `GPU_FRONTEND_SYNTAX_ERROR`. The default and
maximum are 33. Set a smaller value only after parity tests cover the deepest
input the application accepts.

The boundary is an allocation and parallelism promise, not only syntax
documentation. Prefer explicit terminators and typed delimiter pairs, distinct
FIRST terminals for competing islands, many small root-level regions, and flat
expression sequences. A single unbounded declaration or expression remains one
region and exposes much less parallel work. Overlapping FIRST sets increase
`maxCandidateMultiplicity`, while more lexer states directly increase the
parallel DFA summary work. Inspect both before adopting the profile:

```ts
import { inspectGpuFrontendPlan } from "@mewhhaha/baba/runtime/webgpu";

const plan = await Deno.readFile("generated/wasm/parser.plan");
const inspection = inspectGpuFrontendPlan(plan);
if (inspection === null) {
  throw new Error("parser.plan has no version-3 GPU frontend section");
}
console.log({
  lexerStates: inspection.lexerStates,
  candidateMultiplicity: inspection.maxCandidateMultiplicity,
  scratch: inspection.scratchExpansionFactors,
});
```

The semantic `opcode` is selected from Baba's shared catalog; metadata cannot
inject WGSL. `primitives` and `operators` map source spellings to shared runtime
operations. `scopes`, `namespaces`, `binders`, `references`, `patterns`, and
`typeEntries` identify the grammar rules that participate in semantic passes.
Profile planning errors use `GPU_FRONTEND_*` codes. Strict profiles that fail
the additional Wasm checks report `WASM_ISLAND_*`.

See [WebGPU Frontend](webgpu-frontend.md) for runtime capacity behavior,
performance-oriented grammar guidance, and comparison with other parallel parser
designs.

## Tree-sitter Grammar Metadata

Select `--target tree-sitter` to emit `grammar.js` and non-empty
`queries/generated-*.scm` files. Select `--target all` to emit these alongside
the Wasm bundle.

Tree-sitter-only declarations live at the metadata root:

```json
{
  "version": 2,
  "extras": [{ "kind": "regex", "value": "[ \\t\\r\\n]+" }],
  "word": "identifier",
  "supertypes": ["expression"],
  "conflicts": [["expression", "application"]],
  "inline": ["hidden_name"],
  "rules": {
    "application": {
      "wrap": { "kind": "prec.left", "value": 4 },
      "paths": {
        "function": { "alias_ref": "function_name" }
      }
    },
    "hidden_name": {
      "paths": { "": { "hidden_path": true } }
    }
  }
}
```

`conflicts` is Tree-sitter's named rule-group declaration. Baba token `priority`
becomes Tree-sitter lexical precedence. Rule `wrap` and path `wrap` accept
`prec`, `prec.left`, and `prec.right`. Path selectors use field names from the
Baba grammar and can add a field, alias a reference, create a named alias node,
inline a referenced rule, or hide it. An empty path selects the rule root;
root-level `hidden_path` emits that rule through Tree-sitter's `inline` list.

Grammar `skip` declarations are emitted as Tree-sitter extras automatically. The
root-level `extras` array adds regex or rule extras beyond those declarations.
Tree-sitter includes the `word` token, named extras and their dependencies even
when the grammar root never refers to them. For example, declare
`token comment = /#[^\n]*/ ;` and set
`"extras": [{"kind": "rule", "name": "comment"}]` to allow line comments. These
settings leave the Wasm lexer unchanged. A named extra must be able to consume
input and cannot be the grammar root. An explicit reference such as
`required:comment` still consumes a comment in that field. A comment rule can
also refer to itself to parse nested comments.

`supertypes`, `conflicts`, `inline` and `rules` must name parser rules reachable
from the grammar root or a named extra. An unused declaration produces
`METADATA_UNREACHABLE_RULE` with the path of the setting.

Generated highlights follow aliases and inline rules to the nodes visible in the
parse tree. A literal selector on a rule renamed at multiple use sites matches
those aliases. Specify `parent` and `field` to select one occurrence. Literals
inside a compound `token` have no separate nodes, so use the named token in a
query.

For highlight selectors, choose exactly one of `node` and `literal`. A `field`
requires a `parent`. Entries in `queries.highlights.defaults.ignore` always
require a `parent`. Invalid selectors report `METADATA_SHAPE_ERROR` with the
path to the entry.

## Compatibility

Consumers should treat metadata as user-authored input. Invalid metadata should
produce structured diagnostics, and generated targets should not depend on
private metadata object shapes after target-neutral grammar analysis.
