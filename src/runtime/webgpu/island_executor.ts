import { checkStrictIslandShape, leadingIslandSlots } from "../island_plan.ts";
import type { CompactFrontendProgram } from "./frontend.ts";
import { GpuFrontendCapacityError } from "./frontend_capacity.ts";
import {
  GPU_FRONTEND_CANDIDATE_WORDS as CANDIDATE_WORDS,
  GPU_FRONTEND_DIAGNOSTIC_DELIMITER as STATUS_DELIMITER,
  GPU_FRONTEND_DIAGNOSTIC_EDGE_CAPACITY as STATUS_EDGE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_HISTORY_CAPACITY as STATUS_HISTORY_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_LEXICAL as STATUS_LEXICAL,
  GPU_FRONTEND_DIAGNOSTIC_NODE_CAPACITY as STATUS_NODE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_SYNTAX as STATUS_SYNTAX,
  GPU_FRONTEND_DIAGNOSTIC_TOKEN_CAPACITY as STATUS_TOKEN_CAPACITY,
  GPU_FRONTEND_EDGE_WORDS as EDGE_WORDS,
  GPU_FRONTEND_HEADER_WORDS as HEADER_WORDS,
  GPU_FRONTEND_NODE_WORDS as NODE_WORDS,
  GPU_FRONTEND_STATUS_SUCCESS as STATUS_SUCCESS,
  GPU_FRONTEND_TOKEN_WORDS as TOKEN_WORDS,
  type GpuFrontendDiagnosticRecord,
  type GpuFrontendPlan,
  MAX_CONTRACTION_ROUNDS,
  MAX_PARALLEL_CHUNK_STATES,
  tokenDiagnostics,
} from "./frontend_contract.ts";
import { GPU_LEX_STAGE_LABELS, type WebGpuLexer } from "./lexer.ts";

const DISPATCH_PARAM_BYTES = 256;
const GRID_WIDTH = 65_535;
const MAX_EXECUTION_DISPATCHES = 256;
const PIPELINE_FEATURES = {
  classify: "core",
  structure_tree_leaves: "delimiters",
  structure_tree_level: "delimiters",
  match_delimiters: "delimiters",
  validate_delimiters: "delimiters",
  structure: "core",
  regions: "core",
  contract_regions: "core",
  contract_long_regions: "longRegions",
  root_chain_init: "rootChain",
  root_chain_start: "rootChain",
  root_chain_link: "rootChain",
  root_chain_finalize: "rootChain",
  root_chain_jump: "rootChain",
  root_chain_aggregate: "rootChain",
  contract_root: "core",
  validate_root: "core",
  select_root_chain: "rootChain",
  reachability: "nested",
  scan_level: "core",
  add_scan_offsets: "core",
  finalize_offsets: "core",
  emit_root_events: "core",
  emit: "core",
  emit_long_regions: "longRegions",
} as const;
type PipelineFeatures = Readonly<
  Record<
    (typeof PIPELINE_FEATURES)[keyof typeof PIPELINE_FEATURES],
    boolean
  >
>;
const INDIRECT_CANDIDATE_DOMAIN_OFFSET = 0;
const INDIRECT_CANDIDATE_WORKGROUP_OFFSET = 3 * Uint32Array.BYTES_PER_ELEMENT;
const INDIRECT_ROOT_CHAIN_OFFSET = 6 * Uint32Array.BYTES_PER_ELEMENT;
const INDIRECT_ALLOCATION_SCAN_OFFSET = 9 * Uint32Array.BYTES_PER_ELEMENT;
const INDIRECT_BUFFER_WORDS = 12;
const LONG_REGION_THRESHOLD = 256;
const SCAN_BLOCK_SIZE = 1024;
const ERROR_SENTINEL = new Uint32Array([0xffffffff]);

export interface GpuIslandExecution {
  readonly status: number;
  readonly program: CompactFrontendProgram | null;
  readonly diagnostics: GpuFrontendDiagnosticRecord[];
  readonly submitAndReadbackMs: number;
  readonly stagesMs: Readonly<Record<string, number>> | null;
}

export interface GpuResidentIslandExecution {
  readonly buffer: GPUBuffer;
  readonly byteLength: number;
  readonly headerWords: number;
  readonly tokenCapacity: number;
  readonly nodeCapacity: number;
  readonly edgeCapacity: number;
  readonly tokenOffsetWords: number;
  readonly nodeOffsetWords: number;
  readonly edgeOffsetWords: number;
  readonly submitMs: number;
  release(): void;
}

interface SizedExecutionBuffer {
  readonly buffer: GPUBuffer;
  readonly bytes: number;
}

interface DispatchSchedule {
  readonly tokenCapacity: number;
  readonly scratchWords: number;
  readonly dispatches: readonly IslandDispatch[];
}

interface ExecutionSlot {
  schedule?: DispatchSchedule;
  arena: SizedExecutionBuffer | null;
  candidates: SizedExecutionBuffer | null;
  candidateTail: SizedExecutionBuffer | null;
  scratch: SizedExecutionBuffer | null;
  staging: SizedExecutionBuffer | null;
  params: SizedExecutionBuffer | null;
  indirect: SizedExecutionBuffer | null;
  bindGroup: GPUBindGroup | null;
  bgRecords: GPUBuffer | null;
  bgSource: GPUBuffer | null;
  bgArena: GPUBuffer | null;
  bgMetadata: GPUBuffer | null;
  bgCandidates: GPUBuffer | null;
  bgScratch: GPUBuffer | null;
  bgParams: GPUBuffer | null;
  bgCandidateTail: GPUBuffer | null;
  readonly headerScratch: Uint32Array<ArrayBuffer>;
  readonly dispatchParamsScratch: Uint32Array<ArrayBuffer>;
  residentHeld: boolean;
  querySet: GPUQuerySet | null;
  queryResolve: GPUBuffer | null;
}

interface IslandDispatch {
  readonly entryPoint: keyof typeof PIPELINE_FEATURES;
  readonly label: string;
  readonly workgroups: number;
  readonly params: readonly number[];
  readonly indirectOffset?: number;
}

interface ScanLevel {
  readonly count: number;
  readonly inputOffset: number;
  readonly outputOffset: number;
  readonly blockSumsOffset: number;
}

interface ScanLayout {
  readonly levels: readonly ScanLevel[];
  readonly firstOutputOffset: number;
  readonly totalOffset: number;
  readonly words: number;
}

interface StructuralLayout {
  readonly scan: ScanLayout;
  readonly treeOffset: number;
  readonly treeLeaves: number;
  readonly words: number;
}

function scanLayout(count: number, firstOutputOffset = 0): ScanLayout {
  const levels: ScanLevel[] = [];
  let words = firstOutputOffset + count;
  let levelCount = count;
  let inputOffset = -1;
  let outputOffset = firstOutputOffset;
  while (true) {
    const blockCount = Math.ceil(levelCount / SCAN_BLOCK_SIZE);
    const blockSumsOffset = words;
    words += blockCount;
    levels.push({
      count: levelCount,
      inputOffset,
      outputOffset,
      blockSumsOffset,
    });
    if (blockCount === 1) {
      return {
        levels,
        firstOutputOffset,
        totalOffset: blockSumsOffset,
        words,
      };
    }
    inputOffset = blockSumsOffset;
    levelCount = blockCount;
    outputOffset = words;
    words += levelCount;
  }
}

function structuralLayout(
  tokenCount: number,
  matchesDelimiters: boolean,
): StructuralLayout {
  const scan = scanLayout(Math.max(1, tokenCount));
  if (!matchesDelimiters) {
    return { scan, treeOffset: scan.words, treeLeaves: 0, words: scan.words };
  }
  let treeLeaves = 1;
  while (treeLeaves < Math.max(1, tokenCount)) {
    treeLeaves *= 2;
  }
  const treeOffset = scan.words;
  return {
    scan,
    treeOffset,
    treeLeaves,
    words: treeOffset + treeLeaves * 2,
  };
}

// Each prefix scan walks up the block-sum levels, then propagates offsets
// down from the parent. Modes 0 and 1 use the indirect allocation grid.
function appendScan(
  dispatches: IslandDispatch[],
  label: string,
  scan: ScanLayout,
  mode: 0 | 1 | 3 | 4 | 5,
): void {
  const allocation = mode === 0 || mode === 1;
  for (let level = 0; level < scan.levels.length; level++) {
    const { count, inputOffset, outputOffset, blockSumsOffset } =
      scan.levels[level];
    let scanMode = 2;
    let indirectOffset: number | undefined;
    if (level === 0) {
      scanMode = mode;
      if (allocation) indirectOffset = INDIRECT_ALLOCATION_SCAN_OFFSET;
    } else if (allocation && level === 1) {
      scanMode = 6;
    }
    dispatches.push({
      entryPoint: "scan_level",
      label: `${label}_scan_${level}`,
      workgroups: Math.max(1, Math.ceil(count / SCAN_BLOCK_SIZE)),
      params: [0, count, inputOffset, outputOffset, blockSumsOffset, scanMode],
      indirectOffset,
    });
  }
  for (let level = scan.levels.length - 2; level >= 0; level--) {
    const { count, outputOffset } = scan.levels[level];
    const parentOffset = scan.levels[level + 1].outputOffset;
    let addMode: number = mode;
    let indirectOffset: number | undefined;
    if (allocation) {
      if (level === 0) indirectOffset = INDIRECT_ALLOCATION_SCAN_OFFSET;
      else if (level === 1) addMode = 6;
      else addMode = 2;
    }
    dispatches.push({
      entryPoint: "add_scan_offsets",
      label: `${label}_add_${level}`,
      workgroups: Math.max(1, Math.ceil(count / SCAN_BLOCK_SIZE)),
      params: [0, count, 0, outputOffset, 0, addMode, parentOffset],
      indirectOffset,
    });
  }
}

function islandDispatchLabels(
  rounds: number,
  chainRounds: number,
  tokenWorkgroups: number,
  regionWorkgroups: number,
  candidateSlots: number,
  candidateWorkgroups: number,
  candidateScan: ScanLayout,
  allocationScan: ScanLayout,
  structural: StructuralLayout,
  features: PipelineFeatures,
): readonly IslandDispatch[] {
  const longRegions = features.longRegions &&
    candidateScan.levels[0].count > LONG_REGION_THRESHOLD;
  let classifyMode = 0;
  if (features.delimiters) {
    classifyMode = 1;
  }
  const dispatches: IslandDispatch[] = [
    {
      entryPoint: "classify",
      label: "classify",
      workgroups: tokenWorkgroups,
      params: [0, 0, 0, 0, 0, classifyMode],
    },
  ];
  if (features.delimiters) {
    appendScan(dispatches, "structure", structural.scan, 3);
    dispatches.push({
      entryPoint: "structure_tree_leaves",
      label: "structure_tree_leaves",
      workgroups: Math.max(1, Math.ceil(structural.treeLeaves / 256)),
      params: [
        0,
        structural.scan.levels[0].count,
        structural.scan.firstOutputOffset,
        structural.treeOffset,
        structural.treeLeaves,
      ],
    });
    let parentCount = structural.treeLeaves / 2;
    while (parentCount >= 1) {
      let levels = 1;
      let topCount = parentCount;
      while (levels < 8 && topCount > 1) {
        topCount /= 2;
        levels += 1;
      }
      dispatches.push({
        entryPoint: "structure_tree_level",
        label: `structure_tree_${parentCount}`,
        workgroups: Math.max(1, Math.ceil(parentCount / 256)),
        params: [levels, parentCount, structural.treeOffset, 0],
      });
      if (topCount === 1) {
        break;
      }
      parentCount = topCount / 2;
    }
    dispatches.push(
      {
        entryPoint: "match_delimiters",
        label: "structure_match",
        workgroups: tokenWorkgroups,
        params: [
          0,
          structural.scan.levels[0].count,
          structural.scan.firstOutputOffset,
          structural.treeOffset,
          structural.treeLeaves,
        ],
      },
      {
        entryPoint: "validate_delimiters",
        label: "structure_validate_pairs",
        workgroups: tokenWorkgroups,
        params: [0],
      },
    );
  }
  dispatches.push(
    {
      entryPoint: "structure",
      label: "structure_validate",
      workgroups: 1,
      params: [0],
    },
  );
  appendScan(dispatches, "syntax", structural.scan, 4);
  appendScan(dispatches, "candidate", candidateScan, 5);
  dispatches.push({
    entryPoint: "regions",
    label: "regions",
    workgroups: regionWorkgroups,
    params: [
      0,
      candidateSlots,
      0,
      candidateScan.firstOutputOffset,
      candidateScan.totalOffset,
    ],
  });
  for (let round = 0; round < rounds; round += 1) {
    dispatches.push({
      entryPoint: "contract_regions",
      label: `contraction_${round}`,
      workgroups: candidateWorkgroups,
      params: [round],
      indirectOffset: INDIRECT_CANDIDATE_DOMAIN_OFFSET,
    });
    // A long leaf completes in round zero, just like a short leaf. Its
    // parent may consume that summary only on the following round.
    if (round === 0 && longRegions) {
      dispatches.push({
        entryPoint: "contract_long_regions",
        label: "long_contraction",
        workgroups: candidateWorkgroups,
        params: [0],
        indirectOffset: INDIRECT_CANDIDATE_WORKGROUP_OFFSET,
      });
    }
  }
  if (features.rootChain) {
    const chainOffset = structural.words;
    dispatches.push({
      entryPoint: "root_chain_init",
      label: "root_chain_init",
      workgroups: candidateWorkgroups,
      params: [rounds - 1, 0, chainOffset],
      indirectOffset: INDIRECT_CANDIDATE_DOMAIN_OFFSET,
    });
    dispatches.push(
      {
        entryPoint: "root_chain_start",
        label: "root_chain_start",
        workgroups: 1,
        params: [rounds - 1],
      },
      {
        entryPoint: "root_chain_link",
        label: "root_chain_link",
        workgroups: tokenWorkgroups,
        params: [rounds - 1, 0, chainOffset],
        indirectOffset: INDIRECT_ROOT_CHAIN_OFFSET,
      },
      {
        entryPoint: "root_chain_finalize",
        label: "root_chain_finalize",
        workgroups: tokenWorkgroups,
        params: [rounds - 1, 0, chainOffset],
        indirectOffset: INDIRECT_ROOT_CHAIN_OFFSET,
      },
    );
    for (let round = 0; round < chainRounds; round += 1) {
      dispatches.push({
        entryPoint: "root_chain_jump",
        label: `root_chain_${round}`,
        workgroups: tokenWorkgroups,
        params: [round, 0, chainOffset],
        indirectOffset: INDIRECT_ROOT_CHAIN_OFFSET,
      });
    }
    dispatches.push({
      entryPoint: "root_chain_aggregate",
      label: "root_chain_aggregate",
      workgroups: tokenWorkgroups,
      params: [chainRounds - 1, 0, chainOffset],
      indirectOffset: INDIRECT_ROOT_CHAIN_OFFSET,
    });
  }
  dispatches.push({
    entryPoint: "contract_root",
    label: "contract_root",
    workgroups: 1,
    params: [chainRounds - 1],
  });
  dispatches.push({
    entryPoint: "validate_root",
    label: "validate_root",
    workgroups: 1,
    params: [rounds - 1],
  });
  if (features.rootChain) {
    dispatches.push({
      entryPoint: "select_root_chain",
      label: "select_root_chain",
      workgroups: tokenWorkgroups,
      params: [chainRounds - 1, 0, structural.words],
      indirectOffset: INDIRECT_ROOT_CHAIN_OFFSET,
    });
  }
  for (let round = 0; features.nested && round + 1 < rounds; round += 1) {
    dispatches.push({
      entryPoint: "reachability",
      label: `reachability_${round}`,
      workgroups: candidateWorkgroups,
      params: [round],
      indirectOffset: INDIRECT_CANDIDATE_DOMAIN_OFFSET,
    });
  }
  for (const mode of [0, 1] as const) {
    let subject = "nodes";
    if (mode === 1) {
      subject = "edges";
    }
    appendScan(dispatches, `allocation_${subject}`, allocationScan, mode);
    dispatches.push({
      entryPoint: "finalize_offsets",
      label: `allocation_${subject}_finalize`,
      workgroups: candidateWorkgroups,
      params: [
        0,
        allocationScan.levels[0].count,
        0,
        allocationScan.firstOutputOffset,
        allocationScan.totalOffset,
        mode,
      ],
      indirectOffset: INDIRECT_CANDIDATE_DOMAIN_OFFSET,
    });
  }
  dispatches.push(
    {
      entryPoint: "emit_root_events",
      label: "emit_root_events",
      workgroups: tokenWorkgroups,
      params: [rounds - 1],
    },
    {
      entryPoint: "emit",
      label: "emit",
      workgroups: candidateWorkgroups,
      params: [rounds - 1],
      indirectOffset: INDIRECT_CANDIDATE_DOMAIN_OFFSET,
    },
  );
  if (longRegions) {
    dispatches.push({
      entryPoint: "emit_long_regions",
      label: "emit_long_regions",
      workgroups: candidateWorkgroups,
      params: [rounds - 1],
      indirectOffset: INDIRECT_CANDIDATE_WORKGROUP_OFFSET,
    });
  }
  return dispatches;
}

