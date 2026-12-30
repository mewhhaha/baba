import type { AlphabetTables } from "./alphabet.ts";
import type { PackedTables } from "./kernel_wgsl.ts";
import type { LexerPlanTables } from "./plan_tables.ts";
import {
  type GpuCompactLexResult,
  type GpuLexerOptions,
  type GpuLexResult,
  WebGpuLexer,
} from "./lexer.ts";
import { WebGpuFrontend } from "./frontend.ts";

/** Exclusive access to a lexer worker for one submission. */
export interface WebGpuIntegratedLexerLease {
  /** Borrowed until release. */
  readonly lexer: WebGpuLexer;
  /** Return this worker to the pool. */
  release(): void;
}

/** Limits fixed when the runtime acquires its device. */
export interface WebGpuRuntimeLimits {
  /** Bytes per storage binding. */
  readonly maxStorageBufferBindingSize: number;
  /** Bytes per buffer. */
  readonly maxBufferSize: number;
  /** Workgroups along each dispatch axis. */
  readonly maxComputeWorkgroupsPerDimension: number;
  /** Shared bytes per workgroup. */
  readonly maxComputeWorkgroupStorageSize: number;
  /** Threads per workgroup. */
  readonly maxComputeInvocationsPerWorkgroup: number;
  /** Storage bindings per stage. */
  readonly maxStorageBuffersPerShaderStage: number;
}

/** Immutable facts about the adapter selected for this runtime. */
export interface WebGpuRuntimeCapabilities {
  /** Whether the adapter reports software fallback. */
  readonly isFallbackAdapter: boolean;
  /** Reported vendor. */
  readonly vendor: string;
  /** Reported GPU family. */
  readonly architecture: string;
  /** Adapter device identifier. */
  readonly device: string;
  /** Adapter description. */
  readonly description: string;
  /** Enables per-stage GPU timings. */
  readonly hasTimestampQueries: boolean;
  /** Limits of the acquired device. */
  readonly limits: WebGpuRuntimeLimits;
}

/** Adapter selection and runtime budgets. */
export interface WebGpuRuntimeCreateOptions {
  /** Prefer an adapter suited to sustained compute work. */
  readonly powerPreference?: GPUPowerPreference;
  /** Software fallback adapters are rejected unless explicitly enabled. */
  readonly allowFallbackAdapter?: boolean;
  /** Maximum command submissions in flight across every compiled plan. */
  readonly maxInFlight?: number;
  /** Maximum live compiled plans; dispose a context before compiling another. */
  readonly maxCompiledPlans?: number;
}

/** Overrides for a compiled plan. */
export interface WebGpuLexerContextOptions {
  /** See `WebGpuLexerCreateOptions.simulateWorkgroupStorageLimit`. */
  readonly simulateWorkgroupStorageLimit?: number;
}

/** A lease reserves one of the runtime's bounded concurrent submissions. */
export interface WebGpuRuntimeLease {
  /** Runtime device shared by all leases. */
  readonly device: GPUDevice;
  /** Free the slot. Safe to repeat. */
  release(): void;
}

interface RuntimeWaiter {
  resolve: (lease: WebGpuRuntimeLease) => void;
  reject: (reason: Error) => void;
}

interface WorkerWaiter {
  resolve: (worker: WebGpuLexer) => void;
  reject: (reason: Error) => void;
}

/** A frontend managed by a shared runtime. */
export interface RuntimeFrontend {
  /** True after disposal. */
  readonly isDisposed: boolean;
  /** Throw if work or results are outstanding. */
  assertDisposable(): void;
  /** Free idle resources. */
  dispose(): void;
}

/**
 * One device shared by cached lexer contexts and frontend sessions.
 * Finish pending work and dispose resident results before shutdown.
 */
export class WebGpuRuntime {
  /** Device shared by cached plans. */
  readonly device: GPUDevice;
  /** Selected adapter and device limits. */
  readonly capabilities: WebGpuRuntimeCapabilities;
  /** Concurrent lease limit. Defaults to one. */
  readonly maxInFlight: number;
  /** Cached lexer limit. Defaults to eight. */
  readonly maxCompiledPlans: number;

