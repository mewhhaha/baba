# Performance guide

Choose a benchmark that matches the work your application does. An editor that
renames one identifier, a CLI that validates a file once and an indexer that
reads every field pay for different parts of the parser.

| Question                                                    | Run from a Baba checkout                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Where does compilation spend time?                          | `deno task bench:compiler`                                                      |
| What does setup plus the first call cost?                   | `deno task bench:wasm-setup`                                                    |
| How fast are repeated parses and validations?               | `deno task bench:runtime`                                                       |
| What does an edit cost before and after reading the result? | `deno task bench:document`                                                      |
| How much time goes into cursors, spans and text?            | `deno task bench:tokens`                                                        |
| What ships and how large are the tables?                    | `deno task size:report` and `deno task inspect-plan generated/wasm/parser.plan` |

## Compare two builds

Use the same machine, Deno and V8 versions, fixtures, sample counts and warmups.
Keep each compiler with its own generated files and loader. The paired
benchmarks load both checkouts and alternate the order each round. The first
warmup can affect how V8 optimizes later calls. Run each comparison twice in
fresh processes, once with the default `--first before` and once with
`--first current`. The JSON header records the starting target. If a small
difference reverses with the order, repeat with two copies of the same commit to
estimate the measurement noise.

```sh
previous=/path/to/previous/checkout
for first in before current; do
  deno task bench:wasm-setup --before-root "$previous" --first "$first"
  deno task bench:document --before-root "$previous" --first "$first" --warmups 24 --samples 80
  deno task bench:tokens --before-root "$previous" --first "$first" --warmups 12 --samples 50
done
```

For separate runtime reports, run the first command in each checkout with a
different output path. Compare the files from the newer checkout.

```sh
deno task bench:runtime --json runtime-bench.json
deno run --allow-read scripts/runtime_bench.ts --compare before.json after.json
```

Compare medians across several runs. Look at p25 and the amount of work done
when a result varies. Large first traversals allocate wrappers and may include
garbage collection. A cached pass measures a different workload. Measure both
before trading memory for speed.

