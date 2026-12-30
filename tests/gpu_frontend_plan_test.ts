import {
  assert,
  assertEquals,
  assertThrowsIncludes,
  compile,
  examplePlan,
  parseMetadata,
  validateGrammar,
} from "./helpers.ts";
import {
  decodeCombinedWasmParserPlan,
  encodeCombinedWasmParserPlan,
  validateCombinedWasmParserPlan,
} from "../src/runtime/wasm_plan.ts";
import { GpuIslandExecutor } from "../src/runtime/webgpu/island_executor.ts";
import {
  CpuFrontend,
  decodeGpuFrontendPlan,
  inspectGpuFrontendPlan,
  WebGpuFrontend,
  type WebGpuFrontendOptions,
  WebGpuRuntime,
} from "../src/runtime/webgpu/mod.ts";

const GRAMMAR = String.raw`
token IDENT = /[a-z]+/ ;
token INTEGER = /[0-9]+/ ;
skip WS = /[ \t\r\n]+/ ;

module = statements:statement* ;
statement = "let" name:IDENT "=" value:INTEGER ";" ;
`;

const METADATA = parseMetadata(JSON.stringify({
  version: 2,
  gpuFrontend: {
    version: 3,
    throughput: "strict",
    limits: {
      maxContractionRounds: 1,
    },
    root: "module",
    islands: [
      { rule: "module", boundary: { kind: "root" } },
      {
        rule: "statement",
        boundary: { kind: "terminated", terminal: ";" },
      },
    ],
    semantics: {
      rules: {
        module: { opcode: "module" },
        statement: {
          opcode: "binding",
          fields: { name: "binder", value: "value" },
        },
      },
      scopes: ["module"],
      binders: ["statement"],
    },
  },
}));

function rootIslandMetadata(...rules: string[]) {
  return parseMetadata(JSON.stringify({
    version: 2,
    gpuFrontend: {
      version: 3,
      root: "module",
      islands: ["module", ...rules].map((rule) => ({
        rule,
        boundary: { kind: "root" },
      })),
      semantics: { rules: {} },
    },
  }));
}

Deno.test("island locators propagate lexical starts through recursive groups", () => {
  const metadata = rootIslandMetadata("left", "right");
  for (const [suffix, expected] of [[' | "b"', "2,4"], ["", "2"]]) {
    const source =
      `module = left* ; left = right "?" | "a" ; right = left "!"${suffix} ;`;
    assertEquals(validateGrammar(source, { metadata }).length, 0);
    const file = compile(source, { metadata }).bundle?.files.find((file) =>
      file.path === "wasm/parser.plan"
    );
    assert(file?.encoding === "binary");
    const { locators, rootAnchors, bounds } =
      decodeGpuFrontendPlan(file.content).execution;
    for (const locator of locators) {
      assertEquals(locator.startTerminals.join(), expected);
    }
    assertEquals(rootAnchors[0].startTerminals.join(), expected);
    assertEquals(bounds.candidatesPerToken, 3);
    // Neither child can start on "!". Keep the error in the root loop.
    const invalid = CpuFrontend.create(file.content).ingest("a!");
    assert(!invalid.ok);
    assertEquals(invalid.diagnostics[0].record.join(), "3,1,2,1,0,1,0,0");
  }
  const empty = 'module = left* ; left = right "?" ; right = left? ;';
  assertEquals(
    validateGrammar(empty, { metadata })[0]?.code,
    "GPU_FRONTEND_NON_LOCATABLE_ISLAND",
  );
});

Deno.test("only the root can emit a zero-width island", () => {
  const grammar = `
    skip WS = " " ;
    module = ((first | second)? "x" | "!" first "a")? ;
    first = inner? ;
    second = "b"? ;
    inner = "a" "c" ;
  `;
  const metadata = rootIslandMetadata("first", "second", "inner");
  const file = compile(grammar, { metadata }).bundle?.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(file?.encoding === "binary");
  const cpu = CpuFrontend.create(file.content);
  for (
    const [source, nodes] of [["", 1], ["x", 1], ["bx", 2], [
      "a c x",
      3,
    ]] as const
  ) {
    const result = cpu.ingest(source);
    assert(result.ok);
    assertEquals(result.program.nodes.length / 8, nodes);
  }
  // The "a" can start inner, but its failed match cannot supply an empty first.
  const missing = cpu.ingest("!a");
  assert(!missing.ok);
  assertEquals(missing.diagnostics[0].record.join(), "3,1,2,1,3,0,0,0");
  assert(cpu.ingest("!aca").ok);
});

Deno.test("island output bounds include wrappers and their incoming edges", () => {
  const metadata = rootIslandMetadata("first", "leaf");
  const source = 'module = first* ; first = leaf ; leaf = "x" ;';
  const file = compile(source, { metadata }).bundle?.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(file?.encoding === "binary");
  const { capacity, execution } = decodeGpuFrontendPlan(file.content);
  assertEquals(capacity.nodesPerToken, 2);
  assertEquals(capacity.edgesPerToken, 3);
  assertEquals(execution.bounds.nodesPerToken, 2);
  assertEquals(execution.bounds.edgesPerToken, 3);
  const frontend = CpuFrontend.create(file.content);
  for (const input of ["", "x", "xxx"]) {
    const maxNodes = 1 + input.length * capacity.nodesPerToken;
    const maxEdges = input.length * capacity.edgesPerToken;
    const result = frontend.ingest(input, { maxNodes, maxEdges });
    assert(result.ok);
    assertEquals(result.program.nodes.length / 8, maxNodes);
    assertEquals(result.program.edges.length / 4, maxEdges);
  }
  assert(metadata.gpuFrontend);
  metadata.gpuFrontend.limits = { maxNodesPerToken: 1, maxEdgesPerToken: 2 };
  const errors = validateGrammar(source, { metadata });
  assertEquals(errors.length, 2);
  for (const error of errors) {
    assertEquals(error.code, "GPU_FRONTEND_OUTPUT_BOUND_LIMIT");
  }
  assertEquals(
    JSON.stringify(compile(source, { metadata }).diagnostics),
    JSON.stringify(errors),
  );
  // A suffix gives the wrapper its own token. A pair covers both nodes.
  const suffix = 'module = first ; first = leaf "!" ; leaf = "x" ;';
  assertEquals(validateGrammar(suffix, { metadata }).length, 0);
  metadata.gpuFrontend.islands[2].boundary = {
    kind: "paired",
    open: "(",
    close: ")",
  };
  const pair = 'module = first ; first = leaf ; leaf = "(" leaf? ")" ;';
  assertEquals(validateGrammar(pair, { metadata }).length, 0);
});