  #deviceLostReason: string | null = null;
  #disposed = false;
  #activeLeases = 0;
  #waiters: RuntimeWaiter[] = [];
  #compiledByPlan = new Map<string, Promise<WebGpuLexerContext>>();
  #contextKeys = new Map<WebGpuLexerContext, string>();
  #frontends = new Set<RuntimeFrontend>();
  #pendingBuilds = 0;

  private constructor(
    device: GPUDevice,
    capabilities: WebGpuRuntimeCapabilities,
    maxInFlight: number,
    maxCompiledPlans: number,
  ) {
    this.device = device;
    this.capabilities = capabilities;
    this.maxInFlight = maxInFlight;
    this.maxCompiledPlans = maxCompiledPlans;
    device.lost.then((info) => {
      this.#deviceLostReason = `${info.reason}: ${info.message}`;
      this.#rejectWaiters(
        new Error(`WebGPU device was lost: ${this.#deviceLostReason}`),
      );
    });
  }

  /** Request a device and own it until disposal. */
  static async create(
    options: WebGpuRuntimeCreateOptions = {},
  ): Promise<WebGpuRuntime> {
    let maxInFlight = 1;
    if (options.maxInFlight !== undefined) {
      maxInFlight = options.maxInFlight;
    }
    if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
      throw new Error(
        `WebGpuRuntime maxInFlight must be a positive safe integer; received ${maxInFlight}.`,
      );
    }

    let maxCompiledPlans = 8;
    if (options.maxCompiledPlans !== undefined) {
      maxCompiledPlans = options.maxCompiledPlans;
    }
    if (!Number.isSafeInteger(maxCompiledPlans) || maxCompiledPlans < 1) {
      throw new Error(
        `WebGpuRuntime maxCompiledPlans must be a positive safe integer; received ${maxCompiledPlans}.`,
      );
    }
    if (
      options.powerPreference !== undefined &&
      options.powerPreference !== "low-power" &&
      options.powerPreference !== "high-performance"
    ) {
      throw new Error(
        `WebGpuRuntime powerPreference must be "low-power" or "high-performance"; received ${options.powerPreference}.`,
      );
    }

    if (typeof navigator === "undefined" || navigator.gpu === undefined) {
      throw new Error(
        "This host exposes no WebGPU implementation (navigator.gpu is undefined). " +
          "Deno needs --unstable-webgpu.",
      );
    }

    const adapterOptions: GPURequestAdapterOptions = {};
    if (options.powerPreference !== undefined) {
      adapterOptions.powerPreference = options.powerPreference;
    }
    const adapter = await navigator.gpu.requestAdapter(adapterOptions);
    if (adapter === null) {
      throw new Error("No WebGPU adapter is available.");
    }

    const adapterInfo = adapter.info;
    let isFallbackAdapter = false;
    let vendor = "unavailable";
    let architecture = "unavailable";
    let adapterDevice = "unavailable";
    let description = "unavailable";
    if (adapterInfo === undefined) {
      if (options.allowFallbackAdapter !== true) {
        throw new Error(
          "WebGPU did not expose adapter fallback metadata. Set allowFallbackAdapter=true to opt in to an adapter whose hardware status cannot be verified.",
        );
      }
    } else {
      isFallbackAdapter = adapterInfo.isFallbackAdapter === true;
      vendor = adapterInfo.vendor;
      architecture = adapterInfo.architecture;
      adapterDevice = adapterInfo.device;
      description = adapterInfo.description;
      if (isFallbackAdapter && options.allowFallbackAdapter !== true) {
        throw new Error(
          `WebGPU selected the software fallback adapter "${description}" ` +
            `(vendor ${vendor}). Set allowFallbackAdapter=true to opt in explicitly.`,
        );
      }
    }

    const requiredFeatures: GPUFeatureName[] = [];
    const hasTimestampQueries = adapter.features.has("timestamp-query");
    if (hasTimestampQueries) {
      requiredFeatures.push("timestamp-query");
    }
    const device = await adapter.requestDevice({
      requiredFeatures,
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
        maxComputeWorkgroupStorageSize:
          adapter.limits.maxComputeWorkgroupStorageSize,
      },
    });
    const limits: WebGpuRuntimeLimits = {
      maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
      maxBufferSize: device.limits.maxBufferSize,
      maxComputeWorkgroupsPerDimension:
        device.limits.maxComputeWorkgroupsPerDimension,
      maxComputeWorkgroupStorageSize:
        device.limits.maxComputeWorkgroupStorageSize,
      maxComputeInvocationsPerWorkgroup:
        device.limits.maxComputeInvocationsPerWorkgroup,
      maxStorageBuffersPerShaderStage:
        device.limits.maxStorageBuffersPerShaderStage,
    };
    return new WebGpuRuntime(
      device,
      {
        isFallbackAdapter,
        vendor,
        architecture,
        device: adapterDevice,
        description,
        hasTimestampQueries,
        limits,
      },
      maxInFlight,
      maxCompiledPlans,
    );
  }

  /** The terminal device-loss reason, if this runtime can no longer run work. */
  get deviceLostReason(): string | null {
    return this.#deviceLostReason;
  }

  /** Compile and cache immutable plan data. Equivalent plan bytes share one context. */
  async compileLexer(
    planBytes: Uint8Array,
    options: WebGpuLexerContextOptions = {},
  ): Promise<WebGpuLexerContext> {
    this.#assertUsable();
    const planKey = this.#planKey(planBytes, options);
    const cached = this.#compiledByPlan.get(planKey);
    if (cached !== undefined) {
      const context = await cached;
      if (!context.isDisposed) return context;
      // Disposal already evicted this entry. A concurrent caller may have
      // installed a replacement in the meantime.
      return await this.compileLexer(context.planBytes, options);
    }

    if (this.#compiledByPlan.size >= this.maxCompiledPlans) {
      throw new Error(
        `WebGpuRuntime retains ${this.maxCompiledPlans} compiled plans; dispose a context before compiling another plan.`,
      );
    }
    this.#pendingBuilds += 1;
    const compilation = WebGpuLexerContext.create(this, planBytes, options);
    this.#compiledByPlan.set(planKey, compilation);
    try {
      const context = await compilation;
      this.#contextKeys.set(context, planKey);
      return context;
    } catch (error) {
      this.#compiledByPlan.delete(planKey);
      throw error;
    } finally {
      this.#pendingBuilds -= 1;
    }
  }

  /** Compile a device-resident frontend session from an opt-in parser plan. */
  async compileFrontend(
    planBytes: Uint8Array,
  ): Promise<WebGpuFrontend> {
    this.#assertUsable();
    this.#pendingBuilds++;
    try {
      return await WebGpuFrontend.create(this, planBytes);
    } finally {
      this.#pendingBuilds--;
    }
  }

  /**
   * Acquire one execution slot. Contexts use this before touching mutable GPU
   * buffers, so a runtime bounds work even when callers submit in parallel.
   */
  async acquireLease(): Promise<WebGpuRuntimeLease> {
    this.#assertUsable();
    if (this.#activeLeases < this.maxInFlight) {
      this.#activeLeases += 1;
      return this.#newLease();
    }
    return await new Promise<WebGpuRuntimeLease>((resolve, reject) => {
      this.#waiters.push({ resolve, reject });
    });
  }

  /** Throw when callers hold a lexer or context after runtime shutdown. */
  assertUsable(): void {
    this.#assertUsable();
  }

  /** Evict a context during its disposal. */
  releaseContext(context: WebGpuLexerContext): void {
    const planKey = this.#contextKeys.get(context);
    this.#contextKeys.delete(context);
    if (planKey !== undefined) {
      this.#compiledByPlan.delete(planKey);
    }
  }

  /** Unregister a disposed frontend. */
  releaseFrontend(frontend: RuntimeFrontend): void {
    this.#frontends.delete(frontend);
  }

  /** Include this session in runtime shutdown. */
  registerFrontend(frontend: RuntimeFrontend): void {
    this.#assertUsable();
    this.#frontends.add(frontend);
  }

  /** Release idle sessions, contexts and the device. */
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    if (this.#activeLeases > 0) {
      throw new Error(
        `Cannot dispose WebGpuRuntime while ${this.#activeLeases} lex job(s) are in flight.`,
      );
    }
    if (this.#pendingBuilds > 0) {
      throw new Error("Cannot dispose WebGpuRuntime during plan compilation.");
    }
    // A worker can be reserved before its device lease is acquired.
    for (const context of this.#contextKeys.keys()) context.assertDisposable();
    for (const frontend of this.#frontends) frontend.assertDisposable();
    this.#disposed = true;
    this.#rejectWaiters(new Error("WebGpuRuntime has been disposed."));
    for (const frontend of this.#frontends) frontend.dispose();
    this.#frontends.clear();
    for (const context of this.#contextKeys.keys()) context.dispose();
    this.device.destroy();
  }

  #assertUsable(): void {
    if (this.#disposed) {
      throw new Error("WebGpuRuntime has been disposed.");
    }
    if (this.#deviceLostReason !== null) {
      throw new Error(`WebGPU device was lost: ${this.#deviceLostReason}`);
    }
  }

  #newLease(): WebGpuRuntimeLease {
    let released = false;
    return {
      device: this.device,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.#releaseLease();
      },
    };
  }

  #releaseLease(): void {
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      if (this.#disposed) {
        waiter.reject(new Error("WebGpuRuntime has been disposed."));
        this.#releaseLease();
        return;
      }
      if (this.#deviceLostReason !== null) {
        waiter.reject(
          new Error(`WebGPU device was lost: ${this.#deviceLostReason}`),
        );
        this.#releaseLease();
        return;
      }
      waiter.resolve(this.#newLease());
      return;
    }
    this.#activeLeases -= 1;
  }

  #rejectWaiters(reason: Error): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) {
      waiter.reject(reason);
    }
  }

  #planKey(
    planBytes: Uint8Array,
    options: WebGpuLexerContextOptions,
  ): string {
    const parts: string[] = [];
    // Numeric chunks avoid per-byte string concatenation and the slower
    // typed-array iterator while limiting each call to 8192 arguments.
    const codes: number[] = [];
    for (let start = 0; start < planBytes.length; start += 8192) {
      const end = Math.min(start + 8192, planBytes.length);
      codes.length = end - start;
      for (let index = start; index < end; index += 1) {
        codes[index - start] = planBytes[index];
      }
      parts.push(String.fromCharCode(...codes));
    }
    const key = parts.join("");
    if (options.simulateWorkgroupStorageLimit !== undefined) {
      return `${options.simulateWorkgroupStorageLimit}:${key}`;
    }
    return `device:${key}`;
  }
}