interface ExecutionLayout {
  readonly tokenCapacity: number;
  readonly nodeCapacity: number;
  readonly edgeCapacity: number;
  readonly tokenOffset: number;
  readonly nodeOffset: number;
  readonly edgeOffset: number;
  readonly delimiterOffset: number;
  readonly delimiterTerminalStackOffset: number;
  readonly delimiterIndexStackOffset: number;
  readonly rootFieldOffset: number;
  readonly candidateLookupOffset: number;
  readonly syntaxPrefixOffset: number;
  readonly arenaWords: number;
  readonly stagingWords: number;
}

// The shader reads the locator width from the execution header. Only pipeline
// objects and layouts are shared. Plan bytes and work buffers stay per session.
const DEVICE_KERNELS = new WeakMap<
  GPUDevice,
  ReturnType<typeof createIslandKernel>
>();

function createIslandKernel(device: GPUDevice) {
  const module = device.createShaderModule({
    code: buildIslandExecutorWgsl(device.adapterInfo?.isFallbackAdapter),
  });
  const bindings: GPUBufferBindingLayout[] = [
    { type: "read-only-storage" }, // compact records
    { type: "read-only-storage" }, // source units
    { type: "read-only-storage" }, // plan
    { type: "storage" }, // arena
    { type: "read-only-storage" }, // lexer metadata
    { type: "storage" }, // candidates
    { type: "storage" }, // scan scratch
    { type: "uniform", hasDynamicOffset: true, minBindingSize: 32 },
    { type: "storage" }, // candidate tail
  ];
  const bindGroupLayout = device.createBindGroupLayout({
    entries: bindings.map((buffer, binding) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer,
    })),
  });
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [bindGroupLayout],
  });
  const pipelines = new Map<string, Promise<GPUComputePipeline>>();
  return {
    bindGroupLayout,
    compile(entryPoint: string, scoped: boolean) {
      let key = entryPoint;
      if (scoped) key += ":scoped";
      let pending = pipelines.get(key);
      if (!pending) {
        pending = device.createComputePipelineAsync({
          layout: pipelineLayout,
          compute: {
            module,
            entryPoint,
            constants: { SCOPED: Number(scoped) },
          },
        }).catch((error) => {
          pipelines.delete(key);
          throw error;
        });
        pipelines.set(key, pending);
      }
      return pending;
    },
  };
}

export class GpuIslandExecutor {
  readonly device: GPUDevice;
  readonly plan: GpuFrontendPlan;
  readonly #pipelines: ReadonlyMap<string, GPUComputePipeline>;
  readonly #bindGroupLayout: GPUBindGroupLayout;
  readonly #planBuffer: GPUBuffer;
  readonly #features: PipelineFeatures;
  readonly #candidateMultiplicity: number;
  readonly #contractionRounds: number;
  readonly #slots = new Map<WebGpuLexer, ExecutionSlot>();

  private constructor(
    device: GPUDevice,
    plan: GpuFrontendPlan,
    pipelines: ReadonlyMap<string, GPUComputePipeline>,
    bindGroupLayout: GPUBindGroupLayout,
    planBuffer: GPUBuffer,
    features: PipelineFeatures,
    candidateMultiplicity: number,
  ) {
    this.device = device;
    this.plan = plan;
    this.#pipelines = pipelines;
    this.#bindGroupLayout = bindGroupLayout;
    this.#planBuffer = planBuffer;
    this.#features = features;
    this.#candidateMultiplicity = candidateMultiplicity;
    // Without grandchildren the root already selects every reachable node.
    this.#contractionRounds = 1;
    if (features.nested) {
      this.#contractionRounds = plan.statistics.contractionRounds;
    }
  }

  static async create(
    device: GPUDevice,
    plan: GpuFrontendPlan,
  ): Promise<GpuIslandExecutor> {
    if (device.limits.maxStorageBuffersPerShaderStage < 8) {
      throw new GpuFrontendCapacityError(
        "storageBindings",
        8,
        device.limits.maxStorageBuffersPerShaderStage,
      );
    }
    const {
      words: packedPlan,
      candidateMultiplicity,
      nested,
      longRegions,
      scoped,
      recursiveRoot,
    } = packPlan(plan);
    const planLimit = Math.min(
      device.limits.maxBufferSize,
      device.limits.maxStorageBufferBindingSize,
    );
    if (packedPlan.byteLength > planLimit) {
      throw new GpuFrontendCapacityError(
        "islandPlan",
        packedPlan.byteLength,
        planLimit,
      );
    }
    let kernel = DEVICE_KERNELS.get(device);
    if (!kernel) {
      kernel = createIslandKernel(device);
      DEVICE_KERNELS.set(device, kernel);
    }
    const enabled = {
      core: true,
      delimiters: plan.boundaries.some((boundary) =>
        boundary.kind === "paired" || boundary.kind === "separated"
      ),
      longRegions,
      rootChain: packedPlan[14] !== 0,
      nested,
    };
    const pipelines = new Map<string, GPUComputePipeline>();
    for (const [entryPoint, feature] of Object.entries(PIPELINE_FEATURES)) {
      if (!enabled[feature]) continue;
      // Only contraction and selection ever need the bounded call stack.
      const revisit = (scoped &&
        (entryPoint === "contract_regions" ||
          entryPoint === "reachability")) ||
        (recursiveRoot && entryPoint === "contract_root");
      pipelines.set(entryPoint, await kernel.compile(entryPoint, revisit));
    }
    const planBuffer = device.createBuffer({
      label: "baba gpu frontend island plan",
      size: packedPlan.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(
      planBuffer,
      0,
      packedPlan.buffer as ArrayBuffer,
      packedPlan.byteOffset,
      packedPlan.byteLength,
    );
    return new GpuIslandExecutor(
      device,
      plan,
      pipelines,
      kernel.bindGroupLayout,
      planBuffer,
      enabled,
      candidateMultiplicity,
    );
  }

  assertExecutionSlotAvailable(lexer: WebGpuLexer): void {
    const slot = this.#slots.get(lexer);
    if (slot !== undefined && slot.residentHeld) {
      throw new Error(
        "GPU frontend resident result must be disposed before reusing its execution slot.",
      );
    }
  }

  async execute(
    lexer: WebGpuLexer,
    sourceUnits: Uint16Array,
    maximumTokens: number | undefined,
    maximumNodes: number | undefined,
    maximumEdges: number | undefined,
    stageTimings: "collect" | undefined,
  ): Promise<GpuIslandExecution> {
    let timingMode: "collect" | "omit" = "omit";
    if (stageTimings === "collect") {
      timingMode = "collect";
    }
    let historyCapacity = 0;
    let retryMs = 0;
    for (;;) {
      const execution = await this.#execute(
        lexer,
        sourceUnits,
        maximumTokens,
        maximumNodes,
        maximumEdges,
        "host",
        timingMode,
        historyCapacity,
      );
      if ("buffer" in execution) {
        throw new Error(
          "GPU frontend host execution returned a resident buffer.",
        );
      }
      if (historyCapacity > 0) {
        return {
          ...execution,
          submitAndReadbackMs: retryMs + execution.submitAndReadbackMs,
        };
      }
      if (execution.status !== STATUS_HISTORY_CAPACITY) return execution;
      // The first pass counted every superseded match even after the output
      // workspace filled. A single retry can reserve exactly that many records.
      if (
        !execution.diagnostics[0] || execution.diagnostics[0].parameter0 <= 0
      ) {
        throw new Error("Missing GPU frontend match history size.");
      }
      historyCapacity = execution.diagnostics[0].parameter0;
      retryMs = execution.submitAndReadbackMs;
    }
  }

  async executeResident(
    lexer: WebGpuLexer,
    sourceUnits: Uint16Array,
    maximumTokens: number | undefined,
    maximumNodes: number | undefined,
    maximumEdges: number | undefined,
    historyCapacity = 0,
  ): Promise<GpuResidentIslandExecution> {
    const execution = await this.#execute(
      lexer,
      sourceUnits,
      maximumTokens,
      maximumNodes,
      maximumEdges,
      "device",
      "omit",
      historyCapacity,
    );
    if (!("buffer" in execution)) {
      throw new Error("GPU frontend resident execution returned host records.");
    }
    return execution;
  }