The examples of past improvements below give the before and after medians for
individual changes in milliseconds. Each uses its own baseline. The
[original measurements](https://github.com/mewhhaha/baba/blob/a4b53e02d930082c40c1af7b75ca763687081396/docs/performance.md#compiler-and-incremental-document-improvements)
include sample counts, machines, regressions and controls. The checkout also
contains the tables in `docs/measurements.md`.

## Compiler and Incremental Document Improvements

```sh
deno task bench:compiler --fixture large-runtime --json compiler-bench.json
```

Compare `coldMs` with the steady-state distributions. Grammar parsing, analysis,
runtime planning, Wasm planning and emission have separate timers. The automata,
overlap and terminal stages are **inside** `runtime-plan-total`. Adding them to
that total counts the same work twice. Regular builds omit the timing observer.

For repeated rule edits, keep one `createCompiler()` instance. It retains one
clean Wasm lexer while token definitions, literals, reachability and limits stay
compatible. Keyword edits rebuild the combined lexer but can reuse the token
automata. The cache keeps these extra tables only when the transition count plus
the product of NFA and DFA state counts is at most 16,384. This bounds the
retained state lists. Call `clear()` to release the cache.

For frequent token changes, compare against `compile()` on your own input. Use
`validateGrammar()` or `baba check` for diagnostics alone. Byte limits,
statistics and custom output paths can require extra generation work.

In the earlier `large-runtime` comparison, the compiler pipeline went from 16.18
to 14.38 ms and combined DFA construction from 8.67 to 7.32 ms.

## Wasm Setup

For a CLI, include adapter import, module compilation, parser creation and the
first operation. For a service, reuse the compiled module or parser. The setup
benchmark uses precompiled modules to isolate instance creation and the first
call. Sharing plan decoding brought that total from 0.492 to 0.291 ms for
`island-statements` parsing.

The runtime benchmark compiles each fixture once. It times the first lex,
validation and parse in that order on one new instance before warmups.
`compileModuleMs`, `createParserMs`, `cold`, `artifactSizes`, `planStats` and
`memoryPages.highWater` distinguish startup costs from table and memory growth.
See [size budgets](limits.md#size-budgets) for the limits checked in CI.

## Wasm Hot Paths

Choose `validate()` for a yes or no answer with diagnostics. Use `parse()` for a
cursor and `lex()` for a lazy tape. Compare the `hot` timings for each operation
and include early and late errors. A past scanner and island change cut the
median validation time on 524,304 UTF-16 units from 6.68 to 3.53 ms.

To isolate a compatible engine change, supply `--wasm-core /path/to/engine.wasm`
to `bench:runtime`. Keep the ABI, table format and metadata versions consistent
across the comparison.

## Editing a document

Test equal-length renames, edits that move later spans and changes to token
boundaries. Include edits near the end of a large file. Batch independent
changes in the original snapshot's UTF-16 coordinates. The document benchmark
reports edits alone, local reads and full traversals separately. Watch
`scannedCodeUnits`, `reusedTokens` and `parserActions` alongside elapsed time.

### Wasm Incremental Record Uploads

Wasm consumes four words per token. Incremental records also carry lookahead
information. Uploading the parser fields directly cut the median for a middle
insertion and removal from 8.35 to 7.84 ms for parsing and 4.55 to 3.90 ms for
validation.

The same pass records the farthest lookahead in each token chunk. This lets the
first edit near the end of a large document skip earlier chunks without scanning
each record again. A token can depend on input past its accepted end, so an edit
in that range still invalidates it.

### Incremental Island Analysis Reuse

When a valid document keeps the same terminals, a small edit can reuse island
analysis. The validation median fell from 4.06 to 1.87 ms. Compare with a change
that introduces a syntax error to exercise fresh analysis.

### Incremental Token Mapping Reuse

Stable record counts and trivia classifications allow visible token indexes to
survive edits. In the mapping comparison validation went from 2.75 to 1.23 ms.
Test both discarded and preserved trivia if callers rely on whitespace.

### Incremental Cursor Structure Reuse

An edit can keep the child, field and value tables when token indexes and
terminal kinds stay stable. The 512 KiB parse edit with discarded trivia fell
from 5.37 to 1.37 ms. Include a subsequent cursor read to account for deferred
work.

### Incremental Token Chunks

The document shares immutable token chunks and shifts suffixes through chunk
offsets. If an edit shifts token boundaries, the lexer doubles the scan window
until it can reuse an unchanged suffix. It uses the old token boundaries to
avoid rescanning long tokens after the edit. Compaction sizes groups of adjacent
chunks before copying each record once. Holding older snapshots keeps their data
alive.

### Incremental Source Pieces

The lexer uploads the affected source range and extends it when a token or
lookahead needs more input. An insert and remove pair went from 2.301 to 0.291
ms in the source piece comparison. Reading the full source or all token text
after many small edits can still be expensive.

Uploads and reads in increasing order resume from the last source piece. A
backward seek into an earlier piece builds an index for that snapshot. To
measure this work, edit identifiers throughout a file, then batch a second set
of distant renames before reading the full text.

The lexer groups nearby edits and can skip the gaps between distant ones. For
example, load 16,384 copies of `let value = other;\n` with the island statements
fixture and rename the first and last `value` to `field` in a single batch. This
scans 14 UTF-16 units and creates four token records. Inspect `scannedCodeUnits`
for the scanned width and `relexedRange` for the span covering both edits.

### Incremental Cursor Coordinates

When token identities and spans stay fixed, a document can reuse coordinates and
give the new snapshot fresh wrappers. A rename and first field read in 524,305
UTF-16 units went from 1.190 to 0.0128 ms.

## Reading the result

### Wasm Token Wrappers

Tokens expose lazy text. A consumer that reads offsets only can avoid slicing
most strings. Sharing the text getter cut a first cursor span pass on 77,824
UTF-16 units from 10.494 to 4.603 ms.

### Local Incremental Cursor Reads

Rule spans can use the first and last tokens of a region. A local read after an
edit on 524,305 units went from 1.115 to 0.023 ms. Compare a local read with
visiting every sibling.

### Indexed Island Children

The strict root indexes region children in order. A last-child read after an
equal-length edit on 524,305 units went from 0.080 to 0.009 ms. Include first,
middle and last children to detect accidental linear walks.

### Direct Cursor Dispatch

Root and region children use rule and token caches. A first span pass on 77,824
units went from 3.131 to 2.908 ms. The cached pass excludes wrapper creation.

### Resolved Token Bindings

The adapter resolves token bindings once per plan. A first cursor span pass on
77,824 units went from 2.901 to 2.790 ms. Check the first text and field pass
independently because that performs additional lookups.

## Lexer Backtracking Worst Case

Consider `/(aa)*b/` against a file containing only `a`. A longest-match lexer
can scan to the end, fail, emit an error for one character and scan almost the
same input again. Repeating that work for every start position takes quadratic
time. An unfinished string can cause the same behavior in an editor.

The Wasm engine counts scan steps discarded after the last accepting position.
Once the total exceeds the source length, the adapter can retry with a failure
memo. One bit records that a given **source position and DFA state** cannot
reach an accept on this input. The state matters because consecutive scans of a
repeated group can arrive at the same position in different phases. Remembering
only one state per position lets those phases evict each other.

At fixed DFA size the resulting scan is linear in source length. A single call
can require `4 × (length + 1) × ceil(dfaStateCount / 32)` bytes of memo storage.
Low-level hosts can query `lex_memo_i32_per_position()`. The extra position
covers end of input. The generated adapter allocates the buffer on demand and
the engine clears it with SIMD when activated.

Run the growth and record parity checks from the checkout with

```sh
deno test --allow-read tests/wasm_lexer_backtracking_test.ts
```