/** One compiled plan with a pool of workers and owned output records. */
export class WebGpuLexerContext {
  /** Owner of the shared device. */
  readonly runtime: WebGpuRuntime;
  /** Snapshot of the input plan. Treat as immutable. */
  readonly planBytes: Uint8Array;
  /** Decoded DFA. */
  readonly plan: LexerPlanTables;
  /** Dense transitions by character class. */
  readonly alphabet: AlphabetTables;
  /** Tables shared by GPU workers. */
  readonly packed: PackedTables;
  /** UTF-16 units per chunk. */
  readonly chunkSize: number;

  #workers: WebGpuLexer[] = [];
  #idleWorkers: WebGpuLexer[] = [];
  #workerWaiters: WorkerWaiter[] = [];
  #activeJobs = 0;
  #creatingWorkers = 0;
  #disposed = false;

  private constructor(
    runtime: WebGpuRuntime,
    planBytes: Uint8Array,
    worker: WebGpuLexer,
  ) {
    this.runtime = runtime;
    this.planBytes = planBytes;
    this.plan = worker.plan;
    this.alphabet = worker.alphabet;
    this.packed = worker.packed;
    this.chunkSize = worker.chunkSize;
    this.#workers.push(worker);
    this.#idleWorkers.push(worker);
  }