  async #execute(
    lexer: WebGpuLexer,
    sourceUnits: Uint16Array,
    maximumTokens: number | undefined,
    maximumNodes: number | undefined,
    maximumEdges: number | undefined,
    resultLocation: "host" | "device",
    timingMode: "collect" | "omit",
    historyCapacity: number,
  ): Promise<GpuIslandExecution | GpuResidentIslandExecution> {
    let tokenCapacity = Math.max(1, sourceUnits.length);
    if (maximumTokens !== undefined) {
      if (!Number.isSafeInteger(maximumTokens) || maximumTokens < 1) {
        throw new Error(
          `capacityRecords must be a positive safe integer, got '${maximumTokens}'.`,
        );
      }
      tokenCapacity = Math.max(
        1,
        Math.min(sourceUnits.length, maximumTokens),
      );
    }
    const candidateSlots = tokenCapacity * this.#candidateMultiplicity;
    let slot = this.#slots.get(lexer);
    let previousWords = 0;
    if (slot?.arena) {
      previousWords = slot.arena.bytes / Uint32Array.BYTES_PER_ELEMENT;
    }
    const layout = executionLayout(
      tokenCapacity,
      candidateSlots,
      this.plan,
      maximumNodes,
      maximumEdges,
      historyCapacity,
      previousWords,
    );
    const candidateCount = 1 + candidateSlots;
    const contractionRounds = this.#contractionRounds;
    let schedule = slot?.schedule;
    // The scan hierarchy and dispatch uniforms depend on capacity, never
    // source contents. Retain one schedule per worker alongside its scratch.
    if (schedule?.tokenCapacity !== tokenCapacity) {
      const tokenWorkgroups = Math.max(
        1,
        Math.ceil(tokenCapacity / 256),
      );
      const chainRounds = Math.max(
        1,
        Math.ceil(Math.log2(Math.max(2, tokenCapacity)) / 4),
      );
      const structural = structuralLayout(
        tokenCapacity,
        this.#features.delimiters,
      );
      const candidateScan = scanLayout(tokenCapacity, structural.words);
      const allocationScan = scanLayout(candidateCount);
      const candidateWorkgroups = Math.max(1, Math.ceil(candidateCount / 256));
      const dispatches = islandDispatchLabels(
        contractionRounds,
        chainRounds,
        tokenWorkgroups,
        Math.ceil(candidateSlots / 256),
        candidateSlots,
        candidateWorkgroups,
        candidateScan,
        allocationScan,
        structural,
        this.#features,
      );
      schedule = {
        tokenCapacity,
        dispatches,
        scratchWords: Math.max(
          candidateScan.words,
          allocationScan.words,
          structural.words + tokenCapacity,
        ),
      };
    }
    const { dispatches, scratchWords } = schedule;
    if (
      GPU_LEX_STAGE_LABELS.length + dispatches.length >
        MAX_EXECUTION_DISPATCHES
    ) {
      throw new Error(
        `GPU frontend needs ${
          GPU_LEX_STAGE_LABELS.length + dispatches.length
        } timestamped dispatches, exceeding internal bound ${MAX_EXECUTION_DISPATCHES}.`,
      );
    }
    const queryCount = (GPU_LEX_STAGE_LABELS.length + dispatches.length) * 2;
    const maximumQueryCount = MAX_EXECUTION_DISPATCHES * 2;
    let timestampBytes = 0;
    if (resultLocation === "host" && timingMode === "collect") {
      timestampBytes = queryCount * BigUint64Array.BYTES_PER_ELEMENT;
    }
    const arenaBytes = layout.arenaWords * Uint32Array.BYTES_PER_ELEMENT;
    const candidateSplit = Math.ceil(candidateCount / 2);
    const candidateBytes = candidateSplit * CANDIDATE_WORDS *
      Uint32Array.BYTES_PER_ELEMENT;
    const candidateTailBytes = Math.max(
      Uint32Array.BYTES_PER_ELEMENT,
      (candidateCount - candidateSplit) * CANDIDATE_WORDS *
        Uint32Array.BYTES_PER_ELEMENT,
    );
    const scratchBytes = scratchWords * Uint32Array.BYTES_PER_ELEMENT;
    const deviceStagingBytes = layout.stagingWords *
      Uint32Array.BYTES_PER_ELEMENT;
    const stagingBytes = timestampBytes +
      layout.stagingWords * Uint32Array.BYTES_PER_ELEMENT;
    this.#assertBufferLimit("islandArena", arenaBytes, true);
    this.#assertBufferLimit("islandCandidatesHead", candidateBytes, true);
    this.#assertBufferLimit(
      "islandCandidatesTail",
      candidateTailBytes,
      true,
    );
    this.#assertBufferLimit("islandScan", scratchBytes, true);
    if (resultLocation === "host") {
      this.#assertBufferLimit("islandStaging", stagingBytes, false);
    }

    if (slot === undefined) {
      slot = {
        arena: null,
        candidates: null,
        candidateTail: null,
        scratch: null,
        staging: null,
        params: null,
        indirect: null,
        bindGroup: null,
        bgRecords: null,
        bgSource: null,
        bgArena: null,
        bgMetadata: null,
        bgCandidates: null,
        bgScratch: null,
        bgParams: null,
        bgCandidateTail: null,
        headerScratch: new Uint32Array(HEADER_WORDS),
        dispatchParamsScratch: new Uint32Array(
          MAX_EXECUTION_DISPATCHES * DISPATCH_PARAM_BYTES /
            Uint32Array.BYTES_PER_ELEMENT,
        ),
        residentHeld: false,
        querySet: null,
        queryResolve: null,
      };
      this.#slots.set(lexer, slot);
    }
    if (
      resultLocation === "host" &&
      timingMode === "collect" &&
      this.device.features.has("timestamp-query") &&
      slot.querySet === null
    ) {
      slot.querySet = this.device.createQuerySet({
        type: "timestamp",
        count: maximumQueryCount,
      });
      slot.queryResolve = this.device.createBuffer({
        label: "baba gpu frontend timestamp resolve",
        size: maximumQueryCount * BigUint64Array.BYTES_PER_ELEMENT,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
    }
    if (slot.residentHeld) {
      throw new Error(
        "GPU frontend resident result must be disposed before reusing its execution slot.",
      );
    }
    slot.arena = this.#ensureBuffer(
      slot.arena,
      arenaBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
      "baba gpu frontend island arena",
    );
    slot.candidates = this.#ensureBuffer(
      slot.candidates,
      candidateBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      "baba gpu frontend island candidates",
    );
    slot.candidateTail = this.#ensureBuffer(
      slot.candidateTail,
      candidateTailBytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      "baba gpu frontend island candidate tail",
    );
    slot.params = this.#ensureBuffer(
      slot.params,
      MAX_EXECUTION_DISPATCHES * DISPATCH_PARAM_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      "baba gpu frontend dispatch params",
    );
    slot.indirect = this.#ensureBuffer(
      slot.indirect,
      INDIRECT_BUFFER_WORDS * Uint32Array.BYTES_PER_ELEMENT,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT,
      "baba gpu frontend candidate dispatch",
    );
    slot.scratch = this.#ensureBuffer(
      slot.scratch,
      scratchBytes,
      GPUBufferUsage.STORAGE,
      "baba gpu frontend scan scratch",
    );
    if (resultLocation === "host") {
      slot.staging = this.#ensureBuffer(
        slot.staging,
        stagingBytes,
        GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        "baba gpu frontend island staging",
      );
    }
    const arenaBuffer = slot.arena.buffer;
    const candidateBuffer = slot.candidates.buffer;
    const candidateTailBuffer = slot.candidateTail.buffer;
    const scratchBuffer = slot.scratch.buffer;
    const paramsBuffer = slot.params.buffer;
    const indirectBuffer = slot.indirect.buffer;
    let stagingBuffer: GPUBuffer | null = null;
    if (slot.staging !== null) {
      stagingBuffer = slot.staging.buffer;
    }
    const integratedLex = lexer.prepareIntegratedLex(sourceUnits, {
      capacityRecords: maximumTokens,
    });

    try {
      if (
        integratedLex.capacityRecords !== tokenCapacity ||
        integratedLex.stageCount !== GPU_LEX_STAGE_LABELS.length
      ) {
        throw new Error(
          `Integrated lexer prepared ${integratedLex.capacityRecords} records and ${integratedLex.stageCount} stages; expected ${tokenCapacity} records and ${GPU_LEX_STAGE_LABELS.length} stages.`,
        );
      }
      const header = slot.headerScratch;
      header.fill(0);
      header[9] = integratedLex.capacityRecords;
      header[10] = layout.tokenCapacity;
      header[11] = layout.nodeCapacity;
      header[12] = layout.edgeCapacity;
      header[13] = layout.tokenOffset;
      header[14] = layout.nodeOffset;
      header[16] = layout.edgeOffset;
      header[17] = layout.delimiterOffset;
      header[18] = layout.delimiterTerminalStackOffset;
      header[19] = layout.delimiterIndexStackOffset;
      header[20] = candidateCount;
      header[21] = contractionRounds;
      header[22] = this.#candidateMultiplicity;
      header[23] = sourceUnits.length;
      header[24] = candidateSplit;
      header[25] = layout.rootFieldOffset;
      header[26] = layout.candidateLookupOffset;
      header[27] = candidateSlots;
      header[28] = layout.syntaxPrefixOffset;
      this.device.queue.writeBuffer(arenaBuffer, 0, header);
      this.device.queue.writeBuffer(candidateBuffer, 0, ERROR_SENTINEL);
      const dispatchParams = slot.dispatchParamsScratch;
      if (slot.schedule !== schedule) {
        const paramStrideWords = DISPATCH_PARAM_BYTES /
          Uint32Array.BYTES_PER_ELEMENT;
        for (let index = 0; index < dispatches.length; index += 1) {
          const offset = index * paramStrideWords;
          const params = dispatches[index].params;
          for (let word = 0; word < 8; word += 1) {
            if (word < params.length) {
              dispatchParams[offset + word] = params[word] >>> 0;
            } else {
              dispatchParams[offset + word] = 0;
            }
          }
        }
        slot.schedule = schedule;
      }
      this.device.queue.writeBuffer(
        paramsBuffer,
        0,
        dispatchParams.buffer as ArrayBuffer,
        dispatchParams.byteOffset,
        dispatches.length * DISPATCH_PARAM_BYTES,
      );

      let bindGroup = slot.bindGroup;
      if (
        bindGroup === null ||
        slot.bgRecords !== integratedLex.recordsBuffer ||
        slot.bgSource !== integratedLex.sourceBuffer ||
        slot.bgArena !== arenaBuffer ||
        slot.bgMetadata !== integratedLex.metadataBuffer ||
        slot.bgCandidates !== candidateBuffer ||
        slot.bgScratch !== scratchBuffer ||
        slot.bgParams !== paramsBuffer ||
        slot.bgCandidateTail !== candidateTailBuffer
      ) {
        bindGroup = this.device.createBindGroup({
          layout: this.#bindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: integratedLex.recordsBuffer } },
            { binding: 1, resource: { buffer: integratedLex.sourceBuffer } },
            { binding: 2, resource: { buffer: this.#planBuffer } },
            { binding: 3, resource: { buffer: arenaBuffer } },
            { binding: 4, resource: { buffer: integratedLex.metadataBuffer } },
            { binding: 5, resource: { buffer: candidateBuffer } },
            { binding: 6, resource: { buffer: scratchBuffer } },
            {
              binding: 7,
              resource: { buffer: paramsBuffer, size: 32 },
            },
            { binding: 8, resource: { buffer: candidateTailBuffer } },
          ],
        });
        slot.bindGroup = bindGroup;
        slot.bgRecords = integratedLex.recordsBuffer;
        slot.bgSource = integratedLex.sourceBuffer;
        slot.bgArena = arenaBuffer;
        slot.bgMetadata = integratedLex.metadataBuffer;
        slot.bgCandidates = candidateBuffer;
        slot.bgScratch = scratchBuffer;
        slot.bgParams = paramsBuffer;
        slot.bgCandidateTail = candidateTailBuffer;
      }
      const encoder = this.device.createCommandEncoder();
      let executionQuerySet: GPUQuerySet | null = null;
      if (resultLocation === "host" && timingMode === "collect") {
        executionQuerySet = slot.querySet;
      }
      integratedLex.encode(encoder, executionQuerySet, 0);
      let pass: GPUComputePassEncoder | null = null;
      // Compute dispatches have separate WebGPU usage scopes, so dependent
      // storage-buffer stages retain their barriers without a pass boundary.
      for (let index = 0; index < dispatches.length; index += 1) {
        const dispatch = dispatches[index];
        if (executionQuerySet !== null) {
          const descriptor: GPUComputePassDescriptor = {
            label: dispatch.label,
          };
          descriptor.timestampWrites = {
            querySet: executionQuerySet,
            beginningOfPassWriteIndex: (integratedLex.stageCount + index) * 2,
            endOfPassWriteIndex: (integratedLex.stageCount + index) * 2 + 1,
          };
          pass = encoder.beginComputePass(descriptor);
        } else if (pass === null) {
          pass = encoder.beginComputePass({
            label: "baba GPU frontend islands",
          });
        }
        if (pass === null) {
          throw new Error(
            `GPU frontend dispatch '${dispatch.label}' has no compute pass.`,
          );
        }
        pass.setPipeline(this.#islandPipeline(dispatch.entryPoint));
        pass.setBindGroup(0, bindGroup, [
          index * DISPATCH_PARAM_BYTES,
        ]);
        if (dispatch.indirectOffset !== undefined) {
          pass.dispatchWorkgroupsIndirect(
            indirectBuffer,
            dispatch.indirectOffset,
          );
        } else {
          const workgroupsX = Math.min(dispatch.workgroups, GRID_WIDTH);
          const workgroupsY = Math.ceil(dispatch.workgroups / workgroupsX);
          if (
            workgroupsY > this.device.limits.maxComputeWorkgroupsPerDimension
          ) {
            throw new GpuFrontendCapacityError(
              `${dispatch.label}Workgroups`,
              dispatch.workgroups,
              this.device.limits.maxComputeWorkgroupsPerDimension ** 2,
            );
          }
          pass.dispatchWorkgroups(workgroupsX, workgroupsY);
        }
        if (executionQuerySet !== null) {
          pass.end();
          pass = null;
        }
        if (dispatch.entryPoint === "regions") {
          if (pass !== null) {
            pass.end();
            pass = null;
          }
          encoder.copyBufferToBuffer(
            arenaBuffer,
            32 * Uint32Array.BYTES_PER_ELEMENT,
            indirectBuffer,
            INDIRECT_CANDIDATE_DOMAIN_OFFSET,
            6 * Uint32Array.BYTES_PER_ELEMENT,
          );
        } else if (dispatch.entryPoint === "root_chain_start") {
          if (pass !== null) {
            pass.end();
            pass = null;
          }
          encoder.copyBufferToBuffer(
            arenaBuffer,
            33 * Uint32Array.BYTES_PER_ELEMENT,
            indirectBuffer,
            INDIRECT_ROOT_CHAIN_OFFSET,
            3 * Uint32Array.BYTES_PER_ELEMENT,
          );
        } else if (dispatch.entryPoint === "validate_root") {
          if (pass !== null) {
            pass.end();
            pass = null;
          }
          encoder.copyBufferToBuffer(
            arenaBuffer,
            33 * Uint32Array.BYTES_PER_ELEMENT,
            indirectBuffer,
            INDIRECT_ALLOCATION_SCAN_OFFSET,
            3 * Uint32Array.BYTES_PER_ELEMENT,
          );
        }
      }
      if (pass !== null) {
        pass.end();
      }

      if (resultLocation === "host") {
        if (stagingBuffer === null) {
          throw new Error(
            "GPU frontend host execution has no mapped staging buffer.",
          );
        }
        // Public token, node, and edge sections are already contiguous in the arena.
        encoder.copyBufferToBuffer(
          arenaBuffer,
          0,
          stagingBuffer,
          timestampBytes,
          deviceStagingBytes,
        );
        if (
          executionQuerySet !== null &&
          slot.queryResolve !== null
        ) {
          encoder.resolveQuerySet(
            executionQuerySet,
            0,
            queryCount,
            slot.queryResolve,
            0,
          );
          encoder.copyBufferToBuffer(
            slot.queryResolve,
            0,
            stagingBuffer,
            0,
            timestampBytes,
          );
        }
      }

      const started = performance.now();
      this.device.queue.submit([encoder.finish()]);
      if (resultLocation === "device") {
        const finished = performance.now();
        slot.residentHeld = true;
        let released = false;
        // Return arenaBuffer directly: its prefix [0, deviceStagingBytes)
        // holds the exact resident header, token, node, and edge sections,
        // and slot.residentHeld prevents reuse until release().
        return {
          buffer: arenaBuffer,
          byteLength: deviceStagingBytes,
          headerWords: HEADER_WORDS,
          tokenCapacity: layout.tokenCapacity,
          nodeCapacity: layout.nodeCapacity,
          edgeCapacity: layout.edgeCapacity,
          tokenOffsetWords: layout.tokenOffset,
          nodeOffsetWords: layout.nodeOffset,
          edgeOffsetWords: layout.edgeOffset,
          submitMs: finished - started,
          release: () => {
            if (released) {
              return;
            }
            released = true;
            slot.residentHeld = false;
          },
        };
      }
      if (stagingBuffer === null) {
        throw new Error(
          "GPU frontend host execution completed without a mapped staging buffer.",
        );
      }
      await stagingBuffer.mapAsync(GPUMapMode.READ, 0, stagingBytes);
      const finished = performance.now();
      try {
        let stagesMs: Readonly<Record<string, number>> | null = null;
        if (executionQuerySet !== null) {
          stagesMs = decodeStageTimings(
            new BigUint64Array(stagingBuffer.getMappedRange(0, timestampBytes)),
            dispatches,
          );
        }
        return decodeExecution(
          sourceUnits,
          stagingBuffer,
          timestampBytes,
          layout,
          finished - started,
          stagesMs,
        );
      } finally {
        stagingBuffer.unmap();
      }
    } finally {
      integratedLex.release();
    }
  }

  destroy(): void {
    for (const slot of this.#slots.values()) {
      slot.arena?.buffer.destroy();
      slot.candidates?.buffer.destroy();
      slot.scratch?.buffer.destroy();
      slot.candidateTail?.buffer.destroy();
      slot.staging?.buffer.destroy();
      slot.params?.buffer.destroy();
      slot.indirect?.buffer.destroy();
      slot.queryResolve?.destroy();
      slot.querySet?.destroy();
    }
    this.#slots.clear();
    this.#planBuffer.destroy();
  }

  #assertBufferLimit(
    name: string,
    bytes: number,
    storageBinding: boolean,
  ): void {
    let limit = this.device.limits.maxBufferSize;
    if (storageBinding) {
      limit = Math.min(limit, this.device.limits.maxStorageBufferBindingSize);
    }
    if (!Number.isSafeInteger(bytes) || bytes > limit) {
      throw new GpuFrontendCapacityError(name, bytes, limit);
    }
  }

  #ensureBuffer(
    current: SizedExecutionBuffer | null,
    bytes: number,
    usage: GPUBufferUsageFlags,
    label: string,
  ): SizedExecutionBuffer {
    const required = Math.max(16, bytes);
    if (current !== null && current.bytes >= required) {
      return current;
    }
    const replacement = {
      buffer: this.device.createBuffer({ size: required, usage, label }),
      bytes: required,
    };
    if (current !== null) {
      current.buffer.destroy();
    }
    return replacement;
  }

  #islandPipeline(stage: string): GPUComputePipeline {
    const pipeline = this.#pipelines.get(stage);
    if (pipeline === undefined) {
      throw new Error(`GPU frontend has no '${stage}' pipeline.`);
    }
    return pipeline;
  }
}

function decodeStageTimings(
  timestamps: BigUint64Array,
  dispatches: readonly IslandDispatch[],
): Readonly<Record<string, number>> {
  const stages: Record<string, number> = {};
  let lex = 0;
  for (let index = 0; index < GPU_LEX_STAGE_LABELS.length; index += 1) {
    const elapsed = Number(
      timestamps[index * 2 + 1] - timestamps[index * 2],
    ) / 1e6;
    stages[GPU_LEX_STAGE_LABELS[index]] = elapsed;
    lex += elapsed;
  }
  stages.lex = lex;
  const islandIndex = GPU_LEX_STAGE_LABELS.length;
  let contraction = 0;
  let reachability = 0;
  let allocation = 0;
  let structure = 0;
  let candidateCompaction = 0;
  let gpuTotal = lex;
  for (let index = 0; index < dispatches.length; index += 1) {
    const elapsed = Number(
      timestamps[(islandIndex + index) * 2 + 1] -
        timestamps[(islandIndex + index) * 2],
    ) / 1e6;
    stages[dispatches[index].label] = elapsed;
    gpuTotal += elapsed;
    if (
      dispatches[index].entryPoint === "structure_tree_leaves" ||
      dispatches[index].entryPoint === "structure_tree_level" ||
      dispatches[index].entryPoint === "match_delimiters" ||
      dispatches[index].entryPoint === "validate_delimiters" ||
      dispatches[index].entryPoint === "structure" ||
      (
        (
          dispatches[index].entryPoint === "scan_level" ||
          dispatches[index].entryPoint === "add_scan_offsets"
        ) &&
        dispatches[index].label.startsWith("structure_")
      )
    ) {
      structure += elapsed;
    }
    if (
      dispatches[index].entryPoint === "contract_regions" ||
      dispatches[index].entryPoint === "contract_long_regions"
    ) {
      contraction += elapsed;
    }
    if (dispatches[index].entryPoint === "reachability") {
      reachability += elapsed;
    }
    if (
      dispatches[index].label.startsWith("allocation_")
    ) {
      allocation += elapsed;
    }
    if (
      dispatches[index].label.startsWith("candidate_") ||
      dispatches[index].entryPoint === "regions"
    ) {
      candidateCompaction += elapsed;
    }
  }
  stages.contraction = contraction;
  stages.reachability = reachability;
  stages.allocation = allocation;
  stages.structure = structure;
  stages.candidate_compaction = candidateCompaction;
  stages.total_gpu = gpuTotal;
  return stages;
}

function executionLayout(
  tokenCapacity: number,
  candidateSlots: number,
  plan: GpuFrontendPlan,
  maximumNodes: number | undefined,
  maximumEdges: number | undefined,
  historyCapacity: number,
  previousWords: number,
): ExecutionLayout {
  // The root has no starting token of its own.
  let nodeCapacity = 1 + tokenCapacity * plan.capacity.nodesPerToken;
  if (maximumNodes !== undefined && maximumNodes < nodeCapacity) {
    nodeCapacity = maximumNodes;
  }
  let edgeCapacity = tokenCapacity * plan.capacity.edgesPerToken;
  if (maximumEdges !== undefined && maximumEdges < edgeCapacity) {
    edgeCapacity = maximumEdges;
  }
  const tokenOffset = HEADER_WORDS;
  const nodeOffset = tokenOffset + tokenCapacity * TOKEN_WORDS;
  const edgeOffset = nodeOffset + nodeCapacity * NODE_WORDS;
  const stagingWords = edgeOffset + edgeCapacity * EDGE_WORDS;
  // Summaries are dead before output. Reuse output space and any spare
  // capacity in this worker's arena without enlarging the readback range.
  const delimiterOffset = Math.max(
    stagingWords,
    nodeOffset + historyCapacity * 4,
    previousWords - candidateSlots - 5 * tokenCapacity,
  );
  const delimiterTerminalStackOffset = delimiterOffset + tokenCapacity;
  const delimiterIndexStackOffset = delimiterTerminalStackOffset +
    tokenCapacity;
  const rootFieldOffset = delimiterIndexStackOffset + tokenCapacity;
  const candidateLookupOffset = rootFieldOffset + tokenCapacity;
  const syntaxPrefixOffset = candidateLookupOffset + candidateSlots;
  const arenaWords = syntaxPrefixOffset + tokenCapacity;
  return {
    tokenCapacity,
    nodeCapacity,
    edgeCapacity,
    tokenOffset,
    nodeOffset,
    edgeOffset,
    delimiterOffset,
    delimiterTerminalStackOffset,
    delimiterIndexStackOffset,
    rootFieldOffset,
    candidateLookupOffset,
    syntaxPrefixOffset,
    arenaWords,
    stagingWords,
  };
}

// Keep a terminal + 1 only when every path agrees. An unset slot has no
// incoming edges yet. Zero permanently rules out a predecessor requirement.
function mergePredecessor(
  table: number[],
  index: number,
  terminal: number | undefined,
) {
  const previous = table[index];
  if (
    terminal === undefined || (previous !== undefined && previous !== terminal)
  ) {
    terminal = 0;
  }
  table[index] = terminal;
}

// A caller's closer cannot change a child that never consumes an unmatched
// closing token. Track the relative nesting depth through each DFA. Nested
// paired calls are balanced. For other calls we prove the same lower bound
// independently. Give up the shortcut when incoming depths disagree.
function needsCallerLimit(plan: GpuFrontendPlan, nested: ReadonlySet<number>) {
  const change = new Int8Array(plan.execution.denseTransitions.terminalSymbols);
  let paired = false;
  for (const [id, boundary] of plan.boundaries.entries()) {
    if (boundary.kind !== "paired" && boundary.kind !== "separated") continue;
    paired = true;
    change[boundary.openTerminal] = 1;
    change[boundary.closeTerminal] = -1;
    const { states, startState } = plan.islands[id];
    if (states[startState].transitions.some((t) => t.inputKind === "island")) {
      return true;
    }
  }
  if (!paired) return false;
  for (const id of nested) {
    const { kind } = plan.boundaries[id];
    if (kind === "paired" || kind === "separated") continue;
    const { states, startState } = plan.islands[id];
    const depths: number[] = [];
    depths[startState] = 0;
    const pending = [startState];
    for (const state of pending) {
      for (const edge of states[state].transitions) {
        let depth = depths[state];
        if (edge.inputKind === "terminal") depth += change[edge.input];
        if (depth < 0) return true;
        const old = depths[edge.target];
        if (old === undefined) {
          depths[edge.target] = depth;
          pending.push(edge.target);
        } else if (old !== depth) return true;
      }
    }
  }
  return false;
}

