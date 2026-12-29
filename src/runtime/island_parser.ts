import { decodeGpuFrontendPlan } from "./webgpu/frontend_plan.ts";
import { islandParserWasmBytes } from "./island_parser_wasm_bytes.ts";

import {
  compileIslandProgram,
  compileStrictIslandParserProgramFromFrontendPlan,
  type IslandSimdProgram,
  SIMD_LANES,
  type StrictIslandParserProgram,
} from "./island_plan.ts";

export type { IslandSimdProgram } from "./island_plan.ts";

let compiledIslandParserModule: Promise<WebAssembly.Module> | undefined;
let synchronousIslandParserModule: WebAssembly.Module | undefined;

interface IslandSimdExports extends WebAssembly.Exports {
  readonly memory: WebAssembly.Memory;
  readonly buffer_base: () => number;
  readonly validate_island_scalar: (
    tokens: number,
    tokenCount: number,
    transitions: number,
    terminalCount: number,
    stateCount: number,
    startState: number,
    acceptingMask: number,
  ) => number;
  readonly validate_island_simd: (
    tokens: number,
    tokenCount: number,
    transitions: number,
    terminalCount: number,
    stateCount: number,
    startState: number,
    acceptingMask: number,
  ) => number;
}

export function compileIslandSimdProgram(
  planBytes: Uint8Array,
  islandId: number,
): IslandSimdProgram {
  const plan = decodeGpuFrontendPlan(planBytes);
  return compileIslandProgram(plan, islandId);
}

export function compileStrictIslandParserProgram(
  planBytes: Uint8Array,
): StrictIslandParserProgram {
  const plan = decodeGpuFrontendPlan(planBytes);
  return compileStrictIslandParserProgramFromFrontendPlan(planBytes, plan);
}

export class IslandValidationSession {
  readonly #program: IslandSimdProgram;
  readonly #exports: IslandSimdExports;
  readonly #transitionsAddress: number;
  readonly #tokensAddress: number;
  readonly #tokenCount: number;

  private constructor(
    program: IslandSimdProgram,
    exports: IslandSimdExports,
    transitionsAddress: number,
    tokensAddress: number,
    tokenCount: number,
  ) {
    this.#program = program;
    this.#exports = exports;
    this.#transitionsAddress = transitionsAddress;
    this.#tokensAddress = tokensAddress;
    this.#tokenCount = tokenCount;
  }

  static async create(
    program: IslandSimdProgram,
    tokens: Uint16Array,
  ): Promise<IslandValidationSession> {
    if (compiledIslandParserModule === undefined) {
      const wasmBytes = islandParserWasmBytes();
      compiledIslandParserModule = WebAssembly.compile(
        wasmBytes.buffer as ArrayBuffer,
      );
    }
    const module = await compiledIslandParserModule;
    return IslandValidationSession.#createWithModule(program, tokens, module);
  }

  static createSync(
    program: IslandSimdProgram,
    tokens: Uint16Array,
  ): IslandValidationSession {
    if (synchronousIslandParserModule === undefined) {
      const wasmBytes = islandParserWasmBytes();
      synchronousIslandParserModule = new WebAssembly.Module(
        wasmBytes.buffer as ArrayBuffer,
      );
    }
    return IslandValidationSession.#createWithModule(
      program,
      tokens,
      synchronousIslandParserModule,
    );
  }

  static #createWithModule(
    program: IslandSimdProgram,
    tokens: Uint16Array,
    module: WebAssembly.Module,
  ): IslandValidationSession {
    const instance = new WebAssembly.Instance(module);
    const exports = instance.exports as IslandSimdExports;
    const transitionsAddress = Math.ceil(
      exports.buffer_base() / SIMD_LANES,
    ) * SIMD_LANES;
    const tokensAddress = Math.ceil(
      (transitionsAddress + program.transitions.byteLength) /
        Uint16Array.BYTES_PER_ELEMENT,
    ) * Uint16Array.BYTES_PER_ELEMENT;
    const requiredBytes = tokensAddress + tokens.byteLength;
    if (requiredBytes > exports.memory.buffer.byteLength) {
      const missingBytes = requiredBytes - exports.memory.buffer.byteLength;
      exports.memory.grow(Math.ceil(missingBytes / 65_536));
    }
    const memory = new Uint8Array(exports.memory.buffer);
    memory.set(program.transitions, transitionsAddress);
    memory.set(
      new Uint8Array(tokens.buffer, tokens.byteOffset, tokens.byteLength),
      tokensAddress,
    );
    return new IslandValidationSession(
      program,
      exports,
      transitionsAddress,
      tokensAddress,
      tokens.length,
    );
  }

  validateScalar(): boolean {
    return this.#validate(this.#exports.validate_island_scalar);
  }

  validateSimd(): boolean {
    return this.#validate(this.#exports.validate_island_simd);
  }

  validateScalarRange(start: number, count: number): boolean {
    return this.#validateRange(
      this.#exports.validate_island_scalar,
      start,
      count,
    );
  }

  validateSimdRange(start: number, count: number): boolean {
    return this.#validateRange(
      this.#exports.validate_island_simd,
      start,
      count,
    );
  }

  #validate(validate: IslandSimdExports["validate_island_scalar"]): boolean {
    return this.#validateRange(validate, 0, this.#tokenCount);
  }

  #validateRange(
    validate: IslandSimdExports["validate_island_scalar"],
    start: number,
    count: number,
  ): boolean {
    if (!Number.isSafeInteger(start) || start < 0) {
      throw new Error(`Island validation start ${start} must be non-negative.`);
    }
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Island validation count ${count} must be non-negative.`);
    }
    if (start + count > this.#tokenCount) {
      throw new Error(
        `Island validation range [${start}, ${
          start + count
        }) exceeds ${this.#tokenCount} tokens.`,
      );
    }
    const result = validate(
      this.#tokensAddress + start * Uint16Array.BYTES_PER_ELEMENT,
      count,
      this.#transitionsAddress,
      this.#program.terminalCount,
      this.#program.stateCount,
      this.#program.startState,
      this.#program.acceptingMask,
    );
    if (result < 0) {
      throw new Error(`Rust island validator failed with status ${result}.`);
    }
    return result === 1;
  }
}