Deno.test("GPU frontend long regions must match terminal-only islands within the chunk limit", () => {
  const grammar = `
    module = short | long ;
    short = "a" "a" "a" "a" "a" "a"+ ;
    long = "b" "b" "b" "b" "b" "b" "b"+ ;
  `;
  const metadata = rootIslandMetadata("short", "long");
  const file = compile(grammar, { metadata }).bundle?.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(file?.encoding === "binary");
  const { islands, execution } = decodeGpuFrontendPlan(file.content);
  assertEquals(islands.map((island) => island.states.length).join(), "3,7,8");
  assertEquals(execution.longRegions.length, 1);
  const [valid] = execution.longRegions;
  assertEquals(valid.island, 1);
  const decoded = decodeCombinedWasmParserPlan(file.content);
  const core = file.content.subarray(0, decoded.coreByteLength);
  const compact = decoded.compactRuntimePlan as {
    g: { execution: { longRegions: unknown[] } };
  };
  for (
    const regions of [
      [null],
      [valid, valid],
      [{ island: 0, stateCount: 3 }],
      [{ island: 1, stateCount: 6 }],
      [{ island: 2, stateCount: 8 }],
      [{ island: 3, stateCount: 1 }],
    ]
  ) {
    compact.g.execution.longRegions = regions;
    const invalid = encodeCombinedWasmParserPlan(core, compact);
    assertThrowsIncludes(
      () => decodeGpuFrontendPlan(invalid),
      "GPU frontend long region",
    );
  }
});

Deno.test("islands share input prefixes and enforce the exact UTF-8 plan limit", () => {
  const metadata = parseMetadata(JSON.stringify({
    version: 2,
    gpuFrontend: {
      version: 3,
      root: "module",
      islands: [{ rule: "module", boundary: { kind: "root" } }],
      semantics: { rules: {}, namespaces: ["π", "🧡"] },
    },
  }));
  const source = 'module = ("a" "b" | "a" "c")* ;';
  const file = compile(source, { metadata }).bundle?.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(file?.encoding === "binary");
  const plan = decodeGpuFrontendPlan(file.content);
  const states = plan.islands[0].states;
  assertEquals(states.length, 4);
  assertEquals(states[0].transitions.length, 1);
  assertEquals(states[1].transitions.map((t) => t.target).join(","), "2,3");
  assertEquals(states[2].transitions[0].target, 1);
  assertEquals(states[3].transitions[0].target, 1);
  const maxPlanBytes = new TextEncoder().encode(JSON.stringify(plan)).length;
  assertEquals(plan.statistics.packedBytes, maxPlanBytes);
  assert(metadata.gpuFrontend);
  metadata.gpuFrontend.limits = { maxPlanBytes };
  assert(compile(source, { metadata }).bundle);
  metadata.gpuFrontend.limits.maxPlanBytes = maxPlanBytes - 1;
  assertEquals(
    compile(source, { metadata }).diagnostics[0]?.code,
    "GPU_FRONTEND_PLAN_BYTE_LIMIT",
  );
  metadata.gpuFrontend.limits = { maxPlanBytes: 1 };
  assertEquals(
    JSON.stringify(validateGrammar(source, { metadata })),
    JSON.stringify(compile(source, { metadata }).diagnostics),
  );
  assertEquals(
    compile(source, { metadata }).diagnostics[0]?.message,
    `GPU frontend generated ${maxPlanBytes} plan bytes, exceeding the configured limit (1).`,
  );
  metadata.gpuFrontend.limits = { maxIslandStates: 1, maxIslandTransitions: 1 };
  const errors = compile(source, { metadata }).diagnostics;
  assertEquals(errors.length, 2);
  assertEquals(
    errors[0].message,
    "GPU frontend generated 4 island states, exceeding the configured limit (1).",
  );
  assertEquals(
    errors[1].message,
    "GPU frontend generated 5 island transitions, exceeding the configured limit (1).",
  );
  const ambiguous = 'module = (first:"a" "b" | second:"a" "c")* ;';
  assertEquals(
    compile(ambiguous, { metadata }).diagnostics[0]?.code,
    "GPU_FRONTEND_NONDETERMINISTIC_ISLAND",
  );
});

Deno.test("GPU frontend v3 is persisted and interpreted by the CPU oracle", () => {
  const built = compile(GRAMMAR, {
    name: "gpu_frontend_test",
    rootRule: "module",
    metadata: METADATA,
    targets: ["wasm"],
  });
  assert(
    built.bundle,
    built.diagnostics.map((diagnostic) =>
      `${diagnostic.code}: ${diagnostic.message}`
    ).join("\n"),
  );
  const planFile = built.bundle.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(planFile);
  assert(planFile.encoding === "binary");

  const plan = decodeGpuFrontendPlan(planFile.content);
  assertEquals(plan.version, 3);
  assertEquals(plan.throughput, "strict");
  assertEquals(
    plan.islands.map((island) => island.ruleName).join(","),
    "module,statement",
  );
  assertEquals(
    plan.semanticRecipes.map((recipe) => recipe.opcode).join(","),
    "module,binding",
  );
  assertEquals(plan.execution.locators.length, 2);
  assert(plan.execution.denseTransitions.targets.length > 0);
  assertEquals(plan.execution.contractions.length, 2);
  assertEquals(plan.execution.rootLoop?.island, 1);
  assertEquals(plan.execution.longRegions.length, 1);
  assertEquals(plan.statistics.contractionRounds, 1);
  assertEquals(
    plan.statistics.packedBytes,
    new TextEncoder().encode(JSON.stringify(plan)).length,
  );

  const validated = validateCombinedWasmParserPlan(planFile.content);
  const decoded = decodeCombinedWasmParserPlan(planFile.content);
  const compact = decoded.compactRuntimePlan as {
    g: { capacity: { nodesPerToken: number } };
  };
  compact.g.capacity.nodesPerToken = 0;
  const corruptedCapacity = encodeCombinedWasmParserPlan(
    planFile.content.subarray(0, validated.coreByteLength),
    compact,
  );
  assertThrowsIncludes(
    () => decodeGpuFrontendPlan(corruptedCapacity),
    "GPU frontend capacity nodesPerToken must be a positive safe integer",
  );

  const frontend = CpuFrontend.create(planFile.content);
  for (
    const [options, expectedMessage] of [
      [{ maxTokens: -1 }, "maxTokens must be a non-negative safe integer"],
      [{ maxNodes: 1.5 }, "maxNodes must be a non-negative safe integer"],
      [
        { maxEdges: Number.NaN },
        "maxEdges must be a non-negative safe integer",
      ],
    ] as const
  ) {
    assertThrowsIncludes(
      () => frontend.ingest("", options),
      expectedMessage,
    );
  }
  for (
    const [source, expectedNodes] of [
      ["", 1],
      ["let first = 1;", 2],
      ["let first = 1;\nlet second = 2;", 3],
    ] as const
  ) {
    const result = frontend.ingest(source);
    assert(
      result.ok,
      result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
    );
    assertEquals(result.program.tokens.length % 4, 0);
    assertEquals(result.program.nodes.length / 8, expectedNodes);
  }
});

function recursiveGroupPlan() {
  const grammar = `
    skip WS = " " ;
    module = (group | "s")+ | "x" "(" value ;
    group = "(" (group | "x" | value | "a" "a" | "b" | choice "!" | "!" choice) ")" ;
    value = "y"+ | "w" | "v"+ ")" ("z" "z")? ;
    choice = "a" "a" | "b" | "w" "w" ;
  `;
  const metadata = parseMetadata(JSON.stringify({
    gpuFrontend: {
      version: 3,
      root: "module",
      islands: [
        { rule: "module", boundary: { kind: "root" } },
        { rule: "group", boundary: { kind: "paired", open: "(", close: ")" } },
        { rule: "value", boundary: { kind: "root" } },
        { rule: "choice", boundary: { kind: "root" } },
      ],
      limits: { maxContractionRounds: 2 },
      semantics: { rules: {} },
    },
  }));
  const plan = compile(grammar, { metadata }).bundle?.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(plan?.encoding === "binary");
  assertEquals(inspectGpuFrontendPlan(plan.content)?.rootLoopIsland, 1);
  return { grammar, metadata, plan };
}

