import type { GpuFrontendPlan } from "../../compiler/gpu_frontend.ts";
import type { CompactFrontendProgram } from "./frontend.ts";
import { GpuFrontendCapacityError } from "./frontend_capacity.ts";
import {
  GPU_FRONTEND_CANDIDATE_WORDS as CANDIDATE_WORDS,
  GPU_FRONTEND_DIAGNOSTIC_DELIMITER as STATUS_DELIMITER,
  GPU_FRONTEND_DIAGNOSTIC_EDGE_CAPACITY as STATUS_EDGE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_LEXICAL as STATUS_LEXICAL,
  GPU_FRONTEND_DIAGNOSTIC_NODE_CAPACITY as STATUS_NODE_CAPACITY,
  GPU_FRONTEND_DIAGNOSTIC_SYNTAX as STATUS_SYNTAX,
  GPU_FRONTEND_DIAGNOSTIC_TOKEN_CAPACITY as STATUS_TOKEN_CAPACITY,
  GPU_FRONTEND_EDGE_WORDS as EDGE_WORDS,
  GPU_FRONTEND_HEADER_WORDS as HEADER_WORDS,
  GPU_FRONTEND_NODE_WORDS as NODE_WORDS,
  GPU_FRONTEND_STATUS_SUCCESS as STATUS_SUCCESS,
  GPU_FRONTEND_TOKEN_WORDS as TOKEN_WORDS,
} from "./frontend_contract.ts";
import { GPU_LEX_STAGE_LABELS, type WebGpuLexer } from "./lexer.ts";

// This must match the compiler eligibility bound and the shader's 16 KiB
// workgroup-storage budget.
const MAX_PARALLEL_CHUNK_STATES = 7;
const MAX_CONTRACTION_ROUNDS = 33;
const DISPATCH_PARAM_BYTES = 256;
const MAX_EXECUTION_DISPATCHES = 256;
const PIPELINE_ENTRY_POINTS = [
  "classify",
  "structure_tree_leaves",
  "structure_tree_level",
  "match_delimiters",
  "validate_delimiters",
  "structure",
  "regions",
  "contract_regions",
  "contract_long_regions",
  "root_chain_init",
  "root_chain_start",
  "root_chain_link",
  "root_chain_finalize",
  "root_chain_jump",
  "root_chain_aggregate",
  "contract_root",
  "validate_root",
  "select_root_chain",
  "reachability",
  "scan_level",
  "add_scan_offsets",
  "finalize_offsets",
  "emit_root_events",
  "emit",
  "emit_long_regions",
] as const;
const INDIRECT_CANDIDATE_DOMAIN_OFFSET = 0;
const INDIRECT_CANDIDATE_WORKGROUP_OFFSET = 3 * Uint32Array.BYTES_PER_ELEMENT;
const INDIRECT_ROOT_CHAIN_OFFSET = 6 * Uint32Array.BYTES_PER_ELEMENT;
const INDIRECT_ALLOCATION_SCAN_OFFSET = 9 * Uint32Array.BYTES_PER_ELEMENT;
const INDIRECT_BUFFER_WORDS = 12;
const SCAN_BLOCK_SIZE = 1024;
const ERROR_SENTINEL = new Uint32Array([0xffffffff]);

