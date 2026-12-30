# Funcfuck Example

Funcfuck is a tiny functional stream language built with Baba. Programs define
named unary functions over number streams, compose them with `>>`, fan them out
with `[f, g, h]`, and run `emit` statements.

The semantics are intentionally small:

- Every function has type `number[] -> number[]`.
- `f >> g` applies `f` first, then `g`.
- `[f, g]` applies both functions to the same input and concatenates the
  results.
- `repeat(n, f)` applies `f` exactly `n` times.
- Builtins include `id`, `inc`, `dec`, `double`, `square`, `neg`, `sum`,
  `product`, `first`, `last`, `add(n)`, `mul(n)`, `take(n)`, and `drop(n)`.

Example:

```funcfuck
def boost = add(2) >> square;
def summarize = [id, boost, sum];

emit [1, 2, 3] => summarize;
```

## Run the Example

From the repository root, generate the parser and run the sample programs.

```sh
cd examples/funcfuck
deno task generate
deno task test
```

`interpreter.ts` loads `generated/wasm/parser.plan` and runs the CPU island
frontend. It reports token, node and edge counts. To check a single program, run
`deno task pipeline`, `deno task fanout` or `deno task window`.

Save the example above as `sample.ff` to try it directly.

```sh
deno run --allow-read interpreter.ts sample.ff
```