Deno.test("the frontend reports mixed token failures in source order", () => {
  const cpu = CpuFrontend.create(recursiveGroupPlan().plan.content);
  const result = cpu.ingest("😀(x) )(");
  assert(!result.ok);
  assertEquals(
    result.diagnostics.map((d) => d.record.join()).join("|"),
    "1,0,2,0,55357,0,0,0|2,6,7,4,-1,7,0,0|2,7,8,5,7,-1,0,0",
  );
  assertEquals(cpu.ingest(")".repeat(4096)).diagnostics.length, 1024);
  assert(cpu.ingest("(x)").ok);
});

Deno.test("CPU frontend reuses failed lexer suffixes without losing later matches", () => {
  for (const unit of ["a", "😁"]) {
    const source =
      `token LONG = /${unit}+b/ ; module = (LONG | "${unit}" | "c")* ;`;
    const file = compile(source, { metadata: rootIslandMetadata() }).bundle
      ?.files.find((f) => f.path === "wasm/parser.plan");
    assert(file?.encoding === "binary");
    const cpu = CpuFrontend.create(file.content);
    const prefix = unit.repeat(16_384);
    const result = cpu.ingest(prefix + "c" + prefix + "b");
    assert(result.ok);
    const tokens = result.program.tokens;
    assertEquals(tokens.length, (16_384 + 2) * 4);
    assertEquals(tokens[2], unit.length);
    assertEquals(tokens.at(-3), prefix.length + 1);
    assertEquals(tokens.at(-2), 2 * prefix.length + 2);
    const original = tokens.slice();
    const capped = cpu.ingest(prefix, { maxTokens: 7 });
    assert(!capped.ok);
    assertEquals(capped.diagnostics[0].record[4], 16_384);
    assert(cpu.ingest("c").ok);
    assert(tokens.every((word, i) => word === original[i]));
    tokens.fill(-1);
    const again = cpu.ingest(prefix + "c" + prefix + "b");
    assert(again.ok);
    assert(again.program.tokens.every((word, i) => word === original[i]));
  }
});

Deno.test("island pipelines share compilation per device and retry a failed stage", async () => {
  const plan = decodeGpuFrontendPlan(recursiveGroupPlan().plan.content);
  const stages = new Set<string>();
  let shaders = 0;
  let buffers = 0;
  let attempts = 0;
  const createDevice = () => ({
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxBufferSize: 1 << 20,
      maxStorageBufferBindingSize: 1 << 20,
    },
    createShaderModule() {
      shaders++;
      return {};
    },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipelineAsync({ compute }: GPUComputePipelineDescriptor) {
      attempts++;
      if (attempts === 1) return Promise.reject(new Error("test failure"));
      assert(compute.entryPoint);
      stages.add(compute.entryPoint);
      return Promise.resolve({});
    },
    createBuffer() {
      buffers++;
      return { destroy: () => buffers-- };
    },
    queue: { writeBuffer() {} },
  } as unknown as GPUDevice);
  const device = createDevice();
  const [failed] = await Promise.allSettled([
    GpuIslandExecutor.create(device, plan),
  ]);
  assert(
    failed.status === "rejected" && failed.reason.message === "test failure",
  );
  const [first, second] = await Promise.all([
    GpuIslandExecutor.create(device, plan),
    GpuIslandExecutor.create(device, plan),
  ]);
  assertEquals(shaders, 1);
  assert(stages.has("contract_regions"));
  assertEquals(attempts, stages.size + 1);
  assertEquals(buffers, 2);
  first.destroy();
  assertEquals(buffers, 1);
  second.destroy();
  const other = await GpuIslandExecutor.create(createDevice(), plan);
  assertEquals(shaders, 2);
  assertEquals(attempts, stages.size * 2 + 1);
  other.destroy();
  assertEquals(buffers, 0);
});

Deno.test("CPU frontend honors the plan's contraction rounds without recursing past them", () => {
  const { grammar, metadata, plan } = recursiveGroupPlan();
  const cpu = CpuFrontend.create(plan.content);
  for (const n of [3, 10_000]) {
    const result = cpu.ingest("(".repeat(n) + "x" + ")".repeat(n));
    assert(!result.ok);
    assertEquals(result.program, null);
    assertEquals(result.diagnostics[0].code, "GPU_FRONTEND_SYNTAX_ERROR");
    assertEquals(result.diagnostics[0].record.join(","), "3,2,3,2,1,1,0,0");
    assert(cpu.ingest("((x))").ok);
  }
  const decoded = decodeCombinedWasmParserPlan(plan.content);
  const compact = decoded.compactRuntimePlan as {
    g: { statistics: { contractionRounds: number } };
  };
  compact.g.statistics.contractionRounds = 34;
  const invalid = encodeCombinedWasmParserPlan(
    plan.content.subarray(0, decoded.coreByteLength),
    compact,
  );
  assertThrowsIncludes(() => CpuFrontend.create(invalid), "outside [1, 33]");

  assert(metadata.gpuFrontend);
  for (const limit of [0, -1, 2.5, NaN, Infinity, 2 ** 53]) {
    metadata.gpuFrontend.limits = { maxContractionRounds: limit };
    const result = compile(grammar, { metadata });
    assert(!result.bundle);
    assertEquals(result.diagnostics[0].code, "GPU_FRONTEND_INVALID_LIMIT");
    assertEquals(
      result.diagnostics[0].path,
      "metadata.gpuFrontend.limits.maxContractionRounds",
    );
    assertEquals(
      validateGrammar(grammar, { metadata })[0].code,
      result.diagnostics[0].code,
    );
  }
});

Deno.test("GPU frontend reports malformed delimiter syntax deterministically", () => {
  const metadata = parseMetadata(JSON.stringify({
    version: 2,
    gpuFrontend: {
      version: 3,
      root: "module",
      islands: [
        { rule: "module", boundary: { kind: "root" } },
        {
          rule: "statement",
          boundary: { kind: "paired", open: "=", close: ";" },
        },
      ],
      semantics: { rules: {} },
    },
  }));
  const built = compile(GRAMMAR, {
    name: "gpu_frontend_test",
    rootRule: "module",
    metadata,
    targets: ["wasm"],
  });
  assert(
    built.bundle,
    built.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
  );
  const planFile = built.bundle.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(planFile);
  assert(planFile.encoding === "binary");
  const result = CpuFrontend.create(planFile.content).ingest("let value = 1");
  assertEquals(result.ok, false);
  if (result.ok) {
    throw new Error("Expected malformed delimiter diagnostics.");
  }
  assertEquals(result.diagnostics[0].code, "GPU_FRONTEND_MALFORMED_DELIMITER");
});

function nestedDuckSignatures() {
  const type = "(".repeat(10) + "T" + ")".repeat(10);
  return "module M where declare operators{};" +
    [..."abcdefghij"].map((name) => `sig ${name}=${type};`).join("") +
    "return{};";
}

