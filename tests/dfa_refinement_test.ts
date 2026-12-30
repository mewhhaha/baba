import { buildDfa, minimizeDfa } from "../src/compiler/regex/dfa.ts";
import { buildLexerDfa } from "../src/compiler/regex/lexer.ts";
import { buildRegexNfa } from "../src/compiler/regex/nfa.ts";
import { parsePortableRegex } from "../src/compiler/regex/parser.ts";
import { assertEquals, assertThrowsIncludes } from "./helpers.ts";

Deno.test("overlapping ranges sharing a cyclic closure intern one target", () => {
  const dfa = buildDfa({
    start: 0,
    states: [
      {
        epsilon: [],
        accepts: [],
        transitions: [
          {
            target: 1,
            ranges: [{ start: 125, end: 128 }, { start: 126, end: 129 }],
          },
          {
            target: 2,
            ranges: [{ start: 127, end: 130 }, {
              start: 0x10ffff,
              end: 0x10ffff,
            }],
          },
        ],
      },
      { epsilon: [2], accepts: [7, 3, 3], transitions: [] },
      { epsilon: [1], accepts: [3, 5], transitions: [] },
    ],
  }, (accepts) => {
    if (!accepts.length) return null;
    return accepts[accepts.length - 1];
  }, { dfaStateLimit: 2 });
  assertEquals(dfa.states.length, 2);
  assertEquals(
    JSON.stringify(dfa.states[0].transitions),
    JSON.stringify([
      { start: 125, end: 130, target: 1 },
      { start: 0x10ffff, end: 0x10ffff, target: 1 },
    ]),
  );
  assertEquals(dfa.states[1].nfaStates.join(","), "1,2");
  assertEquals(dfa.states[1].accepts.join(","), "3,5,7");
  assertEquals(dfa.states[1].selectedAccept, 7);
  assertEquals(dfa.alphabet.classCount, 2);
  assertEquals(
    dfa.alphabet.asciiClasses[127],
    dfa.alphabet.aboveAsciiRanges[0].classId,
  );
  assertEquals(
    dfa.alphabet.aboveAsciiRanges[2].classId,
    dfa.alphabet.asciiClasses[127],
  );
});

Deno.test("epsilon-only paths share the same DFA state before the budget check", () => {
  const nfa = buildRegexNfa(parsePortableRegex("(a*|b*)*c"), 7);
  const dfa = buildDfa(nfa, undefined, { dfaStateLimit: 2 });
  assertEquals(dfa.states.length, 2);
  assertEquals(dfa.states[0].selectedAccept, null);
  assertEquals(
    JSON.stringify(dfa.states[0].transitions),
    JSON.stringify([
      { start: 97, end: 98, target: 0 },
      { start: 99, end: 99, target: 1 },
    ]),
  );
  assertEquals(dfa.states[1].accepts.join(","), "7");
  assertEquals(dfa.states[1].transitions.length, 0);
});

Deno.test("refinement merges equivalent loops and distinguishes long suffixes", () => {
  const ast = parsePortableRegex("(ax{512}y*|bx{512}y*|cx{512}z*)");
  const original = buildDfa(buildRegexNfa(ast));
  const result = minimizeDfa(original);
  assertEquals(result.states.length, 1027);
  assertEquals(
    JSON.stringify(result.states[0].transitions),
    JSON.stringify([
      { start: 97, end: 98, target: 1 },
      { start: 99, end: 99, target: 2 },
    ]),
  );
  for (let id = 1; id < 1025; id++) {
    const row = result.states[id].transitions;
    assertEquals(row.length, 1);
    assertEquals(row[0].start, 120);
    assertEquals(row[0].target, id + 2);
  }
  for (const [id, codePoint] of [[1025, 121], [1026, 122]]) {
    const end = result.states[id];
    assertEquals(end.selectedAccept, 0);
    assertEquals(end.transitions[0].target, id);
    assertEquals(end.transitions[0].start, codePoint);
  }
});

Deno.test("manually constructed regex classes retain range normalization", () => {
  const nfa = buildRegexNfa({
    kind: "class",
    negated: false,
    ranges: [{ start: 5, end: 9 }, { start: -1, end: 4 }, { start: 3, end: 1 }],
  });
  assertEquals(
    JSON.stringify(nfa.states[0].transitions[0].ranges),
    '[{"start":0,"end":9}]',
  );
});

Deno.test("packed range events reject missing NFA targets", () => {
  const nfa = buildRegexNfa(parsePortableRegex("z"));
  nfa.states[0].transitions[0].target = nfa.states.length;
  assertThrowsIncludes(() => buildDfa(nfa), "NFA state 2 does not exist.");
});

Deno.test("direct literal chains preserve candidate sets, prefix states and limits", () => {
  const words = ["😀ab", "a", "ab", "abc", "cab", "😀a", "ab"].map((
    ast,
    order,
  ) => ({
    type: "literal" as const,
    ast,
    order,
    priority: 0,
    contextual: false,
  }));
  const token = {
    ...words[0],
    type: "named" as const,
    priority: 1,
    ast: parsePortableRegex("([a-z]+|😀ab)"),
  };
  const direct = buildLexerDfa([token, ...words]);
  const regex = buildLexerDfa([
    token,
    ...words.map((word) => ({ ...word, ast: parsePortableRegex(word.ast) })),
  ]);
  const shape = (dfa: typeof direct) =>
    JSON.stringify(dfa, (key, value) => {
      if (key !== "nfaStates") return value;
    });
  assertEquals(shape(direct), shape(regex));

  // One start plus two charged states per Unicode code point.
  assertEquals(
    buildLexerDfa([words[0]], { nfaStateLimit: 7 }).states.length,
    4,
  );
  assertThrowsIncludes(
    () => buildLexerDfa([words[0]], { nfaStateLimit: 6 }),
    "Regex NFA state limit exceeded (6).",
  );
});