export interface GpuIslandExecution {
  readonly status: number;
  readonly program: CompactFrontendProgram | null;
  readonly diagnostic: {
    readonly start: number;
    readonly end: number;
    readonly subjectId: number;
    readonly parameter0: number;
    readonly parameter1: number;
  } | null;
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

interface ExecutionSlot {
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
  readonly entryPoint: typeof PIPELINE_ENTRY_POINTS[number];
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

function scanLayout(count: number): ScanLayout {
  const levels: ScanLevel[] = [];
  let words = count;
  const firstOutputOffset = 0;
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

function offsetScanLayout(scan: ScanLayout, offset: number): ScanLayout {
  return {
    levels: scan.levels.map((level) => {
      let inputOffset = level.inputOffset;
      if (inputOffset >= 0) {
        inputOffset += offset;
      }
      return {
        count: level.count,
        inputOffset,
        outputOffset: level.outputOffset + offset,
        blockSumsOffset: level.blockSumsOffset + offset,
      };
    }),
    firstOutputOffset: scan.firstOutputOffset + offset,
    totalOffset: scan.totalOffset + offset,
    words: scan.words + offset,
  };
}

function islandDispatchLabels(
  rounds: number,
  chainRounds: number,
  tokenWorkgroups: number,
  regionWorkgroups: number,
  candidateSlots: number,
  candidateWorkgroups: number,
  longRegionIslandCount: number,
  candidateScan: ScanLayout,
  allocationScan: ScanLayout,
  structural: StructuralLayout,
  matchesDelimiters: boolean,
  rootChain: boolean,
): readonly IslandDispatch[] {
  let classifyMode = 0;
  if (matchesDelimiters) {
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
  if (matchesDelimiters) {
    for (let level = 0; level < structural.scan.levels.length; level += 1) {
      const scanLevel = structural.scan.levels[level];
      let scanMode = 2;
      if (level === 0) {
        scanMode = 3;
      }
      dispatches.push({
        entryPoint: "scan_level",
        label: `structure_scan_${level}`,
        workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
        params: [
          0,
          scanLevel.count,
          scanLevel.inputOffset,
          scanLevel.outputOffset,
          scanLevel.blockSumsOffset,
          scanMode,
        ],
      });
    }
    for (
      let level = structural.scan.levels.length - 2;
      level >= 0;
      level -= 1
    ) {
      const scanLevel = structural.scan.levels[level];
      const parent = structural.scan.levels[level + 1];
      dispatches.push({
        entryPoint: "add_scan_offsets",
        label: `structure_add_${level}`,
        workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
        params: [
          0,
          scanLevel.count,
          0,
          scanLevel.outputOffset,
          0,
          3,
          parent.outputOffset,
        ],
      });
    }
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
  for (let level = 0; level < structural.scan.levels.length; level += 1) {
    const scanLevel = structural.scan.levels[level];
    let scanMode = 2;
    if (level === 0) {
      scanMode = 4;
    }
    dispatches.push({
      entryPoint: "scan_level",
      label: `syntax_scan_${level}`,
      workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
      params: [
        0,
        scanLevel.count,
        scanLevel.inputOffset,
        scanLevel.outputOffset,
        scanLevel.blockSumsOffset,
        scanMode,
      ],
    });
  }
  for (
    let level = structural.scan.levels.length - 2;
    level >= 0;
    level -= 1
  ) {
    const scanLevel = structural.scan.levels[level];
    const parent = structural.scan.levels[level + 1];
    dispatches.push({
      entryPoint: "add_scan_offsets",
      label: `syntax_add_${level}`,
      workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
      params: [
        0,
        scanLevel.count,
        0,
        scanLevel.outputOffset,
        0,
        4,
        parent.outputOffset,
      ],
    });
  }
  for (let level = 0; level < candidateScan.levels.length; level += 1) {
    const scanLevel = candidateScan.levels[level];
    let scanMode = 2;
    if (level === 0) {
      scanMode = 5;
    }
    dispatches.push({
      entryPoint: "scan_level",
      label: `candidate_scan_${level}`,
      workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
      params: [
        0,
        scanLevel.count,
        scanLevel.inputOffset,
        scanLevel.outputOffset,
        scanLevel.blockSumsOffset,
        scanMode,
      ],
    });
  }
  for (
    let level = candidateScan.levels.length - 2;
    level >= 0;
    level -= 1
  ) {
    const scanLevel = candidateScan.levels[level];
    const parent = candidateScan.levels[level + 1];
    dispatches.push({
      entryPoint: "add_scan_offsets",
      label: `candidate_add_${level}`,
      workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
      params: [
        0,
        scanLevel.count,
        0,
        scanLevel.outputOffset,
        0,
        5,
        parent.outputOffset,
      ],
    });
  }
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
  if (longRegionIslandCount > 0) {
    dispatches.push({
      entryPoint: "contract_long_regions",
      label: "long_contraction",
      workgroups: candidateWorkgroups,
      params: [0],
      indirectOffset: INDIRECT_CANDIDATE_WORKGROUP_OFFSET,
    });
  }
  for (let round = 0; round < rounds; round += 1) {
    dispatches.push({
      entryPoint: "contract_regions",
      label: `contraction_${round}`,
      workgroups: candidateWorkgroups,
      params: [round],
      indirectOffset: INDIRECT_CANDIDATE_DOMAIN_OFFSET,
    });
  }
  if (rootChain) {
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
  if (rootChain) {
    dispatches.push({
      entryPoint: "select_root_chain",
      label: "select_root_chain",
      workgroups: tokenWorkgroups,
      params: [chainRounds - 1, 0, structural.words],
      indirectOffset: INDIRECT_ROOT_CHAIN_OFFSET,
    });
  }
  for (let round = 0; round < rounds; round += 1) {
    dispatches.push({
      entryPoint: "reachability",
      label: `reachability_${round}`,
      workgroups: candidateWorkgroups,
      params: [round],
      indirectOffset: INDIRECT_CANDIDATE_DOMAIN_OFFSET,
    });
  }
  for (const mode of [0, 1]) {
    let subject = "nodes";
    if (mode === 1) {
      subject = "edges";
    }
    for (let level = 0; level < allocationScan.levels.length; level += 1) {
      const scanLevel = allocationScan.levels[level];
      let scanMode = 2;
      let indirectOffset: number | undefined;
      if (level === 0) {
        scanMode = mode;
        indirectOffset = INDIRECT_ALLOCATION_SCAN_OFFSET;
      } else if (level === 1) {
        scanMode = 6;
      }
      dispatches.push({
        entryPoint: "scan_level",
        label: `allocation_${subject}_scan_${level}`,
        workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
        params: [
          0,
          scanLevel.count,
          scanLevel.inputOffset,
          scanLevel.outputOffset,
          scanLevel.blockSumsOffset,
          scanMode,
        ],
        indirectOffset,
      });
    }
    for (
      let level = allocationScan.levels.length - 2;
      level >= 0;
      level -= 1
    ) {
      const scanLevel = allocationScan.levels[level];
      const parent = allocationScan.levels[level + 1];
      let addMode = 2;
      let indirectOffset: number | undefined;
      if (level === 0) {
        addMode = mode;
        indirectOffset = INDIRECT_ALLOCATION_SCAN_OFFSET;
      } else if (level === 1) {
        addMode = 6;
      }
      dispatches.push({
        entryPoint: "add_scan_offsets",
        label: `allocation_${subject}_add_${level}`,
        workgroups: Math.max(1, Math.ceil(scanLevel.count / SCAN_BLOCK_SIZE)),
        params: [
          0,
          scanLevel.count,
          0,
          scanLevel.outputOffset,
          0,
          addMode,
          parent.outputOffset,
        ],
        indirectOffset,
      });
    }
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
  if (longRegionIslandCount > 0) {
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

export class GpuIslandExecutor {
  readonly device: GPUDevice;
  readonly plan: GpuFrontendPlan;
  readonly #pipelines: ReadonlyMap<string, GPUComputePipeline>;
  readonly #bindGroupLayout: GPUBindGroupLayout;
  readonly #planBuffer: GPUBuffer;
  readonly #matchesDelimiters: boolean;
  readonly #slots = new Map<WebGpuLexer, ExecutionSlot>();

  private constructor(
    device: GPUDevice,
    plan: GpuFrontendPlan,
    pipelines: ReadonlyMap<string, GPUComputePipeline>,
    bindGroupLayout: GPUBindGroupLayout,
    planBuffer: GPUBuffer,
  ) {
    this.device = device;
    this.plan = plan;
    this.#pipelines = pipelines;
    this.#bindGroupLayout = bindGroupLayout;
    this.#planBuffer = planBuffer;
    this.#matchesDelimiters = plan.boundaries.some((boundary) =>
      boundary.kind === "paired" || boundary.kind === "separated"
    );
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
    const module = device.createShaderModule({
      code: buildIslandExecutorWgsl(plan.execution.bounds.candidatesPerToken),
    });
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" },
        },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" },
        },
        {
          binding: 7,
          visibility: GPUShaderStage.COMPUTE,
          buffer: {
            type: "uniform",
            hasDynamicOffset: true,
            minBindingSize: 32,
          },
        },
        {
          binding: 8,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" },
        },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [bindGroupLayout],
    });
    const pipelines = new Map<string, GPUComputePipeline>();
    for (const entryPoint of PIPELINE_ENTRY_POINTS) {
      pipelines.set(
        entryPoint,
        await device.createComputePipelineAsync({
          layout: pipelineLayout,
          compute: { module, entryPoint },
        }),
      );
    }
    const packedPlan = packPlan(plan);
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
      bindGroupLayout,
      planBuffer,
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
    const execution = await this.#execute(
      lexer,
      sourceUnits,
      maximumTokens,
      maximumNodes,
      maximumEdges,
      "host",
      timingMode,
    );
    if ("buffer" in execution) {
      throw new Error(
        "GPU frontend host execution returned a resident buffer.",
      );
    }
    return execution;
  }

  async executeResident(
    lexer: WebGpuLexer,
    sourceUnits: Uint16Array,
    maximumTokens: number | undefined,
    maximumNodes: number | undefined,
    maximumEdges: number | undefined,
  ): Promise<GpuResidentIslandExecution> {
    const execution = await this.#execute(
      lexer,
      sourceUnits,
      maximumTokens,
      maximumNodes,
      maximumEdges,
      "device",
      "omit",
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
    const layout = executionLayout(
      tokenCapacity,
      this.plan,
      maximumNodes,
      maximumEdges,
    );
    const candidateMultiplicity = this.plan.execution.bounds.candidatesPerToken;
    const candidateSlots = tokenCapacity * candidateMultiplicity;
    const candidateCount = 1 + candidateSlots;
    const contractionRounds = this.plan.statistics.contractionRounds;
    if (
      contractionRounds < 1 ||
      contractionRounds > MAX_CONTRACTION_ROUNDS
    ) {
      throw new Error(
        `GPU frontend contraction round bound ${contractionRounds} is outside [1, ${MAX_CONTRACTION_ROUNDS}].`,
      );
    }
    const tokenWorkgroups = Math.max(
      1,
      Math.ceil(tokenCapacity / 256),
    );
    const chainRounds = Math.max(
      1,
      Math.ceil(Math.log2(Math.max(2, tokenCapacity)) / 4),
    );
    const structural = structuralLayout(tokenCapacity, this.#matchesDelimiters);
    const candidateScan = offsetScanLayout(
      scanLayout(Math.max(1, tokenCapacity)),
      structural.words,
    );
    const allocationScan = scanLayout(candidateCount);
    const candidateWorkgroups = Math.max(1, Math.ceil(candidateCount / 256));
    const dispatches = islandDispatchLabels(
      contractionRounds,
      chainRounds,
      tokenWorkgroups,
      Math.max(1, Math.ceil(Math.max(1, candidateSlots) / 256)),
      Math.max(1, candidateSlots),
      candidateWorkgroups,
      this.plan.execution.longRegions.length,
      candidateScan,
      allocationScan,
      structural,
      this.#matchesDelimiters,
      this.plan.execution.rootLoop !== null,
    );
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
    const scratchWords = Math.max(
      candidateScan.words,
      allocationScan.words,
      structural.words + tokenCapacity,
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

    let slot = this.#slots.get(lexer);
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
      header[22] = candidateMultiplicity;
      header[23] = sourceUnits.length;
      header[24] = candidateSplit;
      header[25] = layout.rootFieldOffset;
      header[26] = layout.candidateLookupOffset;
      header[27] = candidateSlots;
      header[28] = layout.syntaxPrefixOffset;
      this.device.queue.writeBuffer(arenaBuffer, 0, header);
      this.device.queue.writeBuffer(candidateBuffer, 0, ERROR_SENTINEL);
      const dispatchParams = slot.dispatchParamsScratch;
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
          const workgroupsX = Math.min(dispatch.workgroups, 65_535);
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
          tokenOffsetWords: HEADER_WORDS,
          nodeOffsetWords: HEADER_WORDS +
            layout.tokenCapacity * TOKEN_WORDS,
          edgeOffsetWords: HEADER_WORDS +
            layout.tokenCapacity * TOKEN_WORDS +
            layout.nodeCapacity * NODE_WORDS,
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
      if (slot.arena !== null) {
        slot.arena.buffer.destroy();
      }
      if (slot.candidates !== null) {
        slot.candidates.buffer.destroy();
      }
      if (slot.scratch !== null) {
        slot.scratch.buffer.destroy();
      }
      if (slot.candidateTail !== null) {
        slot.candidateTail.buffer.destroy();
      }
      if (slot.staging !== null) {
        slot.staging.buffer.destroy();
      }
      if (slot.params !== null) {
        slot.params.buffer.destroy();
      }
      if (slot.indirect !== null) {
        slot.indirect.buffer.destroy();
      }
      if (slot.queryResolve !== null) {
        slot.queryResolve.destroy();
      }
      if (slot.querySet !== null) {
        slot.querySet.destroy();
      }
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
  plan: GpuFrontendPlan,
  maximumNodes: number | undefined,
  maximumEdges: number | undefined,
): ExecutionLayout {
  let nodeCapacity = tokenCapacity * plan.capacity.nodesPerToken;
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
  const delimiterOffset = edgeOffset + edgeCapacity * EDGE_WORDS;
  const delimiterTerminalStackOffset = delimiterOffset + tokenCapacity;
  const delimiterIndexStackOffset = delimiterTerminalStackOffset +
    tokenCapacity;
  const rootFieldOffset = delimiterIndexStackOffset + tokenCapacity;
  const candidateLookupOffset = rootFieldOffset + tokenCapacity;
  const candidateMultiplicity = plan.execution.bounds.candidatesPerToken;
  const candidateSlots = tokenCapacity * candidateMultiplicity;
  const syntaxPrefixOffset = candidateLookupOffset + candidateSlots;
  const arenaWords = syntaxPrefixOffset + tokenCapacity;
  const stagingWords = delimiterOffset;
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

function packPlan(plan: GpuFrontendPlan): Uint32Array {
  const headerWords = 20;
  const islandWords = 8;
  const stateWords = 3;
  // Only island transitions are read from the per-state list; terminal
  // transitions always use the dense transition table.
  const transitionWords = 3;
  let islandOnlyTransitionCount = 0;
  for (const island of plan.islands) {
    for (const state of island.states) {
      for (const transition of state.transitions) {
        if (transition.inputKind === "island") {
          islandOnlyTransitionCount += 1;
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
  const locatorWords = terminalSymbols *
    plan.execution.bounds.candidatesPerToken;
  const locatorCountOffset = locatorOffset + locatorWords;
  const delimiterExpectedCloseOffset = locatorCountOffset + terminalSymbols;
  const delimiterIsCloseOffset = delimiterExpectedCloseOffset + terminalSymbols;
  const words = new Uint32Array(
    delimiterIsCloseOffset + terminalSymbols,
  );
  words[0] = plan.terminalClassification.length;
  words[1] = plan.islands.length;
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
  words[13] = plan.execution.bounds.candidatesPerToken;
  if (plan.execution.rootLoop !== null) {
    let rootStateOffset = 0;
    for (let island = 0; island < plan.rootIsland; island += 1) {
      rootStateOffset += plan.islands[island].states.length;
    }
    words[14] = plan.execution.rootLoop.island + 1;
    words[15] = rootStateOffset + plan.execution.rootLoop.state;
  } else {
    words[14] = 0;
    words[15] = 0xffffffff;
  }
  words[16] = locatorCountOffset;
  words[17] = delimiterExpectedCloseOffset;
  words[18] = delimiterIsCloseOffset;
  words[19] = plan.execution.longRegions.length;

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
  for (const longRegion of plan.execution.longRegions) {
    longRegionStateCounts[longRegion.island] = longRegion.stateCount;
  }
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
    words[islandBase + 6] = island.states.length;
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
  const locatorCounts = new Uint32Array(terminalSymbols);
  // Pack non-root locators (island > 0) before the root locator (island == 0)
  // so every active locator at slot index s maps directly to base + 1 + s.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const locator of plan.execution.locators) {
      if (pass === 0 && locator.island === 0) {
        continue;
      }
      if (pass === 1 && locator.island !== 0) {
        continue;
      }
      for (const terminal of locator.startTerminals) {
        const slot = locatorCounts[terminal];
        if (slot >= plan.execution.bounds.candidatesPerToken) {
          throw new Error(
            `GPU frontend terminal ${terminal} exceeds compiler-proven candidate multiplicity ${plan.execution.bounds.candidatesPerToken}.`,
          );
        }
        const index = locatorOffset +
          terminal * plan.execution.bounds.candidatesPerToken + slot;
        words[index] = locator.island + 1;
        locatorCounts[terminal] = slot + 1;
        if (locator.island > 0) {
          words[locatorCountOffset + terminal] += 1;
        }
      }
    }
  }
  return words;
}

function decodeExecution(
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
    return {
      status,
      program: null,
      diagnostic: {
        start: header[4],
        end: header[5],
        subjectId: header[6],
        parameter0: header[7] | 0,
        parameter1: header[8] | 0,
      },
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
    diagnostic: null,
    submitAndReadbackMs,
    stagesMs,
  };
}

function buildIslandExecutorWgsl(candidateMultiplicity: number): string {
  return String.raw`
const TOKEN_WORDS: u32 = ${TOKEN_WORDS}u;
const NODE_WORDS: u32 = ${NODE_WORDS}u;
const EDGE_WORDS: u32 = ${EDGE_WORDS}u;
const CANDIDATE_MULTIPLICITY: u32 = ${candidateMultiplicity}u;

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
var<workgroup> long_targets: array<u32, 1792>;
var<workgroup> long_ends: array<u32, 1792>;
var<workgroup> long_entries: array<u32, 256>;
var<workgroup> rc_count: atomic<u32>;
var<workgroup> rc_base: u32;

fn linear_invocation_index(invocation: vec3<u32>) -> u32 {
  return invocation.x + invocation.y * 65535u * 256u;
}

fn linear_workgroup_index(workgroup: vec3<u32>) -> u32 {
  return workgroup.x + workgroup.y * 65535u;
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
  loop {
    if (cursor >= limit || terminal(cursor) >= 0) {
      return cursor;
    }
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
    depth_after = scan_scratch[dispatch_params.input_offset + index];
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
  loop {
    if (left >= right) {
      return result;
    }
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
  let depth = scan_scratch[dispatch_params.input_offset + open_index];
  if (structure_range_min(open_index + 1u, arena[1u]) > depth) {
    atomicMin(&candidates[0u], open_index * 4u + 3u);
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
    atomicMin(&candidates[0u], close_index * 4u + 3u);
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
    atomicMin(&candidates[0u], token_index * 4u + 3u);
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

fn summary_base(bank: u32) -> u32 {
  return 5u + bank * 5u;
}

fn diagnostic_value(island: u32, state: u32) -> u32 {
  return (island << 16u) | (state - island_word(island, 1u));
}

fn candidate_at_token_term(
  island: u32,
  token_index: u32,
  token_terminal: u32,
) -> u32 {
  let locator_base = plan[12u] + token_terminal * CANDIDATE_MULTIPLICITY;
  let lookup_offset = arena[26u];
  let slot_limit = arena[27u];
  var slot = 0u;
  loop {
    if (slot >= CANDIDATE_MULTIPLICITY) {
      return 0xffffffffu;
    }
    let located = plan[locator_base + slot];
    if (located == 0u) {
      return 0xffffffffu;
    }
    if (located == island + 1u) {
      let candidate_slot = token_index * CANDIDATE_MULTIPLICITY + slot;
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

fn candidate_for_island_term(
  island: u32,
  token_index: u32,
  token_terminal: u32,
  bank: u32,
) -> u32 {
  let candidate = candidate_at_token_term(island, token_index, token_terminal);
  if (
    candidate != 0xffffffffu &&
    candidate_word(candidate, summary_base(bank)) == 1u
  ) {
    return candidate;
  }
  return 0xffffffffu;
}

fn candidate_for_island(
  island: u32,
  initial: u32,
  bank: u32,
) -> u32 {
  let candidate = located_candidate_for_island(island, initial);
  if (
    candidate != 0xffffffffu &&
    candidate_word(candidate, summary_base(bank)) == 1u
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
    return close + 1u;
  }
  return arena[1u];
}

fn summarize_region(candidate: u32, read_bank: u32) -> RegionSummary {
  let split = arena[24u];
  var island = 0u;
  var cursor = 0u;
  var limit = 0u;
  if (candidate < split) {
    let cbase = candidate * ${CANDIDATE_WORDS}u;
    island = atomicLoad(&candidates[cbase]);
    cursor = atomicLoad(&candidates[cbase + 1u]);
    limit = atomicLoad(&candidates[cbase + 15u]);
  } else {
    let cbase = (candidate - split) * ${CANDIDATE_WORDS}u;
    island = atomicLoad(&candidate_tail[cbase]);
    cursor = atomicLoad(&candidate_tail[cbase + 1u]);
    limit = atomicLoad(&candidate_tail[cbase + 15u]);
  }
  var state = island_word(island, 1u);
  var events = 0u;
  var farthest = cursor;
  var diagnostic_context = diagnostic_value(island, state);
  var dependencies_stable = 1u;
  let terminal_symbols = plan[11u];
  let child_base = summary_base(read_bank);
  let is_root = candidate == 0u;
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
      let transition_start = state_word(state, 1u);
      let transition_count = state_word(state, 2u);
      var child_candidate = 0xffffffffu;
      var child_target = 0xffffffffu;
      var child_field = 0xffffffffu;
      var child_matched_end = 0u;
      if (transition_count > 0u && valid_terminal) {
        let term_u = u32(token_terminal);
        var transition_index = 0u;
        loop {
          if (transition_index >= transition_count) {
            break;
          }
          let transition = transition_start + transition_index;
          let child_island = transition_word(transition, 0u);
          let located = candidate_at_token_term(child_island, cursor, term_u);
          if (located != 0xffffffffu) {
            var child_limit = 0u;
            var child_stable = 0u;
            var child_acc = 0u;
            var child_end = 0u;
            var child_farthest = 0u;
            var child_diag = 0u;
            if (located < split) {
              let lbase = located * ${CANDIDATE_WORDS}u;
              child_limit = atomicLoad(&candidates[lbase + 15u]);
              child_stable = atomicLoad(&candidates[lbase + 4u]);
              child_acc = atomicLoad(&candidates[lbase + child_base]);
              child_end = atomicLoad(&candidates[lbase + child_base + 1u]);
              child_farthest = atomicLoad(&candidates[lbase + child_base + 3u]);
              if (child_farthest >= farthest) {
                child_diag = atomicLoad(&candidates[lbase + child_base + 4u]);
              }
            } else {
              let lbase = (located - split) * ${CANDIDATE_WORDS}u;
              child_limit = atomicLoad(&candidate_tail[lbase + 15u]);
              child_stable = atomicLoad(&candidate_tail[lbase + 4u]);
              child_acc = atomicLoad(&candidate_tail[lbase + child_base]);
              child_end = atomicLoad(&candidate_tail[lbase + child_base + 1u]);
              child_farthest = atomicLoad(&candidate_tail[lbase + child_base + 3u]);
              if (child_farthest >= farthest) {
                child_diag = atomicLoad(&candidate_tail[lbase + child_base + 4u]);
              }
            }
            if (
              child_limit != 0xffffffffu &&
              child_stable != 0xfffffffdu
            ) {
              dependencies_stable = 0u;
            }
            if (child_farthest >= farthest) {
              farthest = child_farthest;
              diagnostic_context = child_diag;
            }
            if (child_acc == 1u) {
              if (child_end > cursor && child_end <= limit) {
                child_candidate = located;
                child_target = transition_word(transition, 1u);
                child_field = transition_word(transition, 2u);
                child_matched_end = child_end;
                break;
              }
            }
          }
          transition_index += 1u;
        }
      }
      if (child_candidate != 0xffffffffu) {
        if (
          is_root &&
          root_loop_id != 0u &&
          state == root_loop_state &&
          candidate_word(child_candidate, 0u) + 1u == root_loop_id
        ) {
          let chain_count = candidate_word(child_candidate, 5u);
          if (chain_count > 0u) {
            arena[30u] = child_candidate;
            arena[31u] = events;
            cursor = candidate_word(child_candidate, 8u);
            state = child_target;
            events += chain_count;
            continue;
          }
        }
        if (is_root) {
          set_candidate_word(child_candidate, 2u, 1u);
          arena[arena[18u] + cursor] = events;
          arena[arena[19u] + cursor] = child_candidate;
          arena[arena[25u] + cursor] = child_field;
        }
        cursor = child_matched_end;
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

    var accepted = state_word(state, 0u);
    let kind = island_word(island, 2u);
    if (
      accepted == 1u &&
      (kind == 1u || kind == 3u) &&
      next_syntax(cursor, limit) != limit
    ) {
      accepted = 0u;
    }
    if (accepted == 1u) {
      return RegionSummary(
        accepted,
        cursor,
        events,
        farthest,
        diagnostic_context,
        dependencies_stable,
      );
    }
    return RegionSummary(
      0u,
      cursor,
      events,
      farthest,
      diagnostic_context,
      dependencies_stable,
    );
  }
  return RegionSummary(
    0u,
    cursor,
    events,
    farthest,
    diagnostic_context,
    dependencies_stable,
  );
}

fn is_parallel_long_candidate(candidate: u32) -> bool {
  if (plan[19u] == 0u || candidate == 0u) {
    return false;
  }
  let limit = candidate_word(candidate, 15u);
  if (limit == 0xffffffffu) {
    return false;
  }
  let island = candidate_word(candidate, 0u);
  if (island_word(island, 7u) == 0u) {
    return false;
  }
  return limit - candidate_word(candidate, 1u) > 256u;
}

@compute @workgroup_size(256)
fn regions(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let candidate_slot = linear_invocation_index(invocation);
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
      arena[32u] = 0u;
      arena[33u] = 1u;
      arena[34u] = 1u;
      arena[35u] = 0u;
      arena[36u] = 1u;
      arena[37u] = 1u;
      return;
    }
    let total_candidates = scan_scratch[dispatch_params.block_sums_offset] + 1u;
    arena[20u] = total_candidates;
    arena[32u] = (total_candidates + 255u) / 256u;
    arena[33u] = 1u;
    arena[34u] = 1u;
    arena[35u] = total_candidates;
    arena[36u] = 1u;
    arena[37u] = 1u;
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
  if (arena[0u] != 0u || candidate_slot >= token_count * CANDIDATE_MULTIPLICITY) {
    return;
  }
  if (candidate_slot < token_count) {
    arena[arena[18u] + candidate_slot] = 0xffffffffu;
    arena[arena[19u] + candidate_slot] = 0xffffffffu;
    arena[arena[25u] + candidate_slot] = 0xffffffffu;
    arena[arena[28u] + candidate_slot] = scan_scratch[candidate_slot];
  }
  let token_index = candidate_slot / CANDIDATE_MULTIPLICITY;
  let slot = candidate_slot % CANDIDATE_MULTIPLICITY;
  let token_terminal = terminal(token_index);
  if (token_terminal < 0i || u32(token_terminal) >= plan[11u]) {
    return;
  }
  let term_u = u32(token_terminal);
  let located = plan[
    plan[12u] + term_u * CANDIDATE_MULTIPLICITY + slot
  ];
  if (located == 0u) {
    return;
  }
  let lookup_cell = arena[26u] + candidate_slot;
  if (located == 1u) {
    arena[lookup_cell] = 0xffffffffu;
    return;
  }
  let candidate = scan_scratch[
    dispatch_params.output_offset + token_index
  ] + 1u + slot;
  arena[lookup_cell] = candidate;
  let island = located - 1u;
  let limit = region_limit_term(island, token_index, term_u);
  let split = arena[24u];
  if (candidate < split) {
    let cbase = candidate * ${CANDIDATE_WORDS}u;
    atomicStore(&candidates[cbase], island);
    atomicStore(&candidates[cbase + 1u], token_index);
    atomicStore(&candidates[cbase + 2u], 0u);
    atomicStore(&candidates[cbase + 3u], 0xffffffffu);
    atomicStore(&candidates[cbase + 4u], 0xffffffffu);
    for (var w = 5u; w < 15u; w += 1u) {
      atomicStore(&candidates[cbase + w], 0u);
    }
    atomicStore(&candidates[cbase + 15u], limit);
  } else {
    let cbase = (candidate - split) * ${CANDIDATE_WORDS}u;
    atomicStore(&candidate_tail[cbase], island);
    atomicStore(&candidate_tail[cbase + 1u], token_index);
    atomicStore(&candidate_tail[cbase + 2u], 0u);
    atomicStore(&candidate_tail[cbase + 3u], 0xffffffffu);
    atomicStore(&candidate_tail[cbase + 4u], 0xffffffffu);
    for (var w = 5u; w < 15u; w += 1u) {
      atomicStore(&candidate_tail[cbase + w], 0u);
    }
    atomicStore(&candidate_tail[cbase + 15u], limit);
  }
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
  let split = arena[24u];
  var stable = 0u;
  var limit_word = 0u;
  if (candidate < split) {
    let cbase = candidate * ${CANDIDATE_WORDS}u;
    stable = atomicLoad(&candidates[cbase + 4u]);
    if (stable == 0xfffffffdu) {
      return;
    }
    limit_word = atomicLoad(&candidates[cbase + 15u]);
  } else {
    let cbase = (candidate - split) * ${CANDIDATE_WORDS}u;
    stable = atomicLoad(&candidate_tail[cbase + 4u]);
    if (stable == 0xfffffffdu) {
      return;
    }
    limit_word = atomicLoad(&candidate_tail[cbase + 15u]);
  }
  if (
    limit_word == 0xffffffffu ||
    is_parallel_long_candidate(candidate)
  ) {
    return;
  }
  let read_bank = round & 1u;
  let write_bank = 1u - read_bank;
  let read_base = summary_base(read_bank);
  let base = summary_base(write_bank);
  if (stable == 0xfffffffeu) {
    if (candidate < split) {
      let cbase = candidate * ${CANDIDATE_WORDS}u;
      for (var sw = 0u; sw < 5u; sw += 1u) {
        atomicStore(
          &candidates[cbase + base + sw],
          atomicLoad(&candidates[cbase + read_base + sw]),
        );
      }
      atomicStore(&candidates[cbase + 4u], 0xfffffffdu);
    } else {
      let cbase = (candidate - split) * ${CANDIDATE_WORDS}u;
      for (var sw = 0u; sw < 5u; sw += 1u) {
        atomicStore(
          &candidate_tail[cbase + base + sw],
          atomicLoad(&candidate_tail[cbase + read_base + sw]),
        );
      }
      atomicStore(&candidate_tail[cbase + 4u], 0xfffffffdu);
    }
    return;
  }
  let summary = summarize_region(candidate, read_bank);
  var next_stable = stable;
  if (summary.stable == 1u) {
    next_stable = 0xfffffffeu;
  }
  if (summary.accepted == 1u) {
    let island = candidate_word(candidate, 0u);
    let boundary_kind = island_word(island, 2u);
    var complete = summary.end == arena[1u];
    if (boundary_kind == 1u || boundary_kind == 3u) {
      complete = true;
    } else if (boundary_kind == 2u && summary.end > 0u) {
      var previous = summary.end - 1u;
      loop {
        if (terminal(previous) >= 0i) {
          break;
        }
        if (previous == 0u) {
          break;
        }
        previous -= 1u;
      }
      complete = u32(terminal(previous)) == island_word(island, 4u);
    }
    if (complete) {
      next_stable = 0xfffffffeu;
    }
  }
  if (candidate < split) {
    let cbase = candidate * ${CANDIDATE_WORDS}u;
    atomicStore(&candidates[cbase + base], summary.accepted);
    atomicStore(&candidates[cbase + base + 1u], summary.end);
    atomicStore(&candidates[cbase + base + 2u], summary.events);
    atomicStore(&candidates[cbase + base + 3u], summary.diagnostic_position);
    atomicStore(&candidates[cbase + base + 4u], summary.diagnostic_context);
    if (next_stable != stable) {
      atomicStore(&candidates[cbase + 4u], next_stable);
    }
  } else {
    let cbase = (candidate - split) * ${CANDIDATE_WORDS}u;
    atomicStore(&candidate_tail[cbase + base], summary.accepted);
    atomicStore(&candidate_tail[cbase + base + 1u], summary.end);
    atomicStore(&candidate_tail[cbase + base + 2u], summary.events);
    atomicStore(
      &candidate_tail[cbase + base + 3u],
      summary.diagnostic_position,
    );
    atomicStore(
      &candidate_tail[cbase + base + 4u],
      summary.diagnostic_context,
    );
    if (next_stable != stable) {
      atomicStore(&candidate_tail[cbase + 4u], next_stable);
    }
  }
  if (next_stable != 0xfffffffdu) {
    signal_next_round(round);
  }
}

@compute @workgroup_size(256)
fn contract_long_regions(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) workgroup: vec3<u32>,
) {
  if (arena[0u] != 0u) {
    return;
  }
  let candidate = linear_workgroup_index(workgroup);
  if (candidate >= arena[20u] || !is_parallel_long_candidate(candidate)) {
    return;
  }
  let island = candidate_word(candidate, 0u);
  let state_count = island_word(island, 7u);
  let state_offset = island_word(island, 5u);
  let start = candidate_word(candidate, 1u);
  let limit = candidate_word(candidate, 15u);
  let region_length = limit - start;
  let chunk_size = (region_length + 255u) / 256u;
  let chunk_start = min(limit, start + lane * chunk_size);
  let chunk_end = min(limit, chunk_start + chunk_size);

  var local_state = 0u;
  loop {
    if (local_state >= state_count) {
      break;
    }
    var state = state_offset + local_state;
    var cursor = chunk_start;
    var events = 0u;
    var outcome = local_state;
    loop {
      cursor = next_syntax(cursor, chunk_end);
      if (cursor >= chunk_end) {
        outcome = state - state_offset;
        break;
      }
      let token_terminal = terminal(cursor);
      if (
        token_terminal >= 0i &&
        u32(token_terminal) < plan[11u] &&
        dense_transition_word(state, u32(token_terminal), 9u) == 1u
      ) {
        state = dense_transition_word(state, u32(token_terminal), 7u);
        cursor += 1u;
        events += 1u;
        continue;
      }
      let failure_state = state - state_offset;
      if (state_word(state, 0u) == 1u) {
        outcome = 0x40u | failure_state;
      } else {
        outcome = 0x80u | failure_state;
      }
      break;
    }
    let index = lane * ${MAX_PARALLEL_CHUNK_STATES}u + local_state;
    long_targets[index] = (events << 8u) | (outcome & 0xffu);
    long_ends[index] = cursor;
    local_state += 1u;
  }
  workgroupBarrier();

  if (lane != 0u) {
    return;
  }
  var state = island_word(island, 1u);
  var end = start;
  var events = 0u;
  var accepted = 0u;
  var diagnostic_position = start;
  var diagnostic_context = diagnostic_value(island, state);
  var finished = false;
  var chunk = 0u;
  loop {
    if (chunk >= 256u || start + chunk * chunk_size >= limit) {
      break;
    }
    let state_local = state - state_offset;
    let index = chunk * ${MAX_PARALLEL_CHUNK_STATES}u + state_local;
    let packed_outcome = long_targets[index];
    let outcome = packed_outcome & 0xffu;
    end = long_ends[index];
    events += packed_outcome >> 8u;
    if ((outcome & 0x80u) != 0u) {
      state = state_offset + (outcome & 0x3fu);
      diagnostic_position = end;
      diagnostic_context = diagnostic_value(island, state);
      finished = true;
      break;
    }
    if ((outcome & 0x40u) != 0u) {
      state = state_offset + (outcome & 0x3fu);
      accepted = 1u;
      let kind = island_word(island, 2u);
      if (
        (kind == 1u || kind == 3u) &&
        next_syntax(end, limit) != limit
      ) {
        accepted = 0u;
      }
      diagnostic_position = end;
      diagnostic_context = diagnostic_value(island, state);
      finished = true;
      break;
    }
    state = state_offset + outcome;
    diagnostic_position = end;
    diagnostic_context = diagnostic_value(island, state);
    chunk += 1u;
  }
  if (!finished) {
    accepted = state_word(state, 0u);
  }
  var bank = 0u;
  loop {
    let base = summary_base(bank);
    set_candidate_word(candidate, base, accepted);
    set_candidate_word(candidate, base + 1u, end);
    set_candidate_word(candidate, base + 2u, events);
    set_candidate_word(candidate, base + 3u, diagnostic_position);
    set_candidate_word(candidate, base + 4u, diagnostic_context);
    if (bank == 1u) {
      break;
    }
    bank += 1u;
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
  var summary = 0u;
  var loop_island = 0u;
  var local_idx = 0u;
  if (arena[0u] == 0u && plan[14u] != 0u) {
    let cand = linear_invocation_index(invocation);
    if (cand > 0u && cand < arena[20u]) {
      loop_island = plan[14u] - 1u;
      if (candidate_word(cand, 0u) == loop_island) {
        summary = summary_base(arena[21u] & 1u);
        if (candidate_word(cand, summary) == 1u) {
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
  let chain_end = candidate_word(candidate, summary + 1u);
  var next_candidate = located_candidate_for_island(loop_island, chain_end);
  if (
    next_candidate == 0xffffffffu ||
    candidate_word(next_candidate, summary) != 1u
  ) {
    next_candidate = 0xffffffffu;
  }
  let split = arena[24u];
  if (candidate < split) {
    let cbase = candidate * ${CANDIDATE_WORDS}u;
    atomicStore(&candidates[cbase + 3u], 0xffffffffu);
    atomicStore(&candidates[cbase + 4u], 0u);
    atomicStore(&candidates[cbase + 5u], 0u);
    atomicStore(&candidates[cbase + 6u], 0xffffffffu);
    atomicStore(&candidates[cbase + 7u], 0u);
    atomicStore(&candidates[cbase + 8u], 0u);
    atomicStore(&candidates[cbase + 9u], next_candidate);
  } else {
    let cbase = (candidate - split) * ${CANDIDATE_WORDS}u;
    atomicStore(&candidate_tail[cbase + 3u], 0xffffffffu);
    atomicStore(&candidate_tail[cbase + 4u], 0u);
    atomicStore(&candidate_tail[cbase + 5u], 0u);
    atomicStore(&candidate_tail[cbase + 6u], 0xffffffffu);
    atomicStore(&candidate_tail[cbase + 7u], 0u);
    atomicStore(&candidate_tail[cbase + 8u], 0u);
    atomicStore(&candidate_tail[cbase + 9u], next_candidate);
  }
}

@compute @workgroup_size(1)
fn root_chain_start() {
  let chain_count = atomicLoad(&candidates[6u]);
  if (arena[0u] != 0u || plan[14u] == 0u || chain_count == 0u) {
    arena[32u] = 0u;
    arena[33u] = 0u;
    arena[34u] = 1u;
    arena[35u] = 1u;
    return;
  }
  arena[32u] = chain_count;
  arena[33u] = (chain_count + 255u) / 256u;
  arena[34u] = 1u;
  arena[35u] = 1u;
  let loop_island = plan[14u] - 1u;
  let bank = arena[21u] & 1u;
  let root_island = candidate_word(0u, 0u);
  var cursor = candidate_word(0u, 1u);
  let limit = candidate_word(0u, 15u);
  var state = island_word(root_island, 1u);
  loop {
    cursor = next_syntax(cursor, limit);
    if (state == plan[15u]) {
      let child = candidate_for_island(loop_island, cursor, bank);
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
    let transition_start = state_word(state, 1u);
    let transition_count = state_word(state, 2u);
    var child_candidate = 0xffffffffu;
    var child_target = 0xffffffffu;
    var child_matched_end = 0u;
    if (transition_count > 0u && valid_terminal) {
      let term_u = u32(token_terminal);
      var transition_index = 0u;
      loop {
        if (transition_index >= transition_count) {
          break;
        }
        let transition = transition_start + transition_index;
        let located = candidate_for_island_term(
          transition_word(transition, 0u),
          cursor,
          term_u,
          bank,
        );
        if (located != 0xffffffffu) {
          let child_end = candidate_word(
            located,
            summary_base(bank) + 1u,
          );
          if (child_end > cursor && child_end <= limit) {
            child_candidate = located;
            child_target = transition_word(transition, 1u);
            child_matched_end = child_end;
            break;
          }
        }
        transition_index += 1u;
      }
    }
    if (child_candidate != 0xffffffffu) {
      cursor = child_matched_end;
      state = child_target;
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
  let split = arena[24u];
  var root = candidate;
  var distance = 0u;
  var hop = 0u;
  loop {
    if (hop >= 16u) {
      break;
    }
    var parent = 0u;
    var step_dist = 0u;
    if (root < split) {
      let rbase = root * ${CANDIDATE_WORDS}u + read_base;
      parent = atomicLoad(&candidates[rbase]);
      step_dist = atomicLoad(&candidates[rbase + 1u]);
    } else {
      let rbase = (root - split) * ${CANDIDATE_WORDS}u + read_base;
      parent = atomicLoad(&candidate_tail[rbase]);
      step_dist = atomicLoad(&candidate_tail[rbase + 1u]);
    }
    distance += step_dist;
    if (parent == root) {
      break;
    }
    root = parent;
    hop += 1u;
  }
  if (candidate < split) {
    let wbase = candidate * ${CANDIDATE_WORDS}u + write_base;
    atomicStore(&candidates[wbase], root);
    atomicStore(&candidates[wbase + 1u], distance);
  } else {
    let wbase = (candidate - split) * ${CANDIDATE_WORDS}u + write_base;
    atomicStore(&candidate_tail[wbase], root);
    atomicStore(&candidate_tail[wbase + 1u], distance);
  }
}

@compute @workgroup_size(256)
fn root_chain_aggregate(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let chain_index = linear_invocation_index(invocation);
  if (chain_index >= arena[32u]) {
    return;
  }
  let candidate = scan_scratch[dispatch_params.input_offset + chain_index];
  let summary = summary_base(arena[21u] & 1u);
  let final_bank = (dispatch_params.round + 1u) & 1u;
  let final_base = 3u + final_bank * 3u;
  let root = candidate_word(candidate, final_base);
  let distance = candidate_word(candidate, final_base + 1u);
  max_candidate_word(root, 5u, distance + 1u);
  max_candidate_word(
    root,
    8u,
    candidate_word(candidate, summary + 1u),
  );
}

@compute @workgroup_size(1)
fn contract_root() {
  if (arena[0u] != 0u) {
    return;
  }
  let final_bank = arena[21u] & 1u;
  let summary = summarize_region(0u, final_bank);
  let base = summary_base(final_bank);
  set_candidate_word(0u, base, summary.accepted);
  set_candidate_word(0u, base + 1u, summary.end);
  set_candidate_word(0u, base + 2u, summary.events);
  set_candidate_word(0u, base + 3u, summary.diagnostic_position);
  set_candidate_word(0u, base + 4u, summary.diagnostic_context);
}

@compute @workgroup_size(1)
fn validate_root() {
  arena[33u] = (arena[20u] + 1023u) / 1024u;
  arena[34u] = 1u;
  arena[35u] = 1u;
  if (arena[0u] != 0u) {
    return;
  }
  let final_bank = arena[21u] & 1u;
  let base = summary_base(final_bank);
  let accepted = candidate_word(0u, base);
  let end = candidate_word(0u, base + 1u);
  if (accepted == 1u && next_syntax(end, arena[1u]) == arena[1u]) {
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
  if (accepted == 1u) {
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
    set_candidate_word(candidate, 2u, 1u);
    arena[arena[18u] + start] = arena[31u] + distance;
    arena[arena[19u] + start] = candidate;
    arena[arena[25u] + start] = dense_transition_word(
      plan[15u],
      plan[11u] + loop_island,
      8u,
    );
  }
  set_candidate_word(candidate, 3u, 0xffffffffu);
  set_candidate_word(candidate, 4u, 0xffffffffu);
}

fn mark_region_children(candidate: u32, bank: u32, round: u32) {
  let island = candidate_word(candidate, 0u);
  var cursor = candidate_word(candidate, 1u);
  let limit = candidate_word(candidate, 15u);
  var state = island_word(island, 1u);
  let terminal_symbols = plan[11u];
  let child_base = summary_base(bank);
  loop {
    cursor = next_syntax(cursor, limit);
    if (cursor >= limit) {
      return;
    }
    let token_terminal = terminal(cursor);
    let valid_terminal = token_terminal >= 0i &&
      u32(token_terminal) < terminal_symbols;
    let transition_start = state_word(state, 1u);
    let transition_count = state_word(state, 2u);
    var child_candidate = 0xffffffffu;
    var child_target = 0xffffffffu;
    var child_matched_end = 0u;
    if (transition_count > 0u && valid_terminal) {
      let term_u = u32(token_terminal);
      var transition_index = 0u;
      loop {
        if (transition_index >= transition_count) {
          break;
        }
        let transition = transition_start + transition_index;
        let located = candidate_for_island_term(
          transition_word(transition, 0u),
          cursor,
          term_u,
          bank,
        );
        if (located != 0xffffffffu) {
          let child_end = candidate_word(located, child_base + 1u);
          if (child_end > cursor && child_end <= limit) {
            child_candidate = located;
            child_target = transition_word(transition, 1u);
            child_matched_end = child_end;
            break;
          }
        }
        transition_index += 1u;
      }
    }
    if (child_candidate != 0xffffffffu) {
      if (candidate_word(child_candidate, 2u) == 0u) {
        set_candidate_word(child_candidate, 2u, 1u);
        signal_next_round(round);
      }
      cursor = child_matched_end;
      state = child_target;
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
  if (candidate >= arena[20u]) {
    return;
  }
  if (
    candidate_word(candidate, 2u) == 1u &&
    candidate_word(candidate, 3u) == 0xffffffffu
  ) {
    mark_region_children(
      candidate,
      arena[21u] & 1u,
      round,
    );
    set_candidate_word(candidate, 3u, 0xfffffffeu);
  }
}

fn candidate_span_start(candidate: u32) -> u32 {
  let start = candidate_word(candidate, 1u);
  if (start < arena[1u]) {
    return token_word(start, 1u);
  }
  return 0u;
}

fn candidate_span_end(candidate: u32, bank: u32) -> u32 {
  var cursor = candidate_word(candidate, summary_base(bank) + 1u);
  loop {
    if (cursor == 0u) {
      return candidate_span_start(candidate);
    }
    cursor -= 1u;
    if (terminal(cursor) >= 0i) {
      return token_word(cursor, 2u);
    }
  }
  return candidate_span_start(candidate);
}

@compute @workgroup_size(256)
fn scan_level(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) workgroup: vec3<u32>,
) {
  if (arena[0u] != 0u) {
    return;
  }
  let group = linear_workgroup_index(workgroup);
  let first = group * 1024u;
  let mode = dispatch_params.mode;
  var count = dispatch_params.count;
  if (mode == 0u || mode == 1u) {
    count = min(count, arena[20u]);
  } else if (mode == 5u) {
    count = min(count, arena[1u]);
  } else if (mode == 6u) {
    count = min(count, (arena[20u] + 1023u) / 1024u);
  }
  // Upper scan levels still consume every reserved block sum, so explicitly
  // zero the padding block without running the scan or writing unused offsets.
  if (first >= count) {
    if (lane == 0u) {
      scan_scratch[dispatch_params.block_sums_offset + group] = 0u;
    }
    return;
  }
  let base = first + lane * 4u;
  var v0 = 0u;
  var v1 = 0u;
  var v2 = 0u;
  var v3 = 0u;
  if (base < count) {
    if (mode == 0u) {
      let split = arena[24u];
      if (base + 3u < count && base + 3u < split) {
        let c0 = base * ${CANDIDATE_WORDS}u;
        v0 = atomicLoad(&candidates[c0 + 2u]);
        v1 = atomicLoad(&candidates[c0 + ${CANDIDATE_WORDS}u + 2u]);
        v2 = atomicLoad(&candidates[c0 + ${CANDIDATE_WORDS * 2}u + 2u]);
        v3 = atomicLoad(&candidates[c0 + ${CANDIDATE_WORDS * 3}u + 2u]);
      } else {
        v0 = candidate_word(base, 2u);
        if (base + 1u < count) { v1 = candidate_word(base + 1u, 2u); }
        if (base + 2u < count) { v2 = candidate_word(base + 2u, 2u); }
        if (base + 3u < count) { v3 = candidate_word(base + 3u, 2u); }
      }
    } else if (mode == 1u) {
      let split = arena[24u];
      let edge_word = summary_base(arena[21u] & 1u) + 2u;
      if (base + 3u < count && base + 3u < split) {
        let c0 = base * ${CANDIDATE_WORDS}u;
        if (atomicLoad(&candidates[c0 + 2u]) == 1u) {
          v0 = atomicLoad(&candidates[c0 + edge_word]);
        }
        if (atomicLoad(&candidates[c0 + ${CANDIDATE_WORDS}u + 2u]) == 1u) {
          v1 = atomicLoad(&candidates[c0 + ${CANDIDATE_WORDS}u + edge_word]);
        }
        if (atomicLoad(&candidates[c0 + ${CANDIDATE_WORDS * 2}u + 2u]) == 1u) {
          v2 = atomicLoad(&candidates[c0 + ${
    CANDIDATE_WORDS * 2
  }u + edge_word]);
        }
        if (atomicLoad(&candidates[c0 + ${CANDIDATE_WORDS * 3}u + 2u]) == 1u) {
          v3 = atomicLoad(&candidates[c0 + ${
    CANDIDATE_WORDS * 3
  }u + edge_word]);
        }
      } else {
        if (candidate_word(base, 2u) == 1u) {
          v0 = candidate_word(base, edge_word);
        }
        if (base + 1u < count && candidate_word(base + 1u, 2u) == 1u) {
          v1 = candidate_word(base + 1u, edge_word);
        }
        if (base + 2u < count && candidate_word(base + 2u, 2u) == 1u) {
          v2 = candidate_word(base + 2u, edge_word);
        }
        if (base + 3u < count && candidate_word(base + 3u, 2u) == 1u) {
          v3 = candidate_word(base + 3u, edge_word);
        }
      }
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
      let term_lim = plan[11u];
      let count_off = plan[16u];
      let t0 = terminal(base);
      if (t0 >= 0i && u32(t0) < term_lim) { v0 = plan[count_off + u32(t0)]; }
      if (base + 1u < count) {
        let t1 = terminal(base + 1u);
        if (t1 >= 0i && u32(t1) < term_lim) { v1 = plan[count_off + u32(t1)]; }
      }
      if (base + 2u < count) {
        let t2 = terminal(base + 2u);
        if (t2 >= 0i && u32(t2) < term_lim) { v2 = plan[count_off + u32(t2)]; }
      }
      if (base + 3u < count) {
        let t3 = terminal(base + 3u);
        if (t3 >= 0i && u32(t3) < term_lim) { v3 = plan[count_off + u32(t3)]; }
      }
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
        candidate_span_end(0u, arena[21u] & 1u),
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
  if (candidate >= arena[20u]) {
    return;
  }
  let split = arena[24u];
  var target_word = 3u;
  if (dispatch_params.mode != 0u) {
    target_word = 4u;
  }
  if (candidate < split) {
    let cbase = candidate * ${CANDIDATE_WORDS}u;
    if (atomicLoad(&candidates[cbase + 2u]) == 0u) {
      return;
    }
    let offset = scan_scratch[dispatch_params.output_offset + candidate];
    atomicStore(&candidates[cbase + target_word], offset);
  } else {
    let cbase = (candidate - split) * ${CANDIDATE_WORDS}u;
    if (atomicLoad(&candidate_tail[cbase + 2u]) == 0u) {
      return;
    }
    let offset = scan_scratch[dispatch_params.output_offset + candidate];
    atomicStore(&candidate_tail[cbase + target_word], offset);
  }
}

fn emit_region(candidate: u32, bank: u32) {
  let node = candidate_word(candidate, 3u);
  let island = candidate_word(candidate, 0u);
  let event_count = candidate_word(candidate, summary_base(bank) + 2u);
  let edge_offset = candidate_word(candidate, 4u);
  let node_base = arena[14u] + node * NODE_WORDS;
  arena[node_base] = island_word(island, 0u);
  arena[node_base + 1u] = 0u;
  arena[node_base + 2u] = candidate_span_start(candidate);
  arena[node_base + 3u] = candidate_span_end(candidate, bank);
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
  let terminal_symbols = plan[11u];
  let child_base = summary_base(bank);
  let edges_arena_offset = arena[16u];
  var ordinal = 0u;
  loop {
    if (ordinal >= event_count) {
      return;
    }
    cursor = next_syntax(cursor, limit);
    let token_terminal = terminal(cursor);
    let transition_start = state_word(state, 1u);
    let transition_count = state_word(state, 2u);
    var child_candidate = 0xffffffffu;
    var child_target = 0xffffffffu;
    var child_field = 0xffffffffu;
    var child_matched_end = 0u;
    if (
      transition_count > 0u &&
      token_terminal >= 0i &&
      u32(token_terminal) < terminal_symbols
    ) {
      let term_u = u32(token_terminal);
      var transition_index = 0u;
      loop {
        if (transition_index >= transition_count) {
          break;
        }
        let transition = transition_start + transition_index;
        let located = candidate_for_island_term(
          transition_word(transition, 0u),
          cursor,
          term_u,
          bank,
        );
        if (located != 0xffffffffu) {
          let child_end = candidate_word(located, child_base + 1u);
          if (child_end > cursor && child_end <= limit) {
            child_candidate = located;
            child_target = transition_word(transition, 1u);
            child_field = transition_word(transition, 2u);
            child_matched_end = child_end;
            break;
          }
        }
        transition_index += 1u;
      }
    }
    let edge_base = edges_arena_offset + (edge_offset + ordinal) * EDGE_WORDS;
    if (child_candidate != 0xffffffffu) {
      arena[edge_base] = child_field;
      arena[edge_base + 1u] = ordinal;
      arena[edge_base + 2u] = 1u;
      arena[edge_base + 3u] = candidate_word(child_candidate, 3u);
      cursor = child_matched_end;
      state = child_target;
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
    candidate_word(candidate, 2u) == 0u ||
    is_parallel_long_candidate(candidate)
  ) {
    return;
  }
  emit_region(candidate, arena[21u] & 1u);
}

@compute @workgroup_size(256)
fn emit_long_regions(
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) workgroup: vec3<u32>,
) {
  if (arena[0u] != 0u) {
    return;
  }
  let candidate = linear_workgroup_index(workgroup);
  if (
    candidate >= arena[20u] ||
    candidate_word(candidate, 2u) == 0u ||
    !is_parallel_long_candidate(candidate)
  ) {
    return;
  }

  let island = candidate_word(candidate, 0u);
  let state_count = island_word(island, 7u);
  let state_offset = island_word(island, 5u);
  let start = candidate_word(candidate, 1u);
  let limit = candidate_word(candidate, 15u);
  let region_length = limit - start;
  let chunk_size = (region_length + 255u) / 256u;
  let chunk_start = min(limit, start + lane * chunk_size);
  let chunk_end = min(limit, chunk_start + chunk_size);

  var local_state = 0u;
  loop {
    if (local_state >= state_count) {
      break;
    }
    var state = state_offset + local_state;
    var cursor = chunk_start;
    var outcome = local_state;
    loop {
      cursor = next_syntax(cursor, chunk_end);
      if (cursor >= chunk_end) {
        outcome = state - state_offset;
        break;
      }
      let token_terminal = terminal(cursor);
      if (
        token_terminal >= 0i &&
        u32(token_terminal) < plan[11u] &&
        dense_transition_word(state, u32(token_terminal), 9u) == 1u
      ) {
        state = dense_transition_word(state, u32(token_terminal), 7u);
        cursor += 1u;
        continue;
      }
      let stopped_state = state - state_offset;
      if (state_word(state, 0u) == 1u) {
        outcome = 0x40u | stopped_state;
      } else {
        outcome = 0x80u | stopped_state;
      }
      break;
    }
    let index = lane * ${MAX_PARALLEL_CHUNK_STATES}u + local_state;
    long_targets[index] = outcome;
    local_state += 1u;
  }
  long_entries[lane] = 0xffffffffu;
  workgroupBarrier();

  if (lane == 0u) {
    var state = island_word(island, 1u);
    var chunk = 0u;
    loop {
      if (chunk >= 256u || start + chunk * chunk_size >= limit) {
        break;
      }
      let state_local = state - state_offset;
      long_entries[chunk] = state_local;
      let index = chunk * ${MAX_PARALLEL_CHUNK_STATES}u + state_local;
      let outcome = long_targets[index];
      if ((outcome & 0xc0u) != 0u) {
        break;
      }
      state = state_offset + outcome;
      chunk += 1u;
    }

    let node = candidate_word(candidate, 3u);
    let bank = arena[21u] & 1u;
    let event_count = candidate_word(candidate, summary_base(bank) + 2u);
    let edge_offset = candidate_word(candidate, 4u);
    let node_base = arena[14u] + node * NODE_WORDS;
    arena[node_base] = island_word(island, 0u);
    arena[node_base + 1u] = 0u;
    arena[node_base + 2u] = candidate_span_start(candidate);
    arena[node_base + 3u] = candidate_span_end(candidate, bank);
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
