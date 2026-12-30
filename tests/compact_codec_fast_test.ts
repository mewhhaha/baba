import {
  assert,
  assertEquals,
  assertThrowsIncludes,
  compile,
} from "./helpers.ts";
import {
  decodeCompactPlanBinary,
  decodeCompactPlanBinaryExcludingKey,
  decodeCompactPlanBinarySelectingKey,
  encodeCompactPlanBinary,
} from "../src/runtime/compact_plan_binary.ts";
import { validateCombinedWasmParserPlan } from "../src/runtime/wasm_plan.ts";

Deno.test("compact metadata retains wire order, UTF-8 strings and root-only filtering", () => {
  const value = { m: ["a", true, -1, 64], g: { m: "a", n: "🦆" } };
  const bytes = encodeCompactPlanBinary(value);
  assertEquals(
    bytes.toHex(),
    "424142415f504c414e00020005016d01610167016e04f09fa68615060200050404010281038001020602000401030404",
  );
  assertEquals(
    JSON.stringify(decodeCompactPlanBinary(bytes)),
    JSON.stringify(value),
  );
  assertEquals(
    JSON.stringify(decodeCompactPlanBinarySelectingKey(bytes, "g")),
    JSON.stringify({ g: value.g }),
  );
  assertEquals(
    JSON.stringify(decodeCompactPlanBinaryExcludingKey(bytes, "g")),
    JSON.stringify({ m: value.m }),
  );
});

Deno.test("compact metadata handles dense integer runs, large ids and mixed tails", () => {
  const ids = Array.from({ length: 256 }, (_, index) => "key" + index);
  const numbers = [-8192, -65, -64, 0, 63, 64, 8191];
  const mixed = [
    ...Array(32).fill(-1),
    ...numbers,
    8192,
    2 ** 46,
    -(2 ** 52),
    "λ".repeat(150),
    false,
    null,
    ids,
    { [ids[200]]: ids[210], ["__proto__"]: "data" },
  ];
  const value = { g: [{ a: [mixed, { b: mixed }], c: true }, 17], keep: ids };
  const bytes = encodeCompactPlanBinary(value, 3).subarray(3);
  assertEquals(
    JSON.stringify(decodeCompactPlanBinary(bytes)),
    JSON.stringify(value),
  );
  assertEquals(
    JSON.stringify(decodeCompactPlanBinaryExcludingKey(bytes, "g")),
    JSON.stringify({ keep: ids }),
  );
  assertThrowsIncludes(
    () => encodeCompactPlanBinary([...mixed, 1.25]),
    "safe integer",
  );
});

Deno.test("compact v2 packs bounded zero and minus-one runs and preserves wider tails", () => {
  const edges = [
    -16384,
    -8192,
    -65,
    -64,
    -49,
    -48,
    -1,
    0,
    47,
    48,
    63,
    64,
    8192,
    16383,
  ];
  const value = {
    g: [...Array(18).fill(0), ...edges, ...Array(35).fill(-1)],
    wide: [...Array(32).fill(0), 16384, -16385],
  };
  const bytes = encodeCompactPlanBinary(value, 3).subarray(3);
  assertEquals(
    JSON.stringify(decodeCompactPlanBinary(bytes)),
    JSON.stringify(value),
  );
  assertEquals(
    JSON.stringify(decodeCompactPlanBinarySelectingKey(bytes, "g")),
    JSON.stringify({ g: value.g }),
  );
  assertEquals(
    JSON.stringify(decodeCompactPlanBinaryExcludingKey(bytes, "g")),
    JSON.stringify({ wide: value.wide }),
  );
  const old = bytes.slice();
  old[10] = 1;
  assertThrowsIncludes(
    () => decodeCompactPlanBinary(old),
    "Unsupported compact plan version 1.",
  );
});