function packPlan(plan: GpuFrontendPlan) {
  const headerWords = 21;
  const islandWords = 8;
  const stateWords = 3;
  // Only island transitions are read from the per-state list; terminal
  // transitions always use the dense transition table.
  const transitionWords = 3;
  const nestedIslands = new Set<number>();
  const islandPredecessors: number[] = [];
  let islandOnlyTransitionCount = 0;
  let reorder = false;
  const slots = leadingIslandSlots(plan.islands, plan.boundaries);
  for (const island of plan.islands) {
    const incoming: number[] = [];
    incoming[island.startState] = 0;
    for (const state of island.states) {
      for (const transition of state.transitions) {
        if (transition.inputKind === "island") {
          incoming[transition.target] = 0;
          islandOnlyTransitionCount += 1;
          if (state.id === island.startState && transition.input < island.id) {
            reorder = true;
          }
          if (
            island.id !== plan.rootIsland ||
            transition.input === plan.rootIsland
          ) {
            nestedIslands.add(transition.input);
          }
        } else {
          mergePredecessor(incoming, transition.target, transition.input + 1);
        }
      }
    }
    for (const state of island.states) {
      for (const edge of state.transitions) {
        if (edge.inputKind === "island") {
          mergePredecessor(islandPredecessors, edge.input, incoming[state.id]);
        }
      }
    }
  }
  const classificationOffset = headerWords;
  const islandOffset = classificationOffset +
    plan.terminalClassification.length;
  const stateOffset = islandOffset + plan.islands.length * islandWords;
  const transitionOffset = stateOffset +
    plan.statistics.islandStates * stateWords;
  const denseTargetOffset = transitionOffset +
    islandOnlyTransitionCount * transitionWords;
  const denseFieldOffset = denseTargetOffset +
    plan.execution.denseTransitions.targets.length;
  const denseKindOffset = denseFieldOffset +
    plan.execution.denseTransitions.fields.length;
  const locatorOffset = denseKindOffset +
    plan.execution.denseTransitions.kinds.length;
  const terminalSymbols = plan.execution.denseTransitions.terminalSymbols;
  // In addition to its dedicated candidate a recursive root can also be
  // selected as a child. Only then does it need a per-token slot.
  const rootOnly = !nestedIslands.has(plan.rootIsland);
  if (!rootOnly) {
    for (const { island } of plan.execution.rootAnchors) {
      nestedIslands.add(island);
    }
  }
  const locatorCounts = new Uint32Array(terminalSymbols);
  const predecessors: number[] = [];
  for (const locator of plan.execution.locators) {
    for (const terminal of locator.startTerminals) {
      if (
        !Number.isInteger(terminal) || terminal < 0 ||
        terminal >= terminalSymbols
      ) {
        throw new Error(
          `Invalid GPU frontend start terminal ${terminal}.`,
        );
      }
      if (locator.island !== plan.rootIsland || !rootOnly) {
        mergePredecessor(
          predecessors,
          terminal,
          islandPredecessors[locator.island],
        );
      }
      const count = ++locatorCounts[terminal];
      if (count > plan.execution.bounds.candidatesPerToken) {
        throw new Error(
          `GPU frontend terminal ${terminal} exceeds compiler-proven candidate multiplicity ${plan.execution.bounds.candidatesPerToken}.`,
        );
      }
    }
  }
  const root = plan.execution.locators.find((l) =>
    l.island === plan.rootIsland
  );
  if (!root) throw new Error("Missing GPU frontend root locator.");
  if (rootOnly) {
    for (const terminal of root.startTerminals) locatorCounts[terminal] -= 1;
  }
  // Older version-3 plans counted only base locators. A mixed cycle can
  // select one extra copy of an unpaired island at the opener.
  for (const locator of plan.execution.locators) {
    if (slots[locator.island] !== 2) continue;
    for (const terminal of locator.startTerminals) locatorCounts[terminal]++;
  }
  let candidateMultiplicity = 1;
  for (const count of locatorCounts) {
    candidateMultiplicity = Math.max(candidateMultiplicity, count);
  }
  const locatorWords = terminalSymbols * candidateMultiplicity;
  const locatorCountOffset = locatorOffset + locatorWords;
  const delimiterExpectedCloseOffset = locatorCountOffset + terminalSymbols;
  const delimiterIsCloseOffset = delimiterExpectedCloseOffset + terminalSymbols;
  const predecessorOffset = delimiterIsCloseOffset + terminalSymbols;
  const hasPredecessors = predecessors.some(Boolean);
  const words = new Uint32Array(
    predecessorOffset + Number(hasPredecessors) * terminalSymbols,
  );
  if (hasPredecessors) {
    words[20] = predecessorOffset;
    words.set(predecessors, predecessorOffset);
  }
  words[0] = plan.terminalClassification.length;
  words[1] = Number(reorder);
  words[2] = classificationOffset;
  words[3] = islandOffset;
  words[4] = stateOffset;
  words[5] = transitionOffset;
  words[6] = plan.rootIsland;
  words[7] = denseTargetOffset;
  words[8] = denseFieldOffset;
  words[9] = denseKindOffset;
  words[10] = plan.execution.denseTransitions.symbols;
  words[11] = terminalSymbols;
  words[12] = locatorOffset;
  // Share the Wasm proof that only the first syntax token after a boundary
  // can begin a new region. Zero keeps the general locator path.
  if (plan.islands.length === 2 && plan.execution.rootLoop !== null) {
    const shape = checkStrictIslandShape(plan);
    if (!("diagnostics" in shape)) words[13] = shape.boundaryTerminal + 1;
  }
  // Link a run only when no other edge can match its first token. The
  // general transducer compares lengths and rejects ties on overlapping exits.
  const loop = plan.execution.rootLoop;
  words[15] = 0xffffffff;
  if (loop !== null && !slots[plan.rootIsland]) {
    const locator = plan.execution.locators.find((l) =>
      l.island === loop.island
    );
    if (!locator) throw new Error("Missing GPU frontend loop locator.");
    const state = plan.islands[plan.rootIsland].states[loop.state];
    const overlaps = state.transitions.some((edge) => {
      if (edge.inputKind === "island") return edge.input !== loop.island;
      return locator.startTerminals.includes(edge.input);
    });
    if (!overlaps) {
      let rootStateOffset = 0;
      for (let island = 0; island < plan.rootIsland; island += 1) {
        rootStateOffset += plan.islands[island].states.length;
      }
      words[14] = loop.island + 1;
      words[15] = rootStateOffset + loop.state;
    }
  }
  words[16] = locatorCountOffset;
  words[17] = delimiterExpectedCloseOffset;
  words[18] = delimiterIsCloseOffset;

  for (let term = 0; term < terminalSymbols; term += 1) {
    words[delimiterExpectedCloseOffset + term] = 0xffffffff;
  }

  for (
    let index = 0;
    index < plan.terminalClassification.length;
    index += 1
  ) {
    words[classificationOffset + index] = plan.terminalClassification[index] >>>
      0;
  }

  let globalState = 0;
  let globalTransition = 0;
  const longRegionStateCounts = new Uint32Array(plan.islands.length);
  for (const { island, stateCount } of plan.execution.longRegions) {
    if (island === plan.rootIsland) continue;
    // A forward-only transducer consumes fewer tokens than it has states.
    if (
      plan.islands[island].states.some((state) =>
        state.transitions.some((edge) => edge.target <= state.id)
      )
    ) {
      longRegionStateCounts[island] = stateCount;
    }
  }
  const longRegions = longRegionStateCounts.some((count) => count > 0);
  words[19] = Number(longRegions);
  for (const island of plan.islands) {
    const islandStateOffset = globalState;
    const boundary = plan.boundaries[island.id];
    if (boundary === undefined) {
      throw new Error(`GPU frontend plan has no boundary ${island.id}.`);
    }
    let boundaryKind = 0;
    let openTerminal = 0;
    let closeTerminal = 0;
    if (boundary.kind === "paired") {
      boundaryKind = 1;
      openTerminal = boundary.openTerminal;
      closeTerminal = boundary.closeTerminal;
    }
    if (boundary.kind === "terminated") {
      boundaryKind = 2;
      closeTerminal = boundary.terminal;
    }
    if (boundary.kind === "separated") {
      boundaryKind = 3;
      openTerminal = boundary.openTerminal;
      closeTerminal = boundary.closeTerminal;
    }
    if (boundaryKind === 1 || boundaryKind === 3) {
      if (openTerminal >= 0 && openTerminal < terminalSymbols) {
        words[delimiterExpectedCloseOffset + openTerminal] = closeTerminal;
      }
      if (closeTerminal >= 0 && closeTerminal < terminalSymbols) {
        words[delimiterIsCloseOffset + closeTerminal] = 1;
      }
    }
    const islandBase = islandOffset + island.id * islandWords;
    words[islandBase] = island.ruleId;
    words[islandBase + 1] = globalState + island.startState;
    words[islandBase + 2] = boundaryKind;
    words[islandBase + 3] = openTerminal;
    words[islandBase + 4] = closeTerminal;
    words[islandBase + 5] = globalState;
    words[islandBase + 6] = Number(nestedIslands.has(island.id)) |
      (slots[island.id] << 1);
    words[islandBase + 7] = longRegionStateCounts[island.id];
    for (const state of island.states) {
      const stateBase = stateOffset + globalState * stateWords;
      let accepting = 0;
      if (state.accepting) {
        accepting = 1;
      }
      const stateTransitionStart = globalTransition;
      let stateIslandTransitions = 0;
      for (const transition of state.transitions) {
        if (transition.inputKind !== "island") {
          continue;
        }
        const transitionBase = transitionOffset +
          globalTransition * transitionWords;
        words[transitionBase] = transition.input;
        words[transitionBase + 1] = islandStateOffset + transition.target;
        words[transitionBase + 2] = transition.emit.field;
        globalTransition += 1;
        stateIslandTransitions += 1;
      }
      words[stateBase] = accepting;
      words[stateBase + 1] = stateTransitionStart;
      words[stateBase + 2] = stateIslandTransitions;
      globalState += 1;
    }
  }
  let denseRow = 0;
  let denseStateOffset = 0;
  for (const island of plan.islands) {
    for (
      let state = 0;
      state < island.states.length;
      state += 1
    ) {
      for (
        let symbol = 0;
        symbol < plan.execution.denseTransitions.symbols;
        symbol += 1
      ) {
        const index = denseRow * plan.execution.denseTransitions.symbols +
          symbol;
        let target = plan.execution.denseTransitions.targets[index];
        if (target >= 0) {
          target += denseStateOffset;
        }
        words[denseTargetOffset + index] = target >>> 0;
        words[denseFieldOffset + index] =
          plan.execution.denseTransitions.fields[index] >>> 0;
        words[denseKindOffset + index] =
          plan.execution.denseTransitions.kinds[index] >>> 0;
      }
      denseRow += 1;
    }
    denseStateOffset += island.states.length;
  }
  for (const locator of plan.execution.locators) {
    if (rootOnly && locator.island === plan.rootIsland) continue;
    for (const terminal of locator.startTerminals) {
      const slot = words[locatorCountOffset + terminal]++;
      const index = locatorOffset + terminal * candidateMultiplicity + slot;
      words[index] = locator.island + 1;
      if (slots[locator.island] === 2) {
        words[index + 1] = words[index] | 0x80000000;
        words[locatorCountOffset + terminal]++;
      }
    }
  }
  const nested = nestedIslands.size > 0 &&
    plan.statistics.contractionRounds > 1;
  const scoped = slots.some(Boolean) || needsCallerLimit(plan, nestedIslands);
  return {
    words,
    candidateMultiplicity,
    nested,
    longRegions,
    scoped,
    recursiveRoot: slots[plan.rootIsland] !== 0,
  };
}

function decodeExecution(
  sourceUnits: Uint16Array,
  stagingBuffer: GPUBuffer,
  timestampBytes: number,
  layout: ExecutionLayout,
  submitAndReadbackMs: number,
  stagesMs: Readonly<Record<string, number>> | null,
): GpuIslandExecution {
  const header = new Uint32Array(stagingBuffer.getMappedRange(
    timestampBytes,
    HEADER_WORDS * Uint32Array.BYTES_PER_ELEMENT,
  ));
  const status = header[0];
  const tokenCount = header[1];
  const nodeCount = header[2];
  const edgeCount = header[3];
  if (status !== STATUS_SUCCESS) {
    let diagnostics: GpuFrontendDiagnosticRecord[];
    if (status === STATUS_LEXICAL || status === STATUS_DELIMITER) {
      if (tokenCount === 0 || tokenCount > layout.tokenCapacity) {
        throw new Error("Invalid GPU token count for structural diagnostics.");
      }
      // Inspect the existing mapped range before unmap. No second submission.
      const tokens = new Int32Array(stagingBuffer.getMappedRange(
        timestampBytes + layout.tokenOffset * 4,
        tokenCount * TOKEN_WORDS * 4,
      ));
      diagnostics = tokenDiagnostics(tokens, sourceUnits);
      if (diagnostics[0]?.code !== status) {
        throw new Error(
          "GPU token diagnostics disagree with the result header.",
        );
      }
    } else {
      diagnostics = [{
        code: status,
        start: header[4],
        end: header[5],
        subjectId: header[6],
        parameter0: header[7] | 0,
        parameter1: header[8] | 0,
      }];
    }
    return {
      status,
      program: null,
      diagnostics,
      submitAndReadbackMs,
      stagesMs,
    };
  }
  if (
    tokenCount > layout.tokenCapacity ||
    nodeCount > layout.nodeCapacity ||
    edgeCount > layout.edgeCapacity
  ) {
    throw new Error(
      "GPU frontend returned counts exceeding its output capacities.",
    );
  }
  // getMappedRange copies bytes on Deno. Request only populated records, then
  // retain explicit owned copies so browser unmap detachment is safe as well.
  let tokens = new Int32Array(0);
  if (tokenCount > 0) {
    tokens = new Int32Array(stagingBuffer.getMappedRange(
      timestampBytes + layout.tokenOffset * Uint32Array.BYTES_PER_ELEMENT,
      tokenCount * TOKEN_WORDS * Uint32Array.BYTES_PER_ELEMENT,
    )).slice();
  }
  let nodes = new Int32Array(0);
  if (nodeCount > 0) {
    nodes = new Int32Array(stagingBuffer.getMappedRange(
      timestampBytes + layout.nodeOffset * Uint32Array.BYTES_PER_ELEMENT,
      nodeCount * NODE_WORDS * Uint32Array.BYTES_PER_ELEMENT,
    )).slice();
  }
  let edges = new Int32Array(0);
  if (edgeCount > 0) {
    edges = new Int32Array(stagingBuffer.getMappedRange(
      timestampBytes + layout.edgeOffset * Uint32Array.BYTES_PER_ELEMENT,
      edgeCount * EDGE_WORDS * Uint32Array.BYTES_PER_ELEMENT,
    )).slice();
  }
  return {
    status,
    program: {
      tokens,
      nodes,
      edges,
      symbols: new Int32Array(0),
      types: new Int32Array([0]),
    },
    diagnostics: [],
    submitAndReadbackMs,
    stagesMs,
  };
}