Deno.test("GPU Duck output bounds cover nested type signatures", async () => {
  const bytes = await examplePlan("gpu-duck");
  const { capacity } = decodeGpuFrontendPlan(bytes);
  assertEquals(capacity.nodesPerToken, 2);
  assertEquals(capacity.edgesPerToken, 3);
  const source = nestedDuckSignatures();
  const result = CpuFrontend.create(bytes).ingest(source);
  assert(result.ok);
  const tokens = result.program.tokens.length / 4;
  const nodes = result.program.nodes.length / 8;
  const edges = result.program.edges.length / 4;
  assert(
    nodes > 1 + source.length && nodes <= 1 + tokens * capacity.nodesPerToken,
  );
  assert(edges > tokens * 2 && edges <= tokens * capacity.edgesPerToken);
});

Deno.test("Funcfuck reuses the GPU frontend transducer and semantic catalog", async () => {
  const bytes = await examplePlan("funcfuck");
  const plan = decodeGpuFrontendPlan(bytes);
  assertEquals(plan.version, 3);
  assertEquals(
    plan.semanticRecipes.map((recipe) => recipe.opcode).join(","),
    "module,define,reference,repeat-limit",
  );
  const inspection = inspectGpuFrontendPlan(bytes);
  assert(inspection);
  assertEquals(inspection.throughput, "general");
  assertEquals(inspection.rootLoopIsland, null);
  assertEquals(inspection.islandCount, 7);
  assertEquals(inspection.maxNodesPerToken, 1);
  assertEquals(inspection.maxEdgesPerToken, 2);
  assert(inspection.islandTransitions > 0);
  assertEquals(inspection.locatorCount, 7);
  assert(inspection.denseTransitionBytes > 0);
  assert(inspection.maxCandidateMultiplicity > 0);
  assertEquals(inspection.contractionRounds, 33);
  assert(inspection.scratchExpansionFactors.candidates > 0);

  const frontend = CpuFrontend.create(bytes);
  for (const programName of ["pipeline.ff", "fanout.ff", "window.ff"]) {
    const source = await Deno.readTextFile(
      new URL(`../examples/funcfuck/programs/${programName}`, import.meta.url),
    );
    const result = frontend.ingest(source);
    assert(
      result.ok,
      `${programName}: ${
        result.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
      }`,
    );
    if (programName === "pipeline.ff") {
      assert(result.program.symbols.length > 0);
    }
  }

  for (
    const [source, expectedCode] of [
      ["emit [1] => missing;", "GPU_FRONTEND_UNKNOWN_REFERENCE"],
      [
        "def a = b; def b = a; emit [1] => a;",
        "GPU_FRONTEND_REFERENCE_CYCLE",
      ],
      ["emit [2147483648] => id;", "GPU_FRONTEND_INTEGER_BOUNDS"],
      ["emit [1] => repeat(-1, id);", "GPU_FRONTEND_REPEAT_LIMIT"],
    ] as const
  ) {
    const result = frontend.ingest(source);
    assert(!result.ok, `Expected ${expectedCode} for ${source}`);
    assertEquals(result.diagnostics[0].code, expectedCode);
  }
});

function islandPlan(grammar: string, rules: string[], rounds = 4) {
  const metadata = rootIslandMetadata(...rules);
  assert(metadata.gpuFrontend);
  for (const island of metadata.gpuFrontend.islands) {
    if (island.rule === "group") {
      island.boundary = { kind: "paired", open: "(", close: ")" };
    }
  }
  metadata.gpuFrontend.limits = { maxContractionRounds: rounds };
  const file = compile('skip WS = " " ; ' + grammar, { metadata }).bundle?.files
    .find((f) => f.path === "wasm/parser.plan");
  assert(file?.encoding === "binary");
  return file.content;
}

const BRANCHED = `
  module = first ;
  first = plain | call | post ;
  plain = "x" first? ;
  call = "x" first? "!" ;
  post = "x" first? "?" ;
`;
const BRANCHES = ["first", "plain", "call", "post"];

Deno.test("overlapping recursive islands retain selected children and failure context", () => {
  const cpu = CpuFrontend.create(islandPlan(BRANCHED, BRANCHES, 33));
  const text = "x".repeat(16);
  const result = cpu.ingest(text + "! ?");
  assert(result.ok);
  assertEquals(
    result.program.nodes.filter((_, i) => i % 8 === 0).join(),
    "0" + ",1,2".repeat(14) + ",1,4,1,3",
  );
  for (
    const [source, expected] of [
      [text + "x", "3,16,17,16,0,1,0,0"],
      [text + "?".repeat(17), "3,32,33,32,0,1,0,0"],
    ]
  ) {
    const rejected = cpu.ingest(source);
    assert(!rejected.ok);
    assertEquals(rejected.diagnostics[0].record.join(), expected);
  }

  // A losing branch spans more than the temporary match allowance.
  const large = CpuFrontend.create(islandPlan(
    'module = short | middle | full ; short = item+ "!" ; middle = item+ "?" ; full = item+ ; item = "x" ;',
    ["short", "middle", "full", "item"],
  ));
  const wide = large.ingest("x".repeat(1000));
  assert(wide.ok);
  assertEquals(wide.program.nodes.length, 1002 * 8);
  assertEquals(wide.program.nodes[8], 3);
});

// The same unpaired island starts twice on the opening token, first at
// the incoming limit and again at the paired rule's closing token.
const MIXED_CYCLE =
  'module = maybe "!" ; maybe = group | "(" "a" ")" ; group = maybe ;';

Deno.test("islands reserve a second slot only across a narrowing leading cycle", () => {
  const plan = islandPlan(MIXED_CYCLE, ["maybe", "group"]);
  const { execution, statistics } = decodeGpuFrontendPlan(plan);
  assertEquals(execution.locators.length, 3);
  assertEquals(execution.bounds.candidatesPerToken, 4);
  assertEquals(statistics.maxCandidateMultiplicity, 4);
  const result = CpuFrontend.create(plan).ingest("(a)!");
  assert(result.ok);
  assertEquals(
    result.program.nodes.filter((_, i) => i % 8 === 0).join(),
    "0,1,2,1",
  );
});

async function compareIslandCases(
  cpu: CpuFrontend,
  gpu: WebGpuFrontend,
  cases: [string, boolean][],
) {
  for (const [sample, accepted] of cases) {
    const expected = cpu.ingest(sample);
    assertEquals(expected.ok, accepted);
    const actual = await gpu.ingest(sample);
    assertEquals(actual.ok, expected.ok);
    if (expected.ok && actual.ok) {
      for (
        const field of ["tokens", "nodes", "edges", "symbols", "types"] as const
      ) {
        assertEquals(
          actual.program[field].join(","),
          expected.program[field].join(","),
        );
      }
    } else {
      assertEquals(
        actual.diagnostics.map((d) => d.record.join()).join("|"),
        expected.diagnostics.map((d) => d.record.join()).join("|"),
      );
    }
  }
}