  /** Create an uncached context. Dispose it before the runtime. */
  static async create(
    runtime: WebGpuRuntime,
    planBytes: Uint8Array,
    options: WebGpuLexerContextOptions,
  ): Promise<WebGpuLexerContext> {
    // Take ownership before the first await. Buffer.slice() can alias.
    const snapshot = new Uint8Array(planBytes);
    const worker = await WebGpuLexer.create(snapshot, {
      runtime,
      simulateWorkgroupStorageLimit: options.simulateWorkgroupStorageLimit,
    });
    return new WebGpuLexerContext(runtime, snapshot, worker);
  }

  /** True after worker cleanup. */
  get isDisposed(): boolean {
    return this.#disposed;
  }

  /**
   * Execute with an independent dynamic-buffer worker. Parallel calls share the
   * immutable plan but never a staging buffer, and are bounded by the runtime.
   */
  async lex(
    units: Uint16Array,
    options: GpuLexerOptions = {},
  ): Promise<GpuLexResult> {
    if (this.#disposed) {
      throw new Error("WebGpuLexerContext has been disposed.");
    }
    if (options.borrowRecords === true) {
      throw new Error(
        "WebGpuLexerContext.lex() returns owned records and does not support borrowRecords. " +
          "Use an explicit WebGpuLexer when a mapped view is required.",
      );
    }
    let worker: WebGpuLexer | undefined;
    this.#activeJobs += 1;
    try {
      worker = await this.#takeWorker();
      return await worker.lex(units, options);
    } finally {
      this.#activeJobs -= 1;
      if (worker !== undefined) {
        this.#returnWorker(worker);
      }
    }
  }