Deno.test("compact reads validate packed lengths and runs even in skipped branches", () => {
  const encoded = encodeCompactPlanBinary({ g: Array(17).fill(-1) });
  assertEquals(encoded.subarray(-3).toHex(), "07117f");
  for (
    const [count, body, message] of [
      [16, 127, "Invalid compact plan integer run"],
      [18, 127, "Unexpected end of compact plan"],
      [1, 128, "Unexpected end of compact plan"],
      [2, 0, "Unexpected end of compact plan"],
    ] as const
  ) {
    const bytes = encoded.slice();
    bytes.set([count, body], bytes.length - 2);
    assertThrowsIncludes(() => decodeCompactPlanBinary(bytes), message);
    assertThrowsIncludes(
      () => decodeCompactPlanBinaryExcludingKey(bytes, "g"),
      message,
    );
    assertThrowsIncludes(
      () => decodeCompactPlanBinarySelectingKey(bytes, "x"),
      message,
    );
  }
});

Deno.test("filtered compact reads validate skipped tags, keys, ids and integers", () => {
  const plan = encodeCompactPlanBinary({ g: { k: "v" } });
  for (
    const [fromEnd, byte, expected] of [
      [3, 99, "Invalid string id 99"],
      [2, 99, "Unknown compact plan value tag 99"],
      [1, 99, "Invalid string id 99"],
    ] as const
  ) {
    const bytes = plan.slice();
    bytes[bytes.length - fromEnd] = byte;
    assertThrowsIncludes(
      () => decodeCompactPlanBinaryExcludingKey(bytes, "g"),
      expected,
    );
    assertThrowsIncludes(
      () => decodeCompactPlanBinarySelectingKey(bytes, "missing"),
      expected,
    );
  }
  const bad = encodeCompactPlanBinary({ g: [-(2 ** 52)] });
  bad[bad.length - 1] = 16;
  assertThrowsIncludes(
    () => decodeCompactPlanBinaryExcludingKey(bad, "g"),
    "Compact plan integer is too large",
  );
  assertThrowsIncludes(
    () => decodeCompactPlanBinary(bad),
    "Compact plan integer is too large",
  );
});

Deno.test("Wasm plan validation checks unaligned dense cells and sparse transition targets", () => {
  const result = compile(
    "token WORD = /[À-\u{10ffff}]+/ ; token A = /[¡-¿]/ ; module = WORD | A ;",
  );
  const file = result.bundle?.files.find((item) =>
    item.path === "wasm/parser.plan"
  );
  assert(file?.encoding === "binary");
  const plan = new Uint8Array(file.content.byteLength + 1).subarray(1);
  plan.set(file.content);
  validateCombinedWasmParserPlan(plan);
  const view = new DataView(plan.buffer, plan.byteOffset, plan.length);
  const states = view.getInt32(3 * 4, true);
  const dense = -view.getInt32(6 * 4, true) - 2;
  const sparse = view.getInt32(8 * 4, true);
  view.setInt16(dense, states, true);
  assertThrowsIncludes(
    () => validateCombinedWasmParserPlan(plan),
    "ASCII transition for state 0",
  );
  plan.set(file.content);
  for (const target of [0, states - 1]) {
    view.setInt32(sparse + 8, target, true);
    validateCombinedWasmParserPlan(plan);
  }
  for (const target of [-1, states]) {
    view.setInt32(sparse + 8, target, true);
    assertThrowsIncludes(
      () => validateCombinedWasmParserPlan(plan),
      "lexer transition 0 targets state",
    );
  }
  plan.set(file.content);
  view.setInt32(sparse + 4, 0x10ffff, true);
  assertThrowsIncludes(
    () => validateCombinedWasmParserPlan(plan),
    "transitions that are not ascending and disjoint",
  );
  plan.set(file.content);
  view.setInt32(sparse + 12 + 4, 0x110000, true);
  assertThrowsIncludes(
    () => validateCombinedWasmParserPlan(plan),
    "lexer transition 1 has an invalid range",
  );
});