export function buildIslandExecutorWgsl(software = false): string {
  // Large workgroup arrays can cost gigabytes of JIT memory on software
  // adapters. Stripe the same 256 candidate slots over fewer lanes there.
  let longLanes = 256;
  if (software) longLanes = 16;
  return String.raw`
const TOKEN_WORDS: u32 = ${TOKEN_WORDS}u;
const NODE_WORDS: u32 = ${NODE_WORDS}u;
const EDGE_WORDS: u32 = ${EDGE_WORDS}u;

@group(0) @binding(0) var<storage, read> compact_records: array<u32>;
@group(0) @binding(1) var<storage, read> source_units: array<u32>;
@group(0) @binding(2) var<storage, read> plan: array<u32>;
@group(0) @binding(3) var<storage, read_write> arena: array<u32>;
@group(0) @binding(4) var<storage, read> lex_metadata: array<u32>;
@group(0) @binding(5) var<storage, read_write> candidates: array<atomic<u32>>;

struct DispatchParams {
  round: u32,
  count: u32,
  input_offset: u32,
  output_offset: u32,
  block_sums_offset: u32,
  mode: u32,
  parent_offset: u32,
  unused: u32,
}

@group(0) @binding(6) var<storage, read_write> scan_scratch: array<u32>;
@group(0) @binding(7) var<uniform> dispatch_params: DispatchParams;
@group(0) @binding(8) var<storage, read_write> candidate_tail: array<atomic<u32>>;
var<workgroup> scan_values: array<u32, 256>;
const LONG_LANES = ${longLanes}u;
var<workgroup> long_targets: array<u32, LONG_LANES * ${MAX_PARALLEL_CHUNK_STATES}u>;
var<workgroup> long_positions: array<u32, LONG_LANES * ${MAX_PARALLEL_CHUNK_STATES}u>;
var<workgroup> long_entries: array<u32, LONG_LANES>;
var<workgroup> rc_count: atomic<u32>;
var<workgroup> rc_base: u32;
var<workgroup> group_value: u32;
var<workgroup> long_mask: array<atomic<u32>, 8>;
var<workgroup> long_bits: array<u32, 8>;

// Both direct and indirect dispatches wrap at the portable X-axis limit.
const GRID_WIDTH: u32 = ${GRID_WIDTH}u;

fn write_dispatch(offset: u32, groups: u32) {
  arena[offset] = min(groups, GRID_WIDTH);
  arena[offset + 1u] = max(1u, (groups + GRID_WIDTH - 1u) / GRID_WIDTH);
  arena[offset + 2u] = 1u;
}

fn linear_invocation_index(invocation: vec3<u32>) -> u32 {
  return invocation.x + invocation.y * GRID_WIDTH * 256u;
}

fn linear_workgroup_index(workgroup: vec3<u32>) -> u32 {
  return workgroup.x + workgroup.y * GRID_WIDTH;
}

fn candidate_word(candidate: u32, word: u32) -> u32 {
  if (candidate < arena[24u]) {
    return atomicLoad(&candidates[candidate * ${CANDIDATE_WORDS}u + word]);
  }
  let tail_candidate = candidate - arena[24u];
  return atomicLoad(
    &candidate_tail[tail_candidate * ${CANDIDATE_WORDS}u + word],
  );
}

fn set_candidate_word(candidate: u32, word: u32, value: u32) {
  if (candidate < arena[24u]) {
    atomicStore(
      &candidates[candidate * ${CANDIDATE_WORDS}u + word],
      value,
    );
    return;
  }
  let tail_candidate = candidate - arena[24u];
  atomicStore(
    &candidate_tail[tail_candidate * ${CANDIDATE_WORDS}u + word],
    value,
  );
}

fn min_candidate_word(candidate: u32, word: u32, value: u32) {
  if (candidate < arena[24u]) {
    atomicMin(
      &candidates[candidate * ${CANDIDATE_WORDS}u + word],
      value,
    );
    return;
  }
  let tail_candidate = candidate - arena[24u];
  atomicMin(
    &candidate_tail[tail_candidate * ${CANDIDATE_WORDS}u + word],
    value,
  );
}

fn max_candidate_word(candidate: u32, word: u32, value: u32) {
  if (candidate < arena[24u]) {
    atomicMax(
      &candidates[candidate * ${CANDIDATE_WORDS}u + word],
      value,
    );
    return;
  }
  let tail_candidate = candidate - arena[24u];
  atomicMax(
    &candidate_tail[tail_candidate * ${CANDIDATE_WORDS}u + word],
    value,
  );
}

fn token_word(token: u32, word: u32) -> u32 {
  return arena[arena[13u] + token * TOKEN_WORDS + word];
}

fn terminal(token: u32) -> i32 {
  return bitcast<i32>(token_word(token, 0u));
}

fn source_unit(index: u32) -> u32 {
  let packed = source_units[index >> 1u];
  let shift = (index & 1u) * 16u;
  return (packed >> shift) & 0xffffu;
}

fn next_syntax(initial: u32, limit: u32) -> u32 {
  var cursor = initial;
  while (cursor < limit && terminal(cursor) < 0i) {
    cursor += 1u;
  }
  return cursor;
}

fn island_word(island: u32, word: u32) -> u32 {
  return plan[plan[3u] + island * 8u + word];
}

fn state_word(state: u32, word: u32) -> u32 {
  return plan[plan[4u] + state * 3u + word];
}

fn transition_word(transition: u32, word: u32) -> u32 {
  return plan[plan[5u] + transition * 3u + word];
}

fn signal_next_round(round: u32) {
  let next_round = round + 1u;
  if (atomicLoad(&candidates[9u]) < next_round) {
    if (atomicMax(&candidates[9u], next_round) < next_round) {
      arena[38u + (next_round & 1u)] = next_round;
    }
  }
}

fn dense_transition_word(state: u32, symbol: u32, table: u32) -> u32 {
  let index = state * plan[10u] + symbol;
  return plan[plan[table] + index];
}

fn fail(code: u32, start: u32, end: u32, subject: u32, p0: u32, p1: u32) {
  arena[0u] = code;
  arena[4u] = start;
  arena[5u] = end;
  arena[6u] = subject;
  arena[7u] = p0;
  arena[8u] = p1;
}

@compute @workgroup_size(256)
fn classify(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let compact_index = linear_invocation_index(invocation);
  let compact_count = lex_metadata[0u];
  if (compact_index >= compact_count) {
    return;
  }
  if (lex_metadata[1u] == 1u) {
    if (compact_index == 0u) {
      fail(${STATUS_TOKEN_CAPACITY}u, 0u, arena[23u], compact_count, compact_count, arena[9u]);
    }
    return;
  }
  let compact_base = compact_index * 2u;
  var source_start = 0u;
  if (compact_index > 0u) {
    source_start = compact_records[compact_base - 2u];
  }
  let source_end = compact_records[compact_base];
  let packed = compact_records[compact_base + 1u];
  let spec_plus_one = packed & 0xffffu;
  let token_base = arena[13u] + compact_index * TOKEN_WORDS;
  arena[token_base + 1u] = source_start;
  arena[token_base + 2u] = source_end;
  arena[arena[17u] + compact_index] = 0xffffffffu;
  var term_u = bitcast<u32>(-2i);
  if (spec_plus_one == 0u) {
    arena[token_base] = term_u;
    arena[token_base + 3u] = 0xffffffffu;
    atomicMin(&candidates[0u], compact_index * 4u + 1u);
  } else {
    let spec = spec_plus_one - 1u;
    arena[token_base + 3u] = spec;
    if (spec >= plan[0u]) {
      term_u = bitcast<u32>(-3i);
      arena[token_base] = term_u;
      atomicMin(&candidates[0u], compact_index * 4u + 2u);
    } else {
      term_u = plan[plan[2u] + spec];
      arena[token_base] = term_u;
    }
  }
  if (dispatch_params.mode == 1u) {
    let term_i = bitcast<i32>(term_u);
    var expected_close = 0xffffffffu;
    var is_close = 0u;
    if (term_i >= 0i && u32(term_i) < plan[11u]) {
      expected_close = plan[plan[17u] + u32(term_i)];
      is_close = plan[plan[18u] + u32(term_i)];
    }
    arena[arena[18u] + compact_index] = expected_close;
    arena[arena[19u] + compact_index] = is_close;
  }
  if (compact_index == 0u) {
    arena[1u] = compact_count;
  }
}

@compute @workgroup_size(256)
fn structure_tree_leaves(
  @builtin(global_invocation_id) invocation: vec3<u32>,
) {
  let index = linear_invocation_index(invocation);
  let tree_leaves = dispatch_params.block_sums_offset;
  if (index >= tree_leaves) {
    return;
  }
  var depth_after = 0xffffffffu;
  if (index < arena[1u]) {
    // Excess closers make the prefix depth negative. Bias both sides of
    // the range minimum so -1 sorts below zero and never equals the sentinel.
    depth_after = scan_scratch[dispatch_params.input_offset + index] ^ 0x80000000u;
    if (arena[arena[18u] + index] != 0xffffffffu) {
      depth_after += 1u;
    } else if (arena[arena[19u] + index] == 1u) {
      depth_after -= 1u;
    }
  }
  scan_scratch[
    dispatch_params.output_offset + tree_leaves + index
  ] = depth_after;
}

@compute @workgroup_size(256)
fn structure_tree_level(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) workgroup: vec3<u32>,
) {
  let levels = dispatch_params.round;
  let start_count = dispatch_params.count;
  let tree_offset = dispatch_params.input_offset;
  let group = linear_workgroup_index(workgroup);
  let idx0 = group * 256u + lane;
  var val = 0xffffffffu;
  if (idx0 < start_count) {
    let child_base = tree_offset + start_count * 2u + idx0 * 2u;
    val = min(scan_scratch[child_base], scan_scratch[child_base + 1u]);
    scan_scratch[tree_offset + start_count + idx0] = val;
  }
  scan_values[lane] = val;
  workgroupBarrier();

  var step = 1u;
  loop {
    if (step >= levels) {
      break;
    }
    let cur_count = start_count >> step;
    let active_lanes = 256u >> step;
    var next_val = 0xffffffffu;
    if (lane < active_lanes) {
      let idx = group * active_lanes + lane;
      if (idx < cur_count) {
        next_val = min(scan_values[lane * 2u], scan_values[lane * 2u + 1u]);
        scan_scratch[tree_offset + cur_count + idx] = next_val;
      }
    }
    workgroupBarrier();
    if (lane < active_lanes) {
      scan_values[lane] = next_val;
    }
    workgroupBarrier();
    step += 1u;
  }
}

fn structure_range_min(begin: u32, end: u32) -> u32 {
  let tree_offset = dispatch_params.output_offset;
  let tree_leaves = dispatch_params.block_sums_offset;
  var left = begin + tree_leaves;
  var right = end + tree_leaves;
  var result = 0xffffffffu;
  while (left < right) {
    if ((left & 1u) == 1u) {
      result = min(result, scan_scratch[tree_offset + left]);
      left += 1u;
    }
    if ((right & 1u) == 1u) {
      right -= 1u;
      result = min(result, scan_scratch[tree_offset + right]);
    }
    left /= 2u;
    right /= 2u;
  }
  return result;
}

// A failed token's spec is no longer needed. Keep the expected terminal
// and the missing-closer bit for host diagnostics, plus the first failure
// in the resident header. Each delimiter has exactly one reporting lane.
fn delimiter_error(index: u32, expected: u32, unclosed: u32) {
  arena[arena[13u] + index * TOKEN_WORDS + 3u] = 0u - ((expected + 2u) * 2u + unclosed);
  atomicMin(&candidates[0u], index * 4u + 3u);
}

@compute @workgroup_size(256)
fn match_delimiters(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let open_index = linear_invocation_index(invocation);
  if (open_index >= arena[1u]) {
    return;
  }
  let expected_close = arena[arena[18u] + open_index];
  if (expected_close == 0xffffffffu) {
    return;
  }
  let depth = scan_scratch[dispatch_params.input_offset + open_index] ^ 0x80000000u;
  if (structure_range_min(open_index + 1u, arena[1u]) > depth) {
    delimiter_error(open_index, expected_close, 1u);
    return;
  }
  var low = open_index + 1u;
  var high = arena[1u];
  loop {
    if (low >= high) {
      break;
    }
    let middle = low + (high - low) / 2u;
    if (structure_range_min(open_index + 1u, middle + 1u) <= depth) {
      high = middle;
    } else {
      low = middle + 1u;
    }
  }
  let close_index = low;
  arena[arena[17u] + open_index] = close_index;
  arena[arena[17u] + close_index] = open_index;
  let actual_close = terminal(close_index);
  if (actual_close < 0i || u32(actual_close) != expected_close) {
    delimiter_error(close_index, expected_close, 0u);
  }
}

@compute @workgroup_size(256)
fn validate_delimiters(
  @builtin(global_invocation_id) invocation: vec3<u32>,
) {
  let token_index = linear_invocation_index(invocation);
  if (token_index >= arena[1u]) {
    return;
  }
  if (
    arena[arena[19u] + token_index] == 1u &&
    arena[arena[17u] + token_index] == 0xffffffffu
  ) {
    delimiter_error(token_index, 0xffffffffu, 0u);
  }
}

@compute @workgroup_size(1)
fn structure() {
  if (arena[0u] != 0u) {
    return;
  }
  let packed_error = atomicLoad(&candidates[0u]);
  if (packed_error == 0xffffffffu) {
    return;
  }
  let token_index = packed_error / 4u;
  let kind = packed_error & 3u;
  if (kind == 1u) {
    let start = token_word(token_index, 1u);
    var unit = 0u;
    if ((start >> 1u) < arrayLength(&source_units)) {
      unit = source_unit(start);
    }
    fail(
      ${STATUS_LEXICAL}u,
      start,
      token_word(token_index, 2u),
      start,
      unit,
      0u,
    );
    return;
  }
  if (kind == 2u) {
    fail(
      ${STATUS_SYNTAX}u,
      token_word(token_index, 1u),
      token_word(token_index, 2u),
      token_index,
      token_word(token_index, 3u),
      plan[0u],
    );
    return;
  }
  var expected = arena[arena[18u] + token_index];
  var actual = 0xffffffffu;
  let matched = arena[arena[17u] + token_index];
  if (arena[arena[19u] + token_index] == 1u) {
    actual = u32(terminal(token_index));
    if (matched != 0xffffffffu) {
      expected = arena[arena[18u] + matched];
    }
  } else if (matched != 0xffffffffu) {
    actual = u32(terminal(matched));
  }
  fail(
    ${STATUS_DELIMITER}u,
    token_word(token_index, 1u),
    token_word(token_index, 2u),
    token_index,
    expected,
    actual,
  );
}

struct RegionSummary {
  accepted: u32,
  end: u32,
  events: u32,
  diagnostic_position: u32,
  diagnostic_context: u32,
  stable: u32,
}

// Root-chain linking reuses candidate words 3 through 9. Always leave the
// last contraction result in words 10 through 14, even for an even round count.
const FINAL_SUMMARY = 10u;

fn diagnostic_value(island: u32, state: u32) -> u32 {
  return (island << 16u) | (state - island_word(island, 1u));
}

fn candidate_at_token_term(
  island: u32,
  token_index: u32,
  token_terminal: u32,
) -> u32 {
  let width = arena[22u];
  let locator_base = plan[12u] + token_terminal * width;
  let lookup_offset = arena[26u];
  let slot_limit = arena[27u];
  var slot = 0u;
  while (slot < width) {
    let located = plan[locator_base + slot];
    if (located == 0u) {
      return 0xffffffffu;
    }
    if (located == island + 1u) {
      let candidate_slot = token_index * width + slot;
      if (candidate_slot >= slot_limit) {
        return 0xffffffffu;
      }
      return arena[lookup_offset + candidate_slot];
    }
    slot += 1u;
  }
  return 0xffffffffu;
}

fn located_candidate_for_island(
  island: u32,
  initial: u32,
) -> u32 {
  let token_count = arena[1u];
  let cursor = next_syntax(initial, token_count);
  if (cursor >= token_count) {
    return 0xffffffffu;
  }
  let token_terminal = terminal(cursor);
  if (token_terminal < 0i || u32(token_terminal) >= plan[11u]) {
    return 0xffffffffu;
  }
  return candidate_at_token_term(island, cursor, u32(token_terminal));
}

struct ChildMatch {
  candidate: u32,
  transition: u32,
  end: u32,
  events: u32,
  stable: u32,
  farthest: u32,
  context: u32,
  ambiguous: bool,
}

override SCOPED: bool = false;
const CONTRACT = 0u;
const SELECT_CHILDREN = 1u;
const EMIT = 2u;

// A candidate can change its accepted end or event count as nested matches
// become available. During contraction word 2 points to older versions in the
// unused output area. During top-down selection it holds the remaining rounds,
// then 1 for a selected node. The header is larger than the maximum budget.
fn child_version(id: u32, base: u32, budget: u32, mode: u32) -> vec2<u32> {
  let since = candidate_word(id, base);
  if (mode == SELECT_CHILDREN && (since == 0u || since > budget)) {
    var link = candidate_word(id, 2u);
    while (link >= ${HEADER_WORDS}u) {
      let span = arena[link + 1u];
      if (budget >= (span & 255u) && budget <= (span >> 8u)) {
        return vec2<u32>(arena[link + 2u], arena[link + 3u]);
      }
      link = arena[link];
    }
    return vec2<u32>(0u);
  }
  if (
    since == 0u ||
    (mode == EMIT && (candidate_word(id, 2u) != 1u || since != budget))
  ) {
    return vec2<u32>(0u);
  }
  return vec2<u32>(candidate_word(id, base + 1u), candidate_word(id, base + 2u));
}

// A caller can stop an unpaired child at a closer that its ordinary run
// consumed, or block an already active leading call. Revisit only that path
// on the device. Each frame costs one round and emits no speculative nodes.
struct CallFrame {
  candidate: u32,
  limit: u32,
  cursor: u32,
  state: u32,
  next: u32,
  best: u32,
  target_state: u32,
  events: u32,
}

fn active_caller(parent: u32, child: u32, limit: u32, mode: u32) -> bool {
  let start = candidate_word(child, 1u);
  let island = candidate_word(child, 0u);
  var caller = parent;
  loop {
    if (candidate_word(caller, 1u) != start || candidate_word(caller, 15u) != limit) { break; }
    if (candidate_word(caller, 0u) == island) { return true; }
    if (mode != SELECT_CHILDREN || caller == 0u) { break; }
    caller = candidate_word(caller, 9u);
  }
  return false;
}

fn revisit(
  parent: u32, child: u32, limit: u32, budget: u32, mode: u32,
) -> vec4<u32> {
  if (active_caller(parent, child, limit, mode)) {
    return vec4<u32>(0u, 0u, 0u, 0xffffffffu);
  }
  var stack: array<CallFrame, ${MAX_CONTRACTION_ROUNDS}>;
  var end = 0u;
  var depth = 0u;
  var frame = CallFrame(child, limit, candidate_word(child, 1u),
    island_word(candidate_word(child, 0u), 1u), 0u, 0u, 0u, 0u);
  var farthest = 0u;
  var context = 0xffffffffu;
  loop {
    let island = candidate_word(frame.candidate, 0u);
    let cursor = frame.cursor;
    if (cursor < frame.limit) {
      if (frame.next == 0u && cursor >= farthest) {
        farthest = cursor;
        context = diagnostic_value(island, frame.state);
      }
      let symbol = u32(terminal(cursor));
      if (depth + 1u < budget && frame.next < state_word(frame.state, 2u)) {
        let edge = state_word(frame.state, 1u) + frame.next;
        frame.next += 1u;
        let nested = transition_word(edge, 0u);
        let id = candidate_at_token_term(nested, cursor, symbol);
        if (id == 0xffffffffu) { continue; }
        var stop = frame.limit;
        if ((island_word(nested, 2u) & 1u) != 0u) {
          stop = candidate_word(id, 15u);
          if (stop > frame.limit) { continue; }
        }
        stack[depth] = frame;
        var blocked = active_caller(parent, id, stop, mode);
        for (var i = depth + 1u; i > 0u; i -= 1u) {
          let saved = stack[i - 1u];
          if (saved.limit != stop || candidate_word(saved.candidate, 1u) != cursor) { break; }
          if (saved.candidate == id) { blocked = true; break; }
        }
        if (blocked) { continue; }
        depth += 1u;
        frame = CallFrame(id, stop, cursor, island_word(nested, 1u), 0u, 0u, 0u, 0u);
        continue;
      }
      let direct = dense_transition_word(frame.state, symbol, 9u) == 1u;
      if (frame.best > 0u || direct) {
        let after = next_syntax(cursor + 1u, frame.limit);
        if (direct && frame.best == after) {
          frame.cursor = 0xffffffffu;
          continue;
        }
        if (frame.best > 0u) {
          frame.cursor = frame.best;
          frame.state = frame.target_state;
        } else {
          frame.cursor = after;
          frame.state = dense_transition_word(frame.state, symbol, 7u);
        }
        frame.next = 0u;
        frame.best = 0u;
        frame.events += 1u;
        continue;
      }
    }
    let accepted = cursor <= frame.limit && frame.events > 0u &&
      state_word(frame.state, 0u) == 1u &&
      ((island_word(island, 2u) & 1u) == 0u || cursor == frame.limit);
    if (depth == 0u) {
      end = select(0u, cursor, accepted);
      break;
    }
    depth -= 1u;
    frame = stack[depth];
    if (accepted) {
      end = next_syntax(cursor, frame.limit);
      if (end == frame.best) {
        frame.cursor = 0xffffffffu;
      } else if (end > frame.best) {
        frame.best = end;
        frame.target_state = transition_word(state_word(frame.state, 1u) + frame.next - 1u, 1u);
      }
    }
  }
  return vec4<u32>(end, frame.events, farthest, context);
}

// Match the CPU transducer in contraction, root linking, reachability and
// emission. A tie rejects this path. A longer island beats a direct token.
fn match_child(
  parent: u32, state: u32, cursor: u32, symbol: u32, limit: u32,
  base: u32, budget: u32, mode: u32,
) -> ChildMatch {
  var best: ChildMatch;
  best.candidate = 0xffffffffu;
  best.context = 0xffffffffu;
  best.stable = 1u;
  let count = state_word(state, 2u);
  if ((budget == 0u && mode != CONTRACT) || count == 0u || symbol >= plan[11u]) {
    return best;
  }
  let first = state_word(state, 1u);
  for (var index = 0u; index < count; index += 1u) {
    let edge = first + index;
    let island = transition_word(edge, 0u);
    var id = candidate_at_token_term(island, cursor, symbol);
    if (id == 0xffffffffu) { continue; }
    let flags = island_word(island, 6u);
    let second = (flags & 4u) != 0u && mode != CONTRACT &&
      candidate_word(id, 2u) == 1u && candidate_word(id, FINAL_SUMMARY) > budget;
    if (mode == EMIT && second) { id += 1u; }
    let natural = candidate_word(id, 15u);
    if (natural == 0xffffffffu) { continue; }
    if (mode == CONTRACT && candidate_word(id, 4u) != 0xfffffffdu) {
      best.stable = 0u;
    }
    if (budget == 0u) { continue; }
    var version = child_version(id, base, budget, mode);
    var farthest = candidate_word(id, base + 3u);
    var context = candidate_word(id, base + 4u);
    if (SCOPED && mode != EMIT) {
      let bounded = natural > limit;
      if (bounded && (island_word(island, 2u) & 1u) != 0u) { continue; }
      // Selection may use an earlier contract version. Its reads are
      // covered by the high-water mark, except in reused root chain slots.
      var crossed = farthest >= limit;
      if (mode == SELECT_CHILDREN) {
        crossed = candidate_word(id, 3u) >= limit || plan[14u] == island + 1u;
      }
      let leading = flags >= 2u && candidate_word(parent, 1u) == cursor &&
        island_word(candidate_word(parent, 0u), 6u) >= 2u;
      if (leading || (bounded && crossed)) {
        let run = revisit(parent, id, min(limit, natural), budget, mode);
        version = run.xy;
        farthest = run.z;
        context = run.w;
        best.stable = 0u;
      } else if (bounded) {
        // Only trivia lay between the closing token and this end.
        version.x = min(version.x, limit);
      }
    }
    if (mode == CONTRACT && context != 0xffffffffu && farthest >= best.farthest) {
      best.farthest = farthest;
      best.context = context;
    }
    let end = version.x;
    if (end <= cursor || end > limit) { continue; }
    if (best.end != 0u) {
      // Paired boundaries can leave trailing trivia outside the island.
      let next = next_syntax(end, limit);
      let previous = next_syntax(best.end, limit);
      if (next < previous) { continue; }
      if (next == previous) {
        best.ambiguous = true;
        return best;
      }
    }
    best.candidate = id;
    if (mode == SELECT_CHILDREN && second) { best.candidate += 1u; }
    best.transition = edge;
    best.end = end;
    best.events = version.y;
  }
  if (
    best.end > 0u &&
    dense_transition_word(state, symbol, 9u) == 1u &&
    next_syntax(cursor + 1u, best.end) == best.end
  ) {
    best.ambiguous = true;
  }
  return best;
}

fn candidate_for_island(
  island: u32,
  initial: u32,
) -> u32 {
  let candidate = located_candidate_for_island(island, initial);
  if (
    candidate != 0xffffffffu &&
    candidate_word(candidate, FINAL_SUMMARY) != 0u
  ) {
    return candidate;
  }
  return 0xffffffffu;
}

fn region_limit_term(island: u32, start: u32, token_terminal: u32) -> u32 {
  let kind = island_word(island, 2u);
  if (kind == 1u || kind == 3u) {
    if (token_terminal != island_word(island, 3u)) {
      return 0xffffffffu;
    }
    let close = arena[arena[17u] + start];
    if (close == 0xffffffffu) {
      return 0xffffffffu;
    }
    // Active calls compare syntax limits. Trivia after the closer must not
    // make a second call at the same token appear to have a narrower scope.
    return next_syntax(close + 1u, arena[1u]);
  }
  return arena[1u];
}

fn summarize_region(candidate: u32, child_base: u32) -> RegionSummary {
  let island = candidate_word(candidate, 0u);
  var cursor = candidate_word(candidate, 1u);
  let limit = candidate_word(candidate, 15u);
  var state = island_word(island, 1u);
  var events = 0u;
  var farthest = cursor;
  var diagnostic_context = diagnostic_value(island, state);
  var dependencies_stable = 1u;
  let terminal_symbols = plan[11u];
  let is_root = candidate == 0u;
  let budget = select(dispatch_params.round, arena[21u], is_root);
  let root_loop_id = plan[14u];
  let root_loop_state = plan[15u];
  loop {
    cursor = next_syntax(cursor, limit);
    if (cursor < limit) {
      if (cursor >= farthest) {
        farthest = cursor;
        diagnostic_context = diagnostic_value(island, state);
      }
      let token_terminal = terminal(cursor);
      let valid_terminal = token_terminal >= 0i &&
        u32(token_terminal) < terminal_symbols;
      let child = match_child(
        candidate, state, cursor, u32(token_terminal), limit, child_base, budget, CONTRACT,
      );
      dependencies_stable &= child.stable;
      if (child.context != 0xffffffffu && child.farthest >= farthest) {
        farthest = child.farthest;
        diagnostic_context = child.context;
      }
      if (child.ambiguous) {
        return RegionSummary(0u, cursor, events, farthest, diagnostic_context, dependencies_stable);
      }
      if (child.end > 0u) {
        let child_candidate = child.candidate;
        let child_target = transition_word(child.transition, 1u);
        if (
          is_root &&
          root_loop_id != 0u &&
          state == root_loop_state &&
          child_candidate == arena[30u]
        ) {
          let chain_count = candidate_word(child_candidate, 5u);
          if (chain_count > 0u) {
            arena[31u] = events;
            cursor = candidate_word(child_candidate, 8u);
            state = child_target;
            events += chain_count;
            continue;
          }
        }
        if (is_root) {
          set_candidate_word(child_candidate, 2u, arena[21u]);
          set_candidate_word(child_candidate, FINAL_SUMMARY, arena[21u]);
          set_candidate_word(child_candidate, FINAL_SUMMARY + 1u, child.end);
          set_candidate_word(child_candidate, FINAL_SUMMARY + 2u, child.events);
          set_candidate_word(child_candidate, 9u, 0u);
          arena[arena[18u] + cursor] = events;
          arena[arena[19u] + cursor] = child_candidate;
          arena[arena[25u] + cursor] = transition_word(child.transition, 2u);
        }
        cursor = child.end;
        state = child_target;
        events += 1u;
        continue;
      }

      if (
        valid_terminal &&
        dense_transition_word(state, u32(token_terminal), 9u) == 1u
      ) {
        if (is_root) {
          arena[arena[18u] + cursor] = events;
          arena[arena[19u] + cursor] = 0x80000000u | state;
        }
        state = dense_transition_word(state, u32(token_terminal), 7u);
        cursor += 1u;
        events += 1u;
        continue;
      }
    }

    break;
  }
  var accepted = state_word(state, 0u);
  let kind = island_word(island, 2u);
  if (
    accepted == 1u &&
    (kind == 1u || kind == 3u) &&
    next_syntax(cursor, limit) != limit
  ) {
    accepted = 0u;
  }
  return RegionSummary(
    accepted,
    cursor,
    events,
    farthest,
    diagnostic_context,
    dependencies_stable,
  );
}

// A proven repeated region ends by the start of the next candidate. The
// compacted IDs are ordered by token, so disjoint regions need no suffix scan.
fn long_region_limit(candidate: u32) -> u32 {
  if (plan[13u] != 0u && candidate + 1u < arena[20u]) {
    return candidate_word(candidate + 1u, 1u);
  }
  return candidate_word(candidate, 15u);
}

fn is_parallel_long_candidate(candidate: u32) -> bool {
  if (plan[19u] == 0u || candidate == 0u) {
    return false;
  }
  let limit = long_region_limit(candidate);
  if (limit == 0xffffffffu) {
    return false;
  }
  let island = candidate_word(candidate, 0u);
  if (island_word(island, 7u) == 0u) {
    return false;
  }
  let start = candidate_word(candidate, 1u);
  if (limit - start <= ${LONG_REGION_THRESHOLD}u) {
    return false;
  }
  // Terminated candidates use EOF as their upper bound. A leading terminator
  // is cheap to recognize in the ordinary pass even far from EOF.
  return island_word(island, 2u) != 2u ||
    u32(terminal(start)) != island_word(island, 4u);
}

fn starts_region(index: u32, term: u32) -> bool {
  var required = plan[13u];
  if (plan[20u] != 0u) {
    required = plan[plan[20u] + term];
  }
  if (required == 0u) {
    return true;
  }
  var previous = index;
  while (previous > 0u) {
    previous -= 1u;
    let symbol = terminal(previous);
    if (symbol >= 0i) {
      return u32(symbol) + 1u == required;
    }
  }
  // Only the strict repeated region can also start at the beginning.
  return plan[13u] != 0u;
}

fn locator_count(index: u32) -> u32 {
  let symbol = u32(terminal(index));
  if (symbol >= plan[11u] || !starts_region(index, symbol)) {
    return 0u;
  }
  return plan[plan[16u] + symbol];
}

@compute @workgroup_size(256)
fn regions(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let candidate_slot = linear_invocation_index(invocation);
  let width = arena[22u];
  if (candidate_slot >= dispatch_params.count) {
    return;
  }
  let token_count = arena[1u];
  if (candidate_slot == 0u) {
    arena[30u] = 0xffffffffu;
    arena[31u] = 0u;
    arena[38u] = 0u;
    arena[39u] = 0u;
    atomicStore(&candidates[6u], 0u);
    if (arena[0u] != 0u) {
      arena[20u] = 0u;
      write_dispatch(32u, 0u);
      write_dispatch(35u, 0u);
      return;
    }
    let total_candidates = scan_scratch[dispatch_params.block_sums_offset] + 1u;
    arena[20u] = total_candidates;
    write_dispatch(32u, (total_candidates + 255u) / 256u);
    // Disjoint long regions each consume over 256 tokens. Schedule enough
    // groups for all of them and at least one lane per candidate incl. root.
    var long_groups = (total_candidates + 31u) / 32u;
    if (plan[13u] != 0u) {
      long_groups = min(total_candidates, token_count / 256u + 1u);
    }
    write_dispatch(35u, long_groups);
    let root_start = next_syntax(0u, token_count);
    atomicStore(&candidates[0u], plan[6u]);
    atomicStore(&candidates[1u], root_start);
    atomicStore(&candidates[2u], 0u);
    atomicStore(&candidates[3u], 0xffffffffu);
    atomicStore(&candidates[4u], 0xffffffffu);
    for (var root_word = 5u; root_word < 15u; root_word += 1u) {
      atomicStore(&candidates[root_word], 0u);
    }
    atomicStore(&candidates[15u], token_count);
  }
  if (arena[0u] != 0u || candidate_slot >= token_count * width) {
    return;
  }
  if (candidate_slot < token_count) {
    arena[arena[18u] + candidate_slot] = 0xffffffffu;
    arena[arena[19u] + candidate_slot] = 0xffffffffu;
    arena[arena[25u] + candidate_slot] = 0xffffffffu;
    arena[arena[28u] + candidate_slot] = scan_scratch[candidate_slot];
  }
  var token_index = candidate_slot;
  var slot = 0u;
  if (width > 1u) {
    token_index = candidate_slot / width;
    slot = candidate_slot % width;
  }
  let token_terminal = terminal(token_index);
  if (token_terminal < 0i || u32(token_terminal) >= plan[11u]) {
    return;
  }
  let term_u = u32(token_terminal);
  let located = plan[
    plan[12u] + term_u * width + slot
  ];
  if (located == 0u) {
    return;
  }
  let lookup_cell = arena[26u] + candidate_slot;
  if (!starts_region(token_index, term_u)) {
    arena[lookup_cell] = 0xffffffffu;
    return;
  }
  let candidate = scan_scratch[
    dispatch_params.output_offset + token_index
  ] + 1u + slot;
  arena[lookup_cell] = candidate;
  let island = (located & 0x7fffffffu) - 1u;
  var limit = 0xffffffffu;
  if ((located & 0x80000000u) == 0u) {
    limit = region_limit_term(island, token_index, term_u);
  }
  set_candidate_word(candidate, 0u, island);
  set_candidate_word(candidate, 1u, token_index);
  set_candidate_word(candidate, 2u, 0u);
  set_candidate_word(candidate, 3u, 0u);
  set_candidate_word(candidate, 4u, 0xffffffffu);
  for (var w = 5u; w < 15u; w += 1u) {
    set_candidate_word(candidate, w, 0u);
  }
  set_candidate_word(candidate, 15u, limit);
}

@compute @workgroup_size(256)
fn contract_regions(@builtin(global_invocation_id) invocation: vec3<u32>) {
  if (arena[0u] != 0u) {
    return;
  }
  let round = dispatch_params.round;
  if (round > 0u && arena[38u + (round & 1u)] < round) {
    return;
  }
  let candidate = linear_invocation_index(invocation);
  if (candidate == 0u || candidate >= arena[20u]) {
    return;
  }
  let stable = candidate_word(candidate, 4u);
  if (
    stable == 0xfffffffdu ||
    candidate_word(candidate, 15u) == 0xffffffffu ||
    is_parallel_long_candidate(candidate)
  ) {
    return;
  }
  let to_final = ((round + arena[21u]) & 1u) == 1u;
  let read_base = select(FINAL_SUMMARY, 5u, to_final);
  let base = select(5u, FINAL_SUMMARY, to_final);
  if (stable == 0xfffffffeu) {
    for (var w = 0u; w < 5u; w += 1u) {
      set_candidate_word(candidate, base + w, candidate_word(candidate, read_base + w));
    }
    set_candidate_word(candidate, 4u, 0xfffffffdu);
    return;
  }
  let summary = summarize_region(candidate, read_base);
  if (SCOPED) {
    set_candidate_word(candidate, 3u, max(candidate_word(candidate, 3u), summary.diagnostic_position));
  }
  // Zero rejects. For an accepted span retain the first budget at which
  // this version became available. Most candidates never need a snapshot.
  var since = summary.accepted * (round + 1u);
  var previous = 0u;
  if (round > 0u && (island_word(candidate_word(candidate, 0u), 6u) & 1u) != 0u) {
    previous = candidate_word(candidate, read_base);
  }
  if (previous != 0u) {
    let end = candidate_word(candidate, read_base + 1u);
    let events = candidate_word(candidate, read_base + 2u);
    if (since != 0u && end == summary.end && events == summary.events) {
      since = previous;
    } else {
      let link = arena[14u] + atomicAdd(&candidates[5u], 4u);
      if (link + 4u <= arena[17u]) {
        arena[link] = candidate_word(candidate, 2u);
        arena[link + 1u] = previous | (round << 8u);
        arena[link + 2u] = end;
        arena[link + 3u] = events;
        set_candidate_word(candidate, 2u, link);
      }
    }
  }
  // Even an accepted region can change when a nested alternative becomes
  // available. Freeze only after its child summaries have stopped changing.
  set_candidate_word(candidate, base, since);
  set_candidate_word(candidate, base + 1u, summary.end);
  set_candidate_word(candidate, base + 2u, summary.events);
  set_candidate_word(candidate, base + 3u, summary.diagnostic_position);
  set_candidate_word(candidate, base + 4u, summary.diagnostic_context);
  if (round + 1u < arena[21u]) {
    if (summary.stable == 1u) {
      set_candidate_word(candidate, 4u, 0xfffffffeu);
    }
    signal_next_round(round);
  }
}

// Stripe adjacent regions across groups. Each group filters 256 slots.
// Broadcast the mask so all lanes enter the same chunk loops.
fn parallel_regions(first: u32, stride: u32, lane: u32, emitting: bool) {
  for (var slot = lane; slot < 256u; slot += LONG_LANES) {
    let candidate = first + slot * stride;
    if (
      arena[0u] == 0u && candidate < arena[20u] &&
      (!emitting || candidate_word(candidate, 2u) == 1u) &&
      is_parallel_long_candidate(candidate)
    ) {
      atomicOr(&long_mask[slot / 32u], 1u << (slot % 32u));
    }
  }
  workgroupBarrier();
  if (lane < 8u) {
    long_bits[lane] = atomicLoad(&long_mask[lane]);
  }
  let masks = workgroupUniformLoad(&long_bits);
  for (var index = 0u; index < 8u; index += 1u) {
    var mask = masks[index];
    while (mask != 0u) {
      let selected = first + (index * 32u + firstTrailingBit(mask)) * stride;
      if (emitting) {
        emit_long_region(selected, lane);
      } else {
        contract_long_region(selected, lane);
      }
      mask &= mask - 1u;
      workgroupBarrier();
    }
  }
}

// Seven states fit in three bits. Keep both the exit state and the state
// entering the last syntax token, which is where the CPU reports a failure.
const CHUNK_STOP: u32 = 0x80u;

fn chunk_transition(
  state_offset: u32, local_state: u32, begin: u32, end: u32,
) -> vec2<u32> {
  var state = state_offset + local_state;
  var cursor = begin;
  var events = 0u;
  var stopped = 0u;
  var position = 0xffffffffu;
  var before = state;
  loop {
    cursor = next_syntax(cursor, end);
    if (cursor >= end) {
      break;
    }
    position = cursor;
    before = state;
    let symbol = terminal(cursor);
    if (
      symbol < 0i || u32(symbol) >= plan[11u] ||
      dense_transition_word(state, u32(symbol), 9u) != 1u
    ) {
      stopped = CHUNK_STOP;
      break;
    }
    state = dense_transition_word(state, u32(symbol), 7u);
    cursor += 1u;
    events += 1u;
  }
  let states = ((before - state_offset) << 3u) | (state - state_offset);
  return vec2<u32>((events << 8u) | stopped | states, position);
}

@compute @workgroup_size(LONG_LANES)
fn contract_long_regions(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) workgroup: vec3<u32>,
  @builtin(num_workgroups) grid: vec3<u32>,
) {
  parallel_regions(linear_workgroup_index(workgroup), grid.x * grid.y, lane, false);
}

fn contract_long_region(candidate: u32, lane: u32) {
  let island = candidate_word(candidate, 0u);
  let state_count = island_word(island, 7u);
  let state_offset = island_word(island, 5u);
  let start = candidate_word(candidate, 1u);
  let limit = long_region_limit(candidate);
  let region_length = limit - start;
  let chunk_size = (region_length + LONG_LANES - 1u) / LONG_LANES;
  let chunk_start = min(limit, start + lane * chunk_size);
  let chunk_end = min(limit, chunk_start + chunk_size);

  for (var local_state = 0u; local_state < state_count; local_state += 1u) {
    let result = chunk_transition(state_offset, local_state, chunk_start, chunk_end);
    let index = lane * ${MAX_PARALLEL_CHUNK_STATES}u + local_state;
    long_targets[index] = result.x;
    long_positions[index] = result.y;
  }
  workgroupBarrier();

  if (lane != 0u) {
    return;
  }
  var state = island_word(island, 1u);
  var end = limit;
  var events = 0u;
  var diagnostic_position = start;
  var diagnostic_state = state;
  var chunk = 0u;
  loop {
    if (chunk >= LONG_LANES || start + chunk * chunk_size >= limit) {
      break;
    }
    let state_local = state - state_offset;
    let index = chunk * ${MAX_PARALLEL_CHUNK_STATES}u + state_local;
    let outcome = long_targets[index];
    state = state_offset + (outcome & 7u);
    events += outcome >> 8u;
    let position = long_positions[index];
    if (position != 0xffffffffu) {
      diagnostic_position = position;
      diagnostic_state = state_offset + ((outcome >> 3u) & 7u);
    }
    if ((outcome & CHUNK_STOP) != 0u) {
      end = position;
      break;
    }
    chunk += 1u;
  }
  var accepted = state_word(state, 0u);
  let kind = island_word(island, 2u);
  if ((kind == 1u || kind == 3u) && end != limit) { accepted = 0u; }
  let diagnostic_context = diagnostic_value(island, diagnostic_state);
  set_candidate_word(candidate, 3u, diagnostic_position);
  for (var base = 5u; base <= FINAL_SUMMARY; base += 5u) {
    set_candidate_word(candidate, base, accepted);
    set_candidate_word(candidate, base + 1u, end);
    set_candidate_word(candidate, base + 2u, events);
    set_candidate_word(candidate, base + 3u, diagnostic_position);
    set_candidate_word(candidate, base + 4u, diagnostic_context);
  }
  set_candidate_word(candidate, 4u, 0xfffffffdu);
}

@compute @workgroup_size(256)
fn root_chain_init(
  @builtin(global_invocation_id) invocation: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  if (lane == 0u) {
    atomicStore(&rc_count, 0u);
  }
  workgroupBarrier();
  var is_active = 0u;
  var candidate = 0xffffffffu;
  var loop_island = 0u;
  var local_idx = 0u;
  if (arena[0u] == 0u && plan[14u] != 0u) {
    let cand = linear_invocation_index(invocation);
    if (cand > 0u && cand < arena[20u]) {
      loop_island = plan[14u] - 1u;
      if (candidate_word(cand, 0u) == loop_island) {
        if (candidate_word(cand, FINAL_SUMMARY) != 0u) {
          is_active = 1u;
          candidate = cand;
          local_idx = atomicAdd(&rc_count, 1u);
        }
      }
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    let wg_total = atomicLoad(&rc_count);
    if (wg_total > 0u) {
      rc_base = atomicAdd(&candidates[6u], wg_total);
    }
  }
  workgroupBarrier();
  if (is_active == 0u) {
    return;
  }
  let out_idx = rc_base + local_idx;
  scan_scratch[dispatch_params.input_offset + out_idx] = candidate;
  let chain_end = candidate_word(candidate, FINAL_SUMMARY + 1u);
  var next_candidate = located_candidate_for_island(loop_island, chain_end);
  if (
    next_candidate == 0xffffffffu ||
    candidate_word(next_candidate, FINAL_SUMMARY) == 0u
  ) {
    next_candidate = 0xffffffffu;
  }
  set_candidate_word(candidate, 3u, 0xffffffffu);
  set_candidate_word(candidate, 4u, 0u);
  set_candidate_word(candidate, 5u, 0u);
  set_candidate_word(candidate, 6u, 0xffffffffu);
  set_candidate_word(candidate, 7u, 0u);
  set_candidate_word(candidate, 8u, 0u);
  set_candidate_word(candidate, 9u, next_candidate);
}

@compute @workgroup_size(1)
fn root_chain_start() {
  let chain_count = atomicLoad(&candidates[6u]);
  if (arena[0u] != 0u || plan[14u] == 0u || chain_count == 0u) {
    arena[32u] = 0u;
    write_dispatch(33u, 0u);
    return;
  }
  arena[32u] = chain_count;
  write_dispatch(33u, (chain_count + 255u) / 256u);
  let loop_island = plan[14u] - 1u;
  let root_island = candidate_word(0u, 0u);
  var cursor = candidate_word(0u, 1u);
  let limit = candidate_word(0u, 15u);
  var state = island_word(root_island, 1u);
  loop {
    cursor = next_syntax(cursor, limit);
    if (state == plan[15u]) {
      let child = candidate_for_island(loop_island, cursor);
      if (child != 0xffffffffu) {
        arena[30u] = child;
      }
      return;
    }
    if (cursor >= limit) {
      return;
    }
    let token_terminal = terminal(cursor);
    let valid_terminal = token_terminal >= 0i && u32(token_terminal) < plan[11u];
    let child = match_child(
      0u, state, cursor, u32(token_terminal), limit, FINAL_SUMMARY, arena[21u], CONTRACT,
    );
    if (child.ambiguous) { return; }
    if (child.end > 0u) {
      cursor = child.end;
      state = transition_word(child.transition, 1u);
      continue;
    }
    if (
      valid_terminal &&
      dense_transition_word(state, u32(token_terminal), 9u) == 1u
    ) {
      state = dense_transition_word(state, u32(token_terminal), 7u);
      cursor += 1u;
      continue;
    }
    return;
  }
}

@compute @workgroup_size(256)
fn root_chain_link(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let chain_index = linear_invocation_index(invocation);
  if (chain_index >= arena[32u] || arena[30u] == 0xffffffffu) {
    return;
  }
  let candidate = scan_scratch[dispatch_params.input_offset + chain_index];
  if (candidate < arena[30u]) {
    return;
  }
  let successor = candidate_word(candidate, 9u);
  if (successor != 0xffffffffu) {
    min_candidate_word(successor, 3u, candidate);
  }
}

@compute @workgroup_size(256)
fn root_chain_finalize(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let chain_index = linear_invocation_index(invocation);
  if (chain_index >= arena[32u]) {
    return;
  }
  let candidate = scan_scratch[dispatch_params.input_offset + chain_index];
  var parent = candidate_word(candidate, 3u);
  var distance = 1u;
  if (parent == 0xffffffffu) {
    parent = candidate;
    distance = 0u;
  }
  set_candidate_word(candidate, 3u, parent);
  set_candidate_word(candidate, 4u, distance);
  set_candidate_word(candidate, 6u, parent);
  set_candidate_word(candidate, 7u, distance);
}

@compute @workgroup_size(256)
fn root_chain_jump(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let chain_index = linear_invocation_index(invocation);
  if (chain_index >= arena[32u]) {
    return;
  }
  let candidate = scan_scratch[dispatch_params.input_offset + chain_index];
  let read_base = 3u + (dispatch_params.round & 1u) * 3u;
  let write_base = 3u + (1u - (dispatch_params.round & 1u)) * 3u;
  var root = candidate;
  var distance = 0u;
  for (var hop = 0u; hop < 16u; hop += 1u) {
    let parent = candidate_word(root, read_base);
    distance += candidate_word(root, read_base + 1u);
    if (parent == root) { break; }
    root = parent;
  }
  set_candidate_word(candidate, write_base, root);
  set_candidate_word(candidate, write_base + 1u, distance);
}

@compute @workgroup_size(256)
fn root_chain_aggregate(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let chain_index = linear_invocation_index(invocation);
  if (chain_index >= arena[32u]) {
    return;
  }
  let candidate = scan_scratch[dispatch_params.input_offset + chain_index];
  let final_bank = (dispatch_params.round + 1u) & 1u;
  let final_base = 3u + final_bank * 3u;
  let root = candidate_word(candidate, final_base);
  let distance = candidate_word(candidate, final_base + 1u);
  max_candidate_word(root, 5u, distance + 1u);
  max_candidate_word(
    root,
    8u,
    candidate_word(candidate, FINAL_SUMMARY + 1u),
  );
}

@compute @workgroup_size(1)
fn contract_root() {
  if (arena[0u] != 0u) {
    return;
  }
  var summary: RegionSummary;
  loop {
    summary = summarize_region(0u, FINAL_SUMMARY);
    if (arena[30u] == 0xffffffffu ||
      (summary.accepted != 0u && next_syntax(summary.end, arena[1u]) == arena[1u])) { break; }
    // A chain skips the diagnostic sites of its later members. On a
    // failed root, visit each member once to report the farthest one.
    arena[30u] = 0xffffffffu;
  }
  let base = FINAL_SUMMARY;
  set_candidate_word(0u, base, summary.accepted);
  set_candidate_word(0u, base + 1u, summary.end);
  set_candidate_word(0u, base + 2u, summary.events);
  set_candidate_word(0u, base + 3u, summary.diagnostic_position);
  set_candidate_word(0u, base + 4u, summary.diagnostic_context);
}

@compute @workgroup_size(1)
fn validate_root() {
  write_dispatch(33u, (arena[20u] + 1023u) / 1024u);
  if (arena[0u] != 0u) {
    return;
  }
  let base = FINAL_SUMMARY;
  let accepted = candidate_word(0u, base) != 0u;
  let end = candidate_word(0u, base + 1u);
  if (accepted && next_syntax(end, arena[1u]) == arena[1u]) {
    let history = atomicLoad(&candidates[5u]);
    let available = arena[17u] - arena[14u];
    if (history > available) {
      fail(${STATUS_HISTORY_CAPACITY}u, 0u, arena[23u], history / 4u, history / 4u, available / 4u);
      return;
    }
    set_candidate_word(0u, 2u, 1u);
    set_candidate_word(0u, 3u, 0xfffffffeu);
    set_candidate_word(0u, 9u, 0u);
    arena[38u] = 0u;
    arena[39u] = 0u;
    return;
  }
  var start = 0u;
  var finish = 0u;
  var rejected = candidate_word(0u, base + 3u);
  // The CPU oracle reports the first unused token of an accepted root prefix,
  // while retaining the deepest failed child's diagnostic context.
  if (accepted) {
    rejected = end;
  }
  if (rejected < arena[1u]) {
    start = token_word(rejected, 1u);
    finish = token_word(rejected, 2u);
  }
  fail(
    ${STATUS_SYNTAX}u,
    start,
    finish,
    scan_scratch[rejected],
    candidate_word(0u, base + 4u) >> 16u,
    candidate_word(0u, base + 4u) & 0xffffu,
  );
}

@compute @workgroup_size(256)
fn select_root_chain(@builtin(global_invocation_id) invocation: vec3<u32>) {
  if (arena[0u] != 0u) {
    return;
  }
  let chain_index = linear_invocation_index(invocation);
  if (chain_index >= arena[32u]) {
    return;
  }
  let candidate = scan_scratch[dispatch_params.input_offset + chain_index];
  let loop_island = plan[14u] - 1u;
  let final_bank = (dispatch_params.round + 1u) & 1u;
  let final_base = 3u + final_bank * 3u;
  let root = candidate_word(candidate, final_base);
  let distance = candidate_word(candidate, final_base + 1u);
  if (arena[30u] != 0xffffffffu && root == arena[30u]) {
    let start = candidate_word(candidate, 1u);
    set_candidate_word(candidate, 2u, arena[21u]);
    set_candidate_word(candidate, FINAL_SUMMARY, arena[21u]);
    set_candidate_word(candidate, 9u, 0u);
    arena[arena[18u] + start] = arena[31u] + distance;
    arena[arena[19u] + start] = candidate;
    arena[arena[25u] + start] = dense_transition_word(
      plan[15u],
      plan[11u] + loop_island,
      8u,
    );
  }
}

fn mark_region_children(candidate: u32, round: u32) {
  let budget = arena[21u] - round - 1u;
  let island = candidate_word(candidate, 0u);
  var cursor = candidate_word(candidate, 1u);
  let limit = candidate_word(candidate, 15u);
  var state = island_word(island, 1u);
  let terminal_symbols = plan[11u];
  // A sibling may be selecting its own children in the same dispatch.
  // Stop at our accepted end, keeping the caller limit for comparisons.
  let end = candidate_word(candidate, FINAL_SUMMARY + 1u);
  loop {
    cursor = next_syntax(cursor, end);
    if (cursor >= end) {
      return;
    }
    let token_terminal = terminal(cursor);
    let valid_terminal = token_terminal >= 0i &&
      u32(token_terminal) < terminal_symbols;
    let child = match_child(
      candidate, state, cursor, u32(token_terminal), limit, FINAL_SUMMARY, budget, SELECT_CHILDREN,
    );
    if (child.ambiguous) { return; }
    if (child.end > 0u) {
      set_candidate_word(child.candidate, FINAL_SUMMARY, budget);
      set_candidate_word(child.candidate, FINAL_SUMMARY + 1u, child.end);
      set_candidate_word(child.candidate, FINAL_SUMMARY + 2u, child.events);
      set_candidate_word(child.candidate, 2u, budget);
      if (SCOPED) {
        set_candidate_word(child.candidate, 9u, candidate);
        set_candidate_word(child.candidate, 15u, min(limit, candidate_word(child.candidate, 15u)));
      }
      if (budget > 1u) { signal_next_round(round); }
      cursor = child.end;
      state = transition_word(child.transition, 1u);
      continue;
    }
    if (
      valid_terminal &&
      dense_transition_word(state, u32(token_terminal), 9u) == 1u
    ) {
      state = dense_transition_word(state, u32(token_terminal), 7u);
      cursor += 1u;
      continue;
    }
    return;
  }
}

@compute @workgroup_size(256)
fn reachability(@builtin(global_invocation_id) invocation: vec3<u32>) {
  if (arena[0u] != 0u) {
    return;
  }
  let round = dispatch_params.round;
  if (round > 0u && arena[38u + (round & 1u)] < round) {
    return;
  }
  let candidate = linear_invocation_index(invocation);
  if (
    candidate != 0u && candidate < arena[20u] &&
    candidate_word(candidate, 2u) == arena[21u] - round
  ) {
    mark_region_children(candidate, round);
    set_candidate_word(candidate, 2u, 1u);
  }
}

fn candidate_span_start(candidate: u32) -> u32 {
  let start = candidate_word(candidate, 1u);
  if (start < arena[1u]) {
    return token_word(start, 1u);
  }
  return 0u;
}

fn candidate_span_end(candidate: u32) -> u32 {
  var cursor = candidate_word(candidate, FINAL_SUMMARY + 1u);
  while (cursor > 0u) {
    cursor -= 1u;
    if (terminal(cursor) >= 0i) {
      return token_word(cursor, 2u);
    }
  }
  return candidate_span_start(candidate);
}

fn allocation_size(candidate: u32, mode: u32) -> u32 {
  if (candidate_word(candidate, 2u) != 1u) { return 0u; }
  if (mode == 0u) { return 1u; }
  return candidate_word(candidate, FINAL_SUMMARY + 2u);
}

@compute @workgroup_size(256)
fn scan_level(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) workgroup: vec3<u32>,
) {
  let group = linear_workgroup_index(workgroup);
  let first = group * 1024u;
  let mode = dispatch_params.mode;
  if (lane == 0u) {
    var count = dispatch_params.count;
    if (arena[0u] != 0u) {
      count = 0u;
    } else if (mode == 0u || mode == 1u) {
      count = min(count, arena[20u]);
    } else if (mode == 5u) {
      count = min(count, arena[1u]);
    } else if (mode == 6u) {
      count = min(count, (arena[20u] + 1023u) / 1024u);
    }
    // Higher levels consume padding block sums. Extra grid lanes own no block.
    if (first >= count && first < dispatch_params.count) {
      scan_scratch[dispatch_params.block_sums_offset + group] = 0u;
    }
    group_value = count;
  }
  let count = workgroupUniformLoad(&group_value);
  if (first >= count) {
    return;
  }
  let base = first + lane * 4u;
  var v0 = 0u;
  var v1 = 0u;
  var v2 = 0u;
  var v3 = 0u;
  if (base < count) {
    if (mode <= 1u) {
      v0 = allocation_size(base, mode);
      if (base + 1u < count) { v1 = allocation_size(base + 1u, mode); }
      if (base + 2u < count) { v2 = allocation_size(base + 2u, mode); }
      if (base + 3u < count) { v3 = allocation_size(base + 3u, mode); }
    } else if (mode == 2u || mode == 6u) {
      let in_off = dispatch_params.input_offset;
      v0 = scan_scratch[in_off + base];
      if (base + 1u < count) { v1 = scan_scratch[in_off + base + 1u]; }
      if (base + 2u < count) { v2 = scan_scratch[in_off + base + 2u]; }
      if (base + 3u < count) { v3 = scan_scratch[in_off + base + 3u]; }
    } else if (mode == 3u) {
      let tok_count = arena[1u];
      let open_off = arena[18u];
      let close_off = arena[19u];
      let lim = min(count, tok_count);
      if (base < lim) {
        if (arena[open_off + base] != 0xffffffffu) { v0 = 1u; }
        else if (arena[close_off + base] == 1u) { v0 = 0xffffffffu; }
      }
      if (base + 1u < lim) {
        if (arena[open_off + base + 1u] != 0xffffffffu) { v1 = 1u; }
        else if (arena[close_off + base + 1u] == 1u) { v1 = 0xffffffffu; }
      }
      if (base + 2u < lim) {
        if (arena[open_off + base + 2u] != 0xffffffffu) { v2 = 1u; }
        else if (arena[close_off + base + 2u] == 1u) { v2 = 0xffffffffu; }
      }
      if (base + 3u < lim) {
        if (arena[open_off + base + 3u] != 0xffffffffu) { v3 = 1u; }
        else if (arena[close_off + base + 3u] == 1u) { v3 = 0xffffffffu; }
      }
    } else if (mode == 4u) {
      let lim = min(count, arena[1u]);
      if (base < lim && terminal(base) >= 0i) { v0 = 1u; }
      if (base + 1u < lim && terminal(base + 1u) >= 0i) { v1 = 1u; }
      if (base + 2u < lim && terminal(base + 2u) >= 0i) { v2 = 1u; }
      if (base + 3u < lim && terminal(base + 3u) >= 0i) { v3 = 1u; }
    } else if (mode == 5u) {
      v0 = locator_count(base);
      if (base + 1u < count) { v1 = locator_count(base + 1u); }
      if (base + 2u < count) { v2 = locator_count(base + 2u); }
      if (base + 3u < count) { v3 = locator_count(base + 3u); }
    }
  }
  let s1 = v0;
  let s2 = s1 + v1;
  let s3 = s2 + v2;
  scan_values[lane] = s3 + v3;
  workgroupBarrier();

  var stride = 1u;
  loop {
    let position = (lane + 1u) * stride * 2u - 1u;
    if (position < 256u) {
      scan_values[position] += scan_values[position - stride];
    }
    workgroupBarrier();
    if (stride == 128u) {
      break;
    }
    stride *= 2u;
  }
  if (lane == 255u) {
    scan_scratch[
      dispatch_params.block_sums_offset + group
    ] = scan_values[255u];
    scan_values[255u] = 0u;
  }
  workgroupBarrier();

  stride = 128u;
  loop {
    let position = (lane + 1u) * stride * 2u - 1u;
    if (position < 256u) {
      let left = scan_values[position - stride];
      scan_values[position - stride] = scan_values[position];
      scan_values[position] += left;
    }
    workgroupBarrier();
    if (stride == 1u) {
      break;
    }
    stride /= 2u;
  }
  let lane_base = scan_values[lane];
  let out = dispatch_params.output_offset + base;
  if (base < count) { scan_scratch[out] = lane_base; }
  if (base + 1u < count) { scan_scratch[out + 1u] = lane_base + s1; }
  if (base + 2u < count) { scan_scratch[out + 2u] = lane_base + s2; }
  if (base + 3u < count) { scan_scratch[out + 3u] = lane_base + s3; }
}

@compute @workgroup_size(256)
fn add_scan_offsets(@builtin(global_invocation_id) invocation: vec3<u32>) {
  if (arena[0u] != 0u) {
    return;
  }
  let inv = linear_invocation_index(invocation);
  let base = inv * 4u;
  let mode = dispatch_params.mode;
  var count = dispatch_params.count;
  if (mode == 0u || mode == 1u) {
    count = min(count, arena[20u]);
  } else if (mode == 5u) {
    count = min(count, arena[1u]);
  } else if (mode == 6u) {
    count = min(count, (arena[20u] + 1023u) / 1024u);
  }
  if (base >= count) {
    return;
  }
  let block = inv >> 8u;
  if (block == 0u) {
    return;
  }
  let add = scan_scratch[dispatch_params.parent_offset + block];
  let out = dispatch_params.output_offset + base;
  scan_scratch[out] += add;
  if (base + 1u < count) { scan_scratch[out + 1u] += add; }
  if (base + 2u < count) { scan_scratch[out + 2u] += add; }
  if (base + 3u < count) { scan_scratch[out + 3u] += add; }
}

@compute @workgroup_size(256)
fn finalize_offsets(@builtin(global_invocation_id) invocation: vec3<u32>) {
  if (arena[0u] != 0u) {
    return;
  }
  let candidate = linear_invocation_index(invocation);
  let total = scan_scratch[dispatch_params.block_sums_offset];
  if (candidate == 0u) {
    var capacity = arena[11u];
    var code = ${STATUS_NODE_CAPACITY}u;
    if (dispatch_params.mode == 1u) {
      capacity = arena[12u];
      code = ${STATUS_EDGE_CAPACITY}u;
    }
    if (total > capacity) {
      fail(
        code,
        candidate_span_start(0u),
        candidate_span_end(0u),
        total,
        total,
        capacity,
      );
    }
    if (dispatch_params.mode == 0u) {
      arena[2u] = total;
    } else {
      arena[3u] = total;
    }
  }
  if (candidate < arena[20u] && candidate_word(candidate, 2u) == 1u) {
    var offset = scan_scratch[dispatch_params.output_offset + candidate];
    // Nested wrappers can start at the same token. Emit parents first even
    // when metadata lists their children first. Remaining depth orders them.
    if (plan[1u] != 0u && candidate != 0u) {
      let start = candidate_word(candidate, 1u);
      let first = arena[arena[26u] + start * arena[22u]];
      let end = first + plan[plan[16u] + u32(terminal(start))];
      offset = scan_scratch[dispatch_params.output_offset + first];
      let budget = candidate_word(candidate, FINAL_SUMMARY);
      for (var id = first; id < end; id += 1u) {
        if (candidate_word(id, FINAL_SUMMARY) > budget) {
          offset += allocation_size(id, dispatch_params.mode);
        }
      }
    }
    set_candidate_word(candidate, 3u + dispatch_params.mode, offset);
  }
}

fn emit_region(candidate: u32) {
  let node = candidate_word(candidate, 3u);
  let island = candidate_word(candidate, 0u);
  let event_count = candidate_word(candidate, FINAL_SUMMARY + 2u);
  let edge_offset = candidate_word(candidate, 4u);
  let node_base = arena[14u] + node * NODE_WORDS;
  arena[node_base] = island_word(island, 0u);
  arena[node_base + 1u] = 0u;
  arena[node_base + 2u] = candidate_span_start(candidate);
  arena[node_base + 3u] = candidate_span_end(candidate);
  arena[node_base + 4u] = edge_offset;
  arena[node_base + 5u] = event_count;
  arena[node_base + 6u] = 0xffffffffu;
  arena[node_base + 7u] = 0xffffffffu;
  if (candidate == 0u) {
    return;
  }

  var cursor = candidate_word(candidate, 1u);
  let limit = candidate_word(candidate, 15u);
  var state = island_word(island, 1u);
  let budget = candidate_word(candidate, FINAL_SUMMARY) - 1u;
  let edges_arena_offset = arena[16u];
  var ordinal = 0u;
  loop {
    if (ordinal >= event_count) {
      return;
    }
    cursor = next_syntax(cursor, limit);
    let token_terminal = terminal(cursor);
    let child = match_child(
      candidate, state, cursor, u32(token_terminal), limit, FINAL_SUMMARY, budget, EMIT,
    );
    let edge_base = edges_arena_offset + (edge_offset + ordinal) * EDGE_WORDS;
    if (child.end > 0u) {
      arena[edge_base] = transition_word(child.transition, 2u);
      arena[edge_base + 1u] = ordinal;
      arena[edge_base + 2u] = 1u;
      arena[edge_base + 3u] = candidate_word(child.candidate, 3u);
      cursor = child.end;
      state = transition_word(child.transition, 1u);
    } else {
      let term_u = u32(token_terminal);
      arena[edge_base] = dense_transition_word(
        state,
        term_u,
        8u,
      );
      arena[edge_base + 1u] = ordinal;
      arena[edge_base + 2u] = 0u;
      arena[edge_base + 3u] = cursor;
      state = dense_transition_word(state, term_u, 7u);
      cursor += 1u;
    }
    ordinal += 1u;
  }
}

@compute @workgroup_size(256)
fn emit_root_events(@builtin(global_invocation_id) invocation: vec3<u32>) {
  if (arena[0u] != 0u) {
    return;
  }
  let token_index = linear_invocation_index(invocation);
  if (token_index >= arena[1u]) {
    return;
  }
  let ordinal = arena[arena[18u] + token_index];
  if (ordinal == 0xffffffffu) {
    return;
  }
  let event_target = arena[arena[19u] + token_index];
  let edge_offset = candidate_word(0u, 4u);
  let edge_base = arena[16u] + (edge_offset + ordinal) * EDGE_WORDS;
  arena[edge_base + 1u] = ordinal;
  if ((event_target & 0x80000000u) == 0u) {
    arena[edge_base] = arena[arena[25u] + token_index];
    arena[edge_base + 2u] = 1u;
    arena[edge_base + 3u] = candidate_word(event_target, 3u);
    return;
  }
  let state = event_target & 0x7fffffffu;
  let token_terminal = u32(terminal(token_index));
  arena[edge_base] = dense_transition_word(state, token_terminal, 8u);
  arena[edge_base + 2u] = 0u;
  arena[edge_base + 3u] = token_index;
}

@compute @workgroup_size(256)
fn emit(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let candidate = linear_invocation_index(invocation);
  if (
    arena[0u] != 0u ||
    candidate >= arena[20u] ||
    candidate_word(candidate, 2u) != 1u ||
    is_parallel_long_candidate(candidate)
  ) {
    return;
  }
  emit_region(candidate);
}

@compute @workgroup_size(LONG_LANES)
fn emit_long_regions(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) workgroup: vec3<u32>,
  @builtin(num_workgroups) grid: vec3<u32>,
) {
  parallel_regions(linear_workgroup_index(workgroup), grid.x * grid.y, lane, true);
}

fn emit_long_region(candidate: u32, lane: u32) {
  let island = candidate_word(candidate, 0u);
  let state_count = island_word(island, 7u);
  let state_offset = island_word(island, 5u);
  let start = candidate_word(candidate, 1u);
  let limit = candidate_word(candidate, FINAL_SUMMARY + 1u);
  let region_length = limit - start;
  let chunk_size = (region_length + LONG_LANES - 1u) / LONG_LANES;
  let chunk_start = min(limit, start + lane * chunk_size);
  let chunk_end = min(limit, chunk_start + chunk_size);

  for (var local_state = 0u; local_state < state_count; local_state += 1u) {
    let result = chunk_transition(state_offset, local_state, chunk_start, chunk_end);
    let index = lane * ${MAX_PARALLEL_CHUNK_STATES}u + local_state;
    long_targets[index] = result.x;
  }
  long_entries[lane] = 0xffffffffu;
  workgroupBarrier();

  if (lane == 0u) {
    var state = island_word(island, 1u);
    var chunk = 0u;
    loop {
      if (chunk >= LONG_LANES || start + chunk * chunk_size >= limit) {
        break;
      }
      let state_local = state - state_offset;
      long_entries[chunk] = state_local;
      let index = chunk * ${MAX_PARALLEL_CHUNK_STATES}u + state_local;
      let outcome = long_targets[index];
      if ((outcome & CHUNK_STOP) != 0u) {
        break;
      }
      state = state_offset + (outcome & 7u);
      chunk += 1u;
    }

    let node = candidate_word(candidate, 3u);
    let event_count = candidate_word(candidate, FINAL_SUMMARY + 2u);
    let edge_offset = candidate_word(candidate, 4u);
    let node_base = arena[14u] + node * NODE_WORDS;
    arena[node_base] = island_word(island, 0u);
    arena[node_base + 1u] = 0u;
    arena[node_base + 2u] = candidate_span_start(candidate);
    arena[node_base + 3u] = candidate_span_end(candidate);
    arena[node_base + 4u] = edge_offset;
    arena[node_base + 5u] = event_count;
    arena[node_base + 6u] = 0xffffffffu;
    arena[node_base + 7u] = 0xffffffffu;
  }
  workgroupBarrier();

  let entry_state = long_entries[lane];
  if (entry_state == 0xffffffffu || chunk_start >= chunk_end) {
    return;
  }
  let edge_offset = candidate_word(candidate, 4u);
  let start_ordinal = arena[arena[28u] + start];
  var state = state_offset + entry_state;
  var cursor = chunk_start;
  loop {
    cursor = next_syntax(cursor, chunk_end);
    if (cursor >= chunk_end) {
      return;
    }
    let token_terminal = terminal(cursor);
    if (
      token_terminal < 0i ||
      u32(token_terminal) >= plan[11u] ||
      dense_transition_word(state, u32(token_terminal), 9u) != 1u
    ) {
      return;
    }
    let ordinal = arena[arena[28u] + cursor] - start_ordinal;
    let edge_base = arena[16u] + (edge_offset + ordinal) * EDGE_WORDS;
    arena[edge_base] = dense_transition_word(
      state,
      u32(token_terminal),
      8u,
    );
    arena[edge_base + 1u] = ordinal;
    arena[edge_base + 2u] = 0u;
    arena[edge_base + 3u] = cursor;
    state = dense_transition_word(state, u32(token_terminal), 7u);
    cursor += 1u;
  }
}

`;
}