  /** Execute with owned compact GPU pairs for an integrated frontend session. */
  async lexCompact(
    units: Uint16Array,
    options: GpuLexerOptions = {},
  ): Promise<GpuCompactLexResult> {
    if (this.#disposed) {
      throw new Error("WebGpuLexerContext has been disposed.");
    }
    if (options.borrowRecords === true) {
      throw new Error(
        "WebGpuLexerContext.lexCompact() returns owned records and does not support borrowRecords.",
      );
    }
    let worker: WebGpuLexer | undefined;
    this.#activeJobs += 1;
    try {
      worker = await this.#takeWorker();
      return await worker.lexCompact(units, options);
    } finally {
      this.#activeJobs -= 1;
      if (worker !== undefined) {
        this.#returnWorker(worker);
      }
    }
  }

  /** Reserve a worker until its lease is released. */
  async acquireIntegratedLexer(): Promise<WebGpuIntegratedLexerLease> {
    if (this.#disposed) {
      throw new Error("WebGpuLexerContext has been disposed.");
    }
    this.#activeJobs += 1;
    let lexer: WebGpuLexer;
    try {
      lexer = await this.#takeWorker();
    } catch (error) {
      this.#activeJobs -= 1;
      throw error;
    }
    let released = false;
    return {
      lexer,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.#activeJobs -= 1;
        this.#returnWorker(lexer);
      },
    };
  }

  async #takeWorker(): Promise<WebGpuLexer> {
    const worker = this.#idleWorkers.pop();
    if (worker !== undefined) {
      return worker;
    }
    if (
      this.#workers.length + this.#creatingWorkers < this.runtime.maxInFlight
    ) {
      this.#creatingWorkers += 1;
      try {
        return await this.#createWorker();
      } catch (error) {
        let reason: Error;
        if (error instanceof Error) {
          reason = error;
        } else {
          reason = new Error(
            `Unable to create a WebGPU lexer worker: ${String(error)}`,
          );
        }
        const waiters = this.#workerWaiters;
        this.#workerWaiters = [];
        for (const waiter of waiters) {
          waiter.reject(reason);
        }
        throw reason;
      } finally {
        this.#creatingWorkers -= 1;
      }
    }
    return await new Promise<WebGpuLexer>((resolve, reject) => {
      this.#workerWaiters.push({ resolve, reject });
    });
  }

  #returnWorker(worker: WebGpuLexer): void {
    const waiter = this.#workerWaiters.shift();
    if (waiter !== undefined) {
      waiter.resolve(worker);
      return;
    }
    this.#idleWorkers.push(worker);
  }

  async #createWorker(): Promise<WebGpuLexer> {
    const compiled = this.#workers[0];
    if (compiled === undefined) {
      throw new Error("A WebGpuLexerContext must retain its compiled worker.");
    }
    const worker = await WebGpuLexer.createContextWorker(compiled);
    this.#workers.push(worker);
    return worker;
  }

  /** Throw if this context has active or waiting jobs. */
  assertDisposable(): void {
    if (this.#activeJobs > 0) {
      throw new Error(
        `Cannot dispose WebGpuLexerContext while ${this.#activeJobs} lex job(s) are active or waiting.`,
      );
    }
  }

  /** Destroy idle workers and leave the runtime cache. */
  dispose(): void {
    if (this.#disposed) return;
    this.assertDisposable();
    this.#disposed = true;
    for (const worker of this.#workers) {
      worker.destroy();
    }
    this.#workers = [];
    this.#idleWorkers = [];
    this.runtime.releaseContext(this);
  }
}