Deno.test("GPU and CPU frontend sessions return byte-identical compact IR", async () => {
  if (
    typeof navigator === "undefined" ||
    navigator.gpu === undefined ||
    await navigator.gpu.requestAdapter() === null
  ) {
    return;
  }
  const built = compile(GRAMMAR, {
    name: "gpu_frontend_test",
    rootRule: "module",
    metadata: METADATA,
    targets: ["wasm"],
  });
  assert(built.bundle);
  const planFile = built.bundle.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(planFile);
  assert(planFile.encoding === "binary");
  const source = "let first = 1;\nlet second = 2;";
  const cpuFrontend = CpuFrontend.create(planFile.content);
  const cpu = cpuFrontend.ingest(source);
  assert(cpu.ok);
  const runtime = await WebGpuRuntime.create({ allowFallbackAdapter: true });
  let directlyCreatedFrontend: WebGpuFrontend | undefined;
  try {
    const planBytes = planFile.content.slice();
    const building = runtime.compileFrontend(planBytes);
    planBytes.fill(0);
    const frontend = await building;
    let invalidTimingMessage = "";
    try {
      await frontend.ingest(source, {
        stageTimings: "invalid",
      } as unknown as WebGpuFrontendOptions);
    } catch (error) {
      if (error instanceof Error) {
        invalidTimingMessage = error.message;
      }
    }
    assert(
      invalidTimingMessage.includes(
        "stageTimings must be 'collect' when provided",
      ),
      invalidTimingMessage,
    );
    const gpu = await frontend.ingest(source);
    assert(
      gpu.ok,
      gpu.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
    );
    assertEquals(gpu.program.tokens.join(","), cpu.program.tokens.join(","));
    assertEquals(gpu.program.nodes.join(","), cpu.program.nodes.join(","));
    assertEquals(gpu.program.edges.join(","), cpu.program.edges.join(","));
    assertEquals(gpu.program.symbols.join(","), cpu.program.symbols.join(","));
    assertEquals(gpu.program.types.join(","), cpu.program.types.join(","));
    assertEquals(gpu.timings.stagesMs, null);
    const profiledGpu = await frontend.ingest(source, {
      stageTimings: "collect",
    });
    assert(profiledGpu.ok);
    assertEquals(
      profiledGpu.program.tokens.join(","),
      cpu.program.tokens.join(","),
    );
    if (runtime.capabilities.hasTimestampQueries) {
      assert(profiledGpu.timings.stagesMs);
    }
    const residentUnits = new Uint16Array(source.length);
    for (let index = 0; index < source.length; index += 1) {
      residentUnits[index] = source.charCodeAt(index);
    }
    for (
      const [operation, expectedMessage] of [
        [
          () => frontend.ingest(source, { maxNodes: -1 }),
          "maxNodes must be a non-negative safe integer",
        ],
        [
          () => frontend.ingest(source, { lexerCapacityRecords: 0 }),
          "lexerCapacityRecords must be a positive safe integer",
        ],
        [
          () => frontend.ingestResident(residentUnits, { maxEdges: -1 }),
          "maxEdges must be a non-negative safe integer",
        ],
        [
          () =>
            frontend.ingestResident(residentUnits, {
              historyCapacityRecords: -1,
            }),
          "historyCapacityRecords must be a non-negative safe integer",
        ],
      ] as const
    ) {
      let message = "";
      try {
        await operation();
      } catch (error) {
        message = String(error);
      }
      assert(message.includes(expectedMessage), message);
    }
    const resident = await frontend.ingestResident(residentUnits, {
      historyCapacityRecords: 256,
    });
    let residentReuseMessage = "";
    try {
      await frontend.ingest(source);
    } catch (error) {
      if (error instanceof Error) {
        residentReuseMessage = error.message;
      } else {
        residentReuseMessage = String(error);
      }
    }
    assert(
      residentReuseMessage.includes(
        "resident result must be disposed",
      ),
      residentReuseMessage,
    );
    const residentReadback = runtime.device.createBuffer({
      size: resident.layout.byteLength,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const encoder = runtime.device.createCommandEncoder();
      encoder.copyBufferToBuffer(
        resident.buffer,
        0,
        residentReadback,
        0,
        resident.layout.byteLength,
      );
      runtime.device.queue.submit([encoder.finish()]);
      await residentReadback.mapAsync(GPUMapMode.READ);
      const mapped = residentReadback.getMappedRange();
      const header = new Uint32Array(mapped);
      const records = new Int32Array(mapped);
      assertEquals(header[resident.layout.statusWord], 0);
      assertEquals(
        header[resident.layout.tokenCountWord],
        cpu.program.tokens.length / 4,
      );
      assertEquals(
        header[resident.layout.nodeCountWord],
        cpu.program.nodes.length / 8,
      );
      assertEquals(
        header[resident.layout.edgeCountWord],
        cpu.program.edges.length / 4,
      );
      assertEquals(
        records.subarray(
          resident.layout.tokenOffsetWords,
          resident.layout.tokenOffsetWords +
            header[resident.layout.tokenCountWord] * 4,
        ).join(","),
        cpu.program.tokens.join(","),
      );
      assertEquals(
        records.subarray(
          resident.layout.nodeOffsetWords,
          resident.layout.nodeOffsetWords +
            header[resident.layout.nodeCountWord] * 8,
        ).join(","),
        cpu.program.nodes.join(","),
      );
      assertEquals(
        records.subarray(
          resident.layout.edgeOffsetWords,
          resident.layout.edgeOffsetWords +
            header[resident.layout.edgeCountWord] * 4,
        ).join(","),
        cpu.program.edges.join(","),
      );
      residentReadback.unmap();
    } finally {
      resident.dispose();
      residentReadback.destroy();
    }
    const queuedResident = await frontend.ingestResident(residentUnits);
    queuedResident.dispose();
    const afterResidentReuse = await frontend.ingest(source);
    assert(afterResidentReuse.ok);
    assertEquals(
      afterResidentReuse.program.tokens.join(","),
      cpu.program.tokens.join(","),
    );

    const longGrammar = String.raw`
      skip WS = /[ \t\r\n]+/ ;
      module = chunks:chunk* ;
      chunk = values:"x"* ";" ;
    `;
    const longMetadata = parseMetadata(JSON.stringify({
      version: 2,
      gpuFrontend: {
        version: 3,
        throughput: "strict",
        root: "module",
        islands: [
          { rule: "module", boundary: { kind: "root" } },
          {
            rule: "chunk",
            boundary: { kind: "terminated", terminal: ";" },
          },
        ],
        semantics: { rules: {} },
      },
    }));
    const longBuilt = compile(longGrammar, {
      name: "gpu_long_region_test",
      rootRule: "module",
      metadata: longMetadata,
      targets: ["wasm"],
    });
    assert(
      longBuilt.bundle,
      longBuilt.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
    );
    const longPlanFile = longBuilt.bundle.files.find((file) =>
      file.path === "wasm/parser.plan"
    );
    assert(longPlanFile);
    assert(longPlanFile.encoding === "binary");
    const longInspection = inspectGpuFrontendPlan(longPlanFile.content);
    assert(longInspection);
    assertEquals(longInspection.parallelLongRegionIslands, 1);
    const longSource = `${"x ".repeat(4096)};`;
    const cpuLongFrontend = CpuFrontend.create(longPlanFile.content);
    const cpuLong = cpuLongFrontend.ingest(longSource);
    assert(cpuLong.ok);
    const longFrontend = await runtime.compileFrontend(longPlanFile.content);
    const gpuLong = await longFrontend.ingest(longSource);
    assert(
      gpuLong.ok,
      gpuLong.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
    );
    const chunk = `${"x ".repeat(257)};`;
    for (
      const sample of [
        // A seven-group grid selects slots 31, 32 and 33. The second grid
        // selects slot 255 in group zero, the final bit of the last word.
        `${";".repeat(222)}${chunk.repeat(2)};;;;;;${chunk}`,
        `${";".repeat(65_534)}${"x".repeat(256)};`,
        ";",
        "",
        ";\n",
        "\nx ;",
        // Keep the reserved hierarchy large while its live population shrinks.
        `${" ".repeat(longSource.length - 1)};`,
        `;${" ".repeat(longSource.length - 1)}`,
        `${" ".repeat(longSource.length - 3)}x ;`,
      ]
    ) {
      const expected = cpuLongFrontend.ingest(sample);
      const actual = await longFrontend.ingest(sample, {
        stageTimings: "collect",
      });
      assert(expected.ok);
      assert(actual.ok);
      const stages = actual.timings.stagesMs;
      if (stages !== null) {
        assert("contraction_0" in stages);
        assert(!("contraction_1" in stages));
        assert(!("reachability_0" in stages));
        assertEquals("long_contraction" in stages, sample.length > 256);
        assertEquals("emit_long_regions" in stages, sample.length > 256);
      }
      for (const section of ["tokens", "nodes", "edges"] as const) {
        const words = actual.program[section];
        const reference = expected.program[section];
        assertEquals(words.length, reference.length);
        assert(words.every((word, i) => word === reference[i]), section);
        // Returned arrays must survive unmapping and reuse of a larger slot.
        assertEquals(
          gpuLong.program[section].join(","),
          cpuLong.program[section].join(","),
        );
      }
    }

    // An accepted root prefix reports its first unused syntax token even when
    // a failed long child reached EOF. Cover reserved padding and full capacity.
    const unterminated = "x ".repeat(512);
    const paddingLength = longSource.length - unterminated.length;
    for (
      const [malformed, expectedRecord] of [
        [
          unterminated + " ".repeat(paddingLength),
          [3, 0, 1, 0, 1, 1, 0, 0],
        ],
        [
          " ".repeat(paddingLength) + unterminated,
          [3, paddingLength, paddingLength + 1, 0, 1, 1, 0, 0],
        ],
        [unterminated, [3, 0, 1, 0, 1, 1, 0, 0]],
        [`;${unterminated}`, [3, 1, 2, 1, 1, 1, 0, 0]],
      ] as const
    ) {
      const cpuFailure = cpuLongFrontend.ingest(malformed);
      const gpuFailure = await longFrontend.ingest(malformed, {
        stageTimings: "collect",
      });
      assert(!cpuFailure.ok);
      assert(!gpuFailure.ok);
      assertEquals(
        cpuFailure.diagnostics[0].record.join(","),
        expectedRecord.join(","),
      );
      assertEquals(
        gpuFailure.diagnostics[0].record.join(","),
        expectedRecord.join(","),
      );
    }

    const tokenCount = cpu.program.tokens.length / 4;
    const nodeCount = cpu.program.nodes.length / 8;
    const edgeCount = cpu.program.edges.length / 4;
    for (
      const [cpuOptions, gpuOptions] of [
        [
          { maxTokens: tokenCount - 1 },
          { lexerCapacityRecords: tokenCount - 1 },
        ],
        [{ maxNodes: nodeCount - 1 }, { maxNodes: nodeCount - 1 }],
        [{ maxEdges: edgeCount - 1 }, { maxEdges: edgeCount - 1 }],
      ] as const
    ) {
      const cpuCapacity = cpuFrontend.ingest(source, cpuOptions);
      const gpuCapacity = await frontend.ingest(source, gpuOptions);
      assert(!cpuCapacity.ok);
      assert(!gpuCapacity.ok);
      assertEquals(
        gpuCapacity.diagnostics[0].record.join(","),
        cpuCapacity.diagnostics[0].record.join(","),
      );
    }

    // Even contraction budgets must preserve summaries during root linking.
    const groups = recursiveGroupPlan().plan.content;
    const cpuGroups = CpuFrontend.create(groups);
    const gpuGroups = await runtime.compileFrontend(groups);
    // With no output space the saved match needs a retry. The public error
    // must still describe the requested node limit.
    const empty = { maxNodes: 0, maxEdges: 0 };
    const limited = await gpuGroups.ingest("((aa))", empty);
    assert(!limited.ok);
    assertEquals(limited.diagnostics[0].code, "GPU_FRONTEND_NODE_CAPACITY");
    assertEquals(
      limited.diagnostics[0].record.join(","),
      cpuGroups.ingest("((aa))", empty).diagnostics[0].record.join(","),
    );
    const longValue = "y".repeat(300);
    const incomplete = `x(${"v".repeat(300)}) z`;
    await compareIslandCases(cpuGroups, gpuGroups, [
      ["?(x) ?) (", false],
      ["😀(x) )(", false],
      [")".repeat(4096), false],
      ["(x)", true],
      ["(x)((x))", true],
      ["(x)".repeat(300), true],
      ["(x)(x)s(x)(x)(x)", true],
      ["(((x)))", false],
      // A longer match wins. Equal one-token choices reject the path.
      ["(w)", true],
      ["(w w!)", true],
      ["(b)", false],
      ["(b!)", false],
      ["(aa)", false],
      ["(aa!)", true],
      // A shared start or a second predecessor must keep both locators.
      ["(!b)(! w w)(w)", true],
      // At the last round, only the direct alternatives are available.
      ["((aa))((b))(aa!)", true],
      // A parallel leaf costs one round, even when it fills several chunks.
      [`(  ${longValue})`, true],
      [`(y)( ${longValue})(y)`, true],
      ["((y))", false],
      [`((${longValue}))`, false],
      [`(x)(x)((${longValue}))`, false],
      // On exhaustion retain the last token's incoming state across trivia.
      [incomplete, false],
      [incomplete + " ".repeat(20), false],
      [incomplete + "z", true],
    ]);
    gpuGroups.dispose();

    const cases: [string, string[], [string, boolean][]][] = [
      // A recursive root can start inside a group. Declaration order must
      // not put a leaf before its wrapper at the same token.
      [
        'module = group ; group = "(" ("!" module | child?) ")" ; child = leaf ; leaf = "a" "b" ;',
        ["group", "leaf", "child"],
        [
          ["(ab)", true],
          ["(a b )", true],
          ["(!())", true],
          ["(!(ab))", false],
          ["(a)", false],
          ["(!)", false],
        ],
      ],
      // A child whose limit depends on which competing parent wins.
      [
        'module = group "!" | sibling ; group = "(" wrapper ; sibling = "(" wrapper "q" ; wrapper = "a" leaf ; leaf = "x" ")" "!"? ;',
        ["group", "sibling", "wrapper", "leaf"],
        [["(ax)!", true], ["(ax)!q", true], ["( ax ) ! q", true], [
          "(ax)",
          false,
        ]],
      ],
      [
        'module = maybe ; maybe = group "x" | "(" "a" ")" ; group = maybe ;',
        ["maybe", "group"],
        [["(a)", true], [" ( a )  ", true], ["(a)x", true], ["(a)xx", false]],
      ],
      [MIXED_CYCLE, ["maybe", "group"], [["(a)!", true], ["( a ) !", true], [
        "(a)",
        false,
      ]]],
      [
        'module = group "x" | tail ; group = "(" module ; tail = "a" ")" "x"? ;',
        ["group", "tail"],
        [["(a)x", true], ["(a) x", true], ["(a)xx", false]],
      ],
      // A failed suffix must retain the final iteration's diagnostic.
      ['module = stmt+ "z" ; stmt = "a" ;', ["stmt"], [["aaaz", true], [
        "aaaa",
        false,
      ], ["a ".repeat(310), false]]],
      [
        'module = first group "!" ; first = "x"+ (second extra)? ; group = second ; second = "(" "a" ")" ("!" "b")? ; extra = "!" ;',
        ["first", "group", "second", "extra"],
        [["xxx(a)!", true], ["x".repeat(300) + "(a)!", true], ["x(a)", false]],
      ],
      ['module = left* ; left = right "?" | "a" ; right = left "!" | "b" ;', [
        "left",
        "right",
      ], [["a", true], ["b?", true], ["a!?", false], ["a!", false]]],
    ];
    for (const [grammar, rules, samples] of cases) {
      const plan = islandPlan(grammar, rules);
      const gpu = await runtime.compileFrontend(plan);
      await compareIslandCases(CpuFrontend.create(plan), gpu, samples);
      gpu.dispose();
      // Each fixture owns its plan. Release the shared lexer slot as well.
      (await runtime.compileLexer(plan)).dispose();
    }

    const branches = islandPlan(BRANCHED, BRANCHES, 33);
    const gpuBranches = await runtime.compileFrontend(branches);
    await compareIslandCases(CpuFrontend.create(branches), gpuBranches, [
      ["x".repeat(16) + "! ?", true],
      ["x".repeat(16) + "?".repeat(17), false],
      ["x".repeat(17), false],
    ]);
    gpuBranches.dispose();

    const gpuDuckPlan = await examplePlan("gpu-duck");
    const gpuDuckSource = await Deno.readTextFile(
      new URL("../examples/gpu-duck/programs/example.duck", import.meta.url),
    );
    const gpuDuckInspection = inspectGpuFrontendPlan(gpuDuckPlan);
    assert(gpuDuckInspection);
    assertEquals(gpuDuckInspection.throughput, "general");
    assertEquals(gpuDuckInspection.rootLoopIsland, 2);
    assertEquals(gpuDuckInspection.contractionRounds, 33);
    const cpuDuck = CpuFrontend.create(gpuDuckPlan).ingest(gpuDuckSource);
    assert(cpuDuck.ok);
    const gpuDuckFrontend = await runtime.compileFrontend(gpuDuckPlan);
    const gpuDuck = await gpuDuckFrontend.ingest(gpuDuckSource);
    assert(
      gpuDuck.ok,
      gpuDuck.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
    );
    assertEquals(
      gpuDuck.program.tokens.join(","),
      cpuDuck.program.tokens.join(","),
    );
    assertEquals(
      gpuDuck.program.nodes.join(","),
      cpuDuck.program.nodes.join(","),
    );
    assertEquals(
      gpuDuck.program.edges.join(","),
      cpuDuck.program.edges.join(","),
    );
    assertEquals(
      gpuDuck.program.symbols.join(","),
      cpuDuck.program.symbols.join(","),
    );
    assertEquals(
      gpuDuck.program.types.join(","),
      cpuDuck.program.types.join(","),
    );
    const signatures = nestedDuckSignatures();
    const expected = CpuFrontend.create(gpuDuckPlan).ingest(signatures);
    assert(expected.ok);
    const actual = await gpuDuckFrontend.ingest(signatures, {
      lexerCapacityRecords: expected.program.tokens.length / 4,
    });
    assert(actual.ok);
    for (const field of ["tokens", "nodes", "edges"] as const) {
      assertEquals(
        actual.program[field].join(","),
        expected.program[field].join(","),
      );
    }
    for (const declarationCount of [0, 1, 1024]) {
      const declarations: string[] = [];
      for (let index = 0; index < declarationCount; index += 1) {
        declarations.push(`let value_${index} = ${index % 1000};\n`);
      }
      const broadSource = "module Bench where\n\ndeclare operators {\n};\n\n" +
        declarations.join("") +
        "\nreturn {};\n";
      const cpuBroad = CpuFrontend.create(gpuDuckPlan).ingest(broadSource);
      const gpuBroad = await gpuDuckFrontend.ingest(broadSource);
      assert(cpuBroad.ok);
      assert(gpuBroad.ok);
      assertEquals(
        gpuBroad.program.tokens.join(","),
        cpuBroad.program.tokens.join(","),
      );
      assertEquals(
        gpuBroad.program.nodes.join(","),
        cpuBroad.program.nodes.join(","),
      );
      assertEquals(
        gpuBroad.program.edges.join(","),
        cpuBroad.program.edges.join(","),
      );
    }
    for (
      const malformed of [
        gpuDuckSource.replace("return {", "return ["),
        gpuDuckSource.trimEnd().slice(0, -1),
        gpuDuckSource + "\n~",
      ]
    ) {
      const cpuFailure = CpuFrontend.create(gpuDuckPlan).ingest(malformed);
      const gpuFailure = await gpuDuckFrontend.ingest(malformed);
      assert(!cpuFailure.ok);
      assert(!gpuFailure.ok);
      assertEquals(
        gpuFailure.diagnostics[0].record.join(","),
        cpuFailure.diagnostics[0].record.join(","),
      );
    }
    const unicodeSource = gpuDuckSource.replace('"hello"', '"😀"');
    const cpuUnicode = CpuFrontend.create(gpuDuckPlan).ingest(unicodeSource);
    const gpuUnicode = await gpuDuckFrontend.ingest(unicodeSource);
    assert(cpuUnicode.ok);
    assert(gpuUnicode.ok);
    assertEquals(
      gpuUnicode.program.tokens.join(","),
      cpuUnicode.program.tokens.join(","),
    );
    assertEquals(
      gpuUnicode.program.nodes.join(","),
      cpuUnicode.program.nodes.join(","),
    );
    assertEquals(
      gpuUnicode.program.edges.join(","),
      cpuUnicode.program.edges.join(","),
    );

    const funcfuckPlan = await examplePlan("funcfuck");
    const cpuFuncfuckFrontend = CpuFrontend.create(funcfuckPlan);
    const gpuFuncfuckFrontend = await runtime.compileFrontend(funcfuckPlan);
    const longReference = (depth: number) =>
      `def a = inc; def b = ${"(".repeat(depth)}a${")".repeat(depth)}; ` +
      "emit [1] => a;".repeat(32);
    for (
      const source of [
        await Deno.readTextFile(
          new URL(
            "../examples/funcfuck/programs/pipeline.ff",
            import.meta.url,
          ),
        ),
        await Deno.readTextFile(
          new URL(
            "../examples/funcfuck/programs/fanout.ff",
            import.meta.url,
          ),
        ),
        await Deno.readTextFile(
          new URL(
            "../examples/funcfuck/programs/window.ff",
            import.meta.url,
          ),
        ),
        `emit [1] => ${"(".repeat(16)}id${")".repeat(16)};`,
        `def a = ${"(".repeat(32)}inc${")".repeat(32)};`,
        longReference(31),
      ]
    ) {
      const cpuFuncfuck = cpuFuncfuckFrontend.ingest(source);
      const gpuFuncfuck = await gpuFuncfuckFrontend.ingest(source);
      assert(cpuFuncfuck.ok);
      assert(gpuFuncfuck.ok);
      assertEquals(
        gpuFuncfuck.program.tokens.join(","),
        cpuFuncfuck.program.tokens.join(","),
      );
      assertEquals(
        gpuFuncfuck.program.nodes.join(","),
        cpuFuncfuck.program.nodes.join(","),
      );
      assertEquals(
        gpuFuncfuck.program.edges.join(","),
        cpuFuncfuck.program.edges.join(","),
      );
      assertEquals(
        gpuFuncfuck.program.symbols.join(","),
        cpuFuncfuck.program.symbols.join(","),
      );
      assertEquals(
        gpuFuncfuck.program.types.join(","),
        cpuFuncfuck.program.types.join(","),
      );
    }
    for (
      const malformed of [
        "emit [1) => id;",
        "emit [1 => id;",
        "emit 1] => id;",
        `def a = ${"(".repeat(33)}inc${")".repeat(33)};`,
        longReference(32),
      ]
    ) {
      const cpuFailure = cpuFuncfuckFrontend.ingest(malformed);
      const gpuFailure = await gpuFuncfuckFrontend.ingest(malformed);
      assert(!cpuFailure.ok);
      assert(!gpuFailure.ok);
      assertEquals(
        gpuFailure.diagnostics[0].record.join(","),
        cpuFailure.diagnostics[0].record.join(","),
      );
    }
    for (
      const source of [
        "def a = id; def a = id; emit [1] => a;",
        "emit [1] => missing;",
        "def a = b; def b = a; emit [1] => a;",
        "emit [2147483648] => id;",
        "emit [1] => repeat(-1, id);",
      ]
    ) {
      const cpuFailure = cpuFuncfuckFrontend.ingest(source);
      const gpuFailure = await gpuFuncfuckFrontend.ingest(source);
      assert(!cpuFailure.ok);
      assert(!gpuFailure.ok);
      assertEquals(
        gpuFailure.diagnostics.map((diagnostic) => diagnostic.record.join(","))
          .join("|"),
        cpuFailure.diagnostics.map((diagnostic) => diagnostic.record.join(","))
          .join("|"),
      );
    }
    longFrontend.dispose();
    gpuDuckFrontend.dispose();
    gpuFuncfuckFrontend.dispose();
    frontend.dispose();
    let disposedMessage = "";
    try {
      await frontend.ingest(source);
    } catch (error) {
      if (error instanceof Error) {
        disposedMessage = error.message;
      }
    }
    assert(disposedMessage.includes("has been disposed"), disposedMessage);
    directlyCreatedFrontend = await WebGpuFrontend.create(
      runtime,
      planFile.content,
    );
  } finally {
    runtime.dispose();
  }
  assert(directlyCreatedFrontend);
  assertEquals(directlyCreatedFrontend.isDisposed, true);
});

Deno.test("GPU frontend releases its lexer when runtime lease acquisition fails", async () => {
  if (
    typeof navigator === "undefined" ||
    navigator.gpu === undefined ||
    await navigator.gpu.requestAdapter() === null
  ) {
    return;
  }
  const built = compile(GRAMMAR, {
    name: "gpu_frontend_lease_test",
    rootRule: "module",
    metadata: METADATA,
    targets: ["wasm"],
  });
  assert(built.bundle);
  const planFile = built.bundle.files.find((file) =>
    file.path === "wasm/parser.plan"
  );
  assert(planFile);
  assert(planFile.encoding === "binary");
  const runtime = await WebGpuRuntime.create({ allowFallbackAdapter: true });
  const acquireLease = runtime.acquireLease;
  const failure = new Error("runtime lease rejected");
  try {
    for (const resident of [false, true]) {
      const frontend = await runtime.compileFrontend(planFile.content);
      const lexer = await runtime.compileLexer(planFile.content);
      runtime.acquireLease = () => Promise.reject(failure);
      let caught: unknown;
      try {
        if (resident) {
          await frontend.ingestResident("let value = 1;");
        } else {
          await frontend.ingest("let value = 1;");
        }
      } catch (error) {
        caught = error;
      } finally {
        runtime.acquireLease = acquireLease;
      }
      assertEquals(caught, failure);
      // Disposal rejects if the failed call retained an integrated lexer lease.
      lexer.dispose();
      frontend.dispose();
    }
  } finally {
    runtime.acquireLease = acquireLease;
    runtime.dispose();
  }
});

Deno.test("GPU frontend eligibility failures use stable diagnostics", () => {
  const cases = [
    {
      source: `
        module = "x" module? ;
      `,
      gpuFrontend: {
        version: 3,
        root: "module",
        islands: [{ rule: "module", boundary: { kind: "root" } }],
        semantics: { rules: {} },
      },
      code: "GPU_FRONTEND_RESIDUAL_RECURSION",
    },
    {
      source: `
        contextual WORD = "word" ;
        token IDENT = /[a-z]+/ ;
        module = IDENT ;
      `,
      gpuFrontend: {
        version: 3,
        root: "module",
        islands: [{ rule: "module", boundary: { kind: "root" } }],
        semantics: { rules: {} },
      },
      code: "GPU_FRONTEND_CONTEXTUAL_TERMINAL",
    },
    {
      source: `module = value:"x" ;`,
      gpuFrontend: {
        version: 3,
        root: "module",
        islands: [{ rule: "module", boundary: { kind: "root" } }],
        semantics: {
          rules: {
            module: {
              opcode: "invented-opcode",
              fields: { missing: "value" },
            },
          },
        },
      },
      code: "GPU_FRONTEND_INVALID_SEMANTIC_OPCODE",
    },
    {
      source: `module = "x" ;`,
      gpuFrontend: {
        version: 3,
        root: "module",
        islands: [{ rule: "module", boundary: { kind: "root" } }],
        semantics: { rules: {} },
        limits: { maxLexerStates: 1 },
      },
      code: "GPU_FRONTEND_LEXER_STATE_LIMIT",
    },
    {
      source: `module = "x" ;`,
      gpuFrontend: {
        version: 3,
        root: "module",
        islands: [{ rule: "module", boundary: { kind: "root" } }],
        semantics: { rules: {} },
        limits: { maxContractionRounds: 34 },
      },
      code: "GPU_FRONTEND_CONTRACTION_ROUND_LIMIT",
    },
    {
      source: `module = "x" ;`,
      gpuFrontend: {
        version: 3,
        throughput: "strict",
        root: "module",
        islands: [{ rule: "module", boundary: { kind: "root" } }],
        semantics: { rules: {} },
      },
      code: "GPU_FRONTEND_STRICT_ROOT_LOOP",
    },
    {
      source: `
        module = first second ;
        first = "(" ")" ;
        second = ")" "]" ;
      `,
      gpuFrontend: {
        version: 3,
        root: "module",
        islands: [
          { rule: "module", boundary: { kind: "root" } },
          {
            rule: "first",
            boundary: { kind: "paired", open: "(", close: ")" },
          },
          {
            rule: "second",
            boundary: { kind: "paired", open: ")", close: "]" },
          },
        ],
        semantics: { rules: {} },
      },
      code: "GPU_FRONTEND_AMBIGUOUS_STRUCTURAL_TERMINAL",
    },
  ] as const;
  for (const testCase of cases) {
    const result = compile(testCase.source, {
      name: "ineligible",
      rootRule: "module",
      targets: ["wasm"],
      metadata: parseMetadata(JSON.stringify({
        version: 2,
        gpuFrontend: testCase.gpuFrontend,
      })),
    });
    assert(
      result.diagnostics.some((diagnostic) =>
        diagnostic.code === testCase.code
      ),
      `${testCase.code}: ${
        result.diagnostics.map((diagnostic) => diagnostic.code).join(",")
      }`,
    );
  }
});
