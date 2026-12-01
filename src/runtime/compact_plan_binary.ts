import {
  COMPACT_PLAN_VERSION,
  PARSER_PLAN_RUNTIME_METADATA_VERSION,
} from "../targets/runtime/parser_plan_contract.ts";

const MAGIC = new Uint8Array([66, 65, 66, 65, 95, 80, 76, 65, 78, 0]);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

type CompactValue =
  | null
  | undefined
  | boolean
  | number
  | string
  | readonly CompactValue[]
  | { readonly [key: string]: CompactValue };

export interface CompactPlanBinaryInfo {
  readonly format: "baba-compact-plan";
  readonly version: typeof COMPACT_PLAN_VERSION;
  readonly stringCount: number;
  readonly bytes: number;
  readonly jsonBytes: number;
  readonly rootKind: string;
  readonly metadata?: {
    readonly runtimeMetadataVersion?: number;
    readonly parserPlanVersion?: number;
    readonly runtimeImplementationHash?: string;
  };
}

class ByteWriter {
  buffer: Uint8Array;
  length = 0;

  constructor(initialCapacity: number) {
    this.buffer = new Uint8Array(initialCapacity);
  }

  ensure(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) {
      return;
    }
    let nextCapacity = this.buffer.length * 2;
    while (nextCapacity < needed) {
      nextCapacity *= 2;
    }
    const next = new Uint8Array(nextCapacity);
    next.set(this.buffer.subarray(0, this.length), 0);
    this.buffer = next;
  }

  u8(value: number): void {
    if (this.length >= this.buffer.length) {
      this.ensure(1);
    }
    this.buffer[this.length] = value;
    this.length += 1;
  }

  u16(value: number): void {
    this.ensure(2);
    this.buffer[this.length] = value & 0xff;
    this.buffer[this.length + 1] = (value >>> 8) & 0xff;
    this.length += 2;
  }

  bytes(values: Uint8Array): void {
    this.ensure(values.length);
    this.buffer.set(values, this.length);
    this.length += values.length;
  }

  varUint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("Expected non-negative safe integer.");
    }
    if (value < 0x80) {
      this.u8(value);
      return;
    }
    this.ensure(8);
    let current = value;
    const buffer = this.buffer;
    let offset = this.length;
    while (current >= 0x80) {
      buffer[offset] = (current & 0x7f) | 0x80;
      offset += 1;
      current = Math.floor(current / 0x80);
    }
    buffer[offset] = current;
    this.length = offset + 1;
  }

  zigZag(value: number): void {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError("Expected safe integer.");
    }
    if (value >= 0) {
      this.varUint(value * 2);
      return;
    }
    this.varUint(-value * 2 - 1);
  }

  utf8String(value: string): void {
    const length = value.length;
    let ascii = true;
    for (let index = 0; index < length; index += 1) {
      if (value.charCodeAt(index) >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      this.varUint(length);
      this.ensure(length);
      const buffer = this.buffer;
      const base = this.length;
      for (let index = 0; index < length; index += 1) {
        buffer[base + index] = value.charCodeAt(index);
      }
      this.length = base + length;
      return;
    }
    const encoded = TEXT_ENCODER.encode(value);
    this.varUint(encoded.length);
    this.bytes(encoded);
  }
}

export function encodeCompactPlanBinary(value: unknown): Uint8Array {
  const compact = value as CompactValue;
  const strings: string[] = [];
  const stringIds = new Map<string, number>();
  collectStrings(compact, stringIds, strings);
  const payload = new ByteWriter(1024);
  writeValue(payload, compact, stringIds);
  const header = new ByteWriter(Math.max(256, strings.length * 16 + 32));
  header.bytes(MAGIC);
  header.u16(COMPACT_PLAN_VERSION);
  header.varUint(strings.length);
  for (let index = 0; index < strings.length; index += 1) {
    header.utf8String(strings[index]);
  }
  header.varUint(payload.length);
  const output = new Uint8Array(header.length + payload.length);
  output.set(header.buffer.subarray(0, header.length), 0);
  output.set(payload.buffer.subarray(0, payload.length), header.length);
  return output;
}

export function decodeCompactPlanBinary(bytes: Uint8Array): unknown {
  return decodeCompactPlanBinaryFiltered(bytes, undefined, undefined);
}

export function decodeCompactPlanBinaryExcludingKey(
  bytes: Uint8Array,
  excludedKey: string,
): unknown {
  return decodeCompactPlanBinaryFiltered(bytes, excludedKey, undefined);
}

export function decodeCompactPlanBinarySelectingKey(
  bytes: Uint8Array,
  selectedKey: string,
): unknown {
  return decodeCompactPlanBinaryFiltered(bytes, undefined, selectedKey);
}

function decodeCompactPlanBinaryFiltered(
  bytes: Uint8Array,
  excludedKey: string | undefined,
  selectedKey: string | undefined,
): unknown {
  const reader = new Reader(bytes);
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (reader.u8() !== MAGIC[index]) {
      throw new Error("Invalid compact plan magic.");
    }
  }
  const version = reader.u16();
  if (version !== COMPACT_PLAN_VERSION) {
    throw new Error(`Unsupported compact plan version ${version}.`);
  }
  const stringCount = reader.varUint();
  const strings = new Array<string>(stringCount);
  for (let index = 0; index < stringCount; index += 1) {
    const length = reader.varUint();
    strings[index] = reader.utf8String(length);
  }
  const payloadLength = reader.varUint();
  const payloadEnd = reader.offset + payloadLength;
  let value: CompactValue;
  if (excludedKey === undefined && selectedKey === undefined) {
    value = readValue(reader, strings);
  } else {
    value = readRootFilteredValue(reader, strings, excludedKey, selectedKey);
  }
  if (reader.offset !== payloadEnd) {
    throw new Error("Compact plan payload has trailing bytes.");
  }
  if (reader.offset !== bytes.length) {
    throw new Error("Compact plan file has trailing bytes.");
  }
  return value;
}

export function inspectCompactPlanBinary(
  bytes: Uint8Array,
): CompactPlanBinaryInfo {
  const value = decodeCompactPlanBinary(bytes);
  const strings = new Set<string>();
  collectStringSet(value, strings);
  const metadata = compactMetadata(value);
  let rootKind: string = typeof value;
  if (Array.isArray(value)) {
    rootKind = "array";
  }
  const baseInfo: CompactPlanBinaryInfo = {
    format: "baba-compact-plan",
    version: COMPACT_PLAN_VERSION,
    stringCount: strings.size,
    bytes: bytes.length,
    jsonBytes: TEXT_ENCODER.encode(JSON.stringify(value)).length,
    rootKind,
  };
  if (metadata !== undefined) {
    return { ...baseInfo, metadata };
  }
  return baseInfo;
}

function compactMetadata(value: unknown): CompactPlanBinaryInfo["metadata"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const meta = (value as { m?: unknown }).m;
  if (Array.isArray(meta)) {
    if (meta[0] === PARSER_PLAN_RUNTIME_METADATA_VERSION) {
      const metadata: {
        runtimeMetadataVersion: number;
        parserPlanVersion?: number;
        runtimeImplementationHash?: string;
      } = {
        runtimeMetadataVersion: PARSER_PLAN_RUNTIME_METADATA_VERSION,
      };
      if (typeof meta[2] === "number") {
        metadata.parserPlanVersion = meta[2];
      }
      if (typeof meta[7] === "string") {
        metadata.runtimeImplementationHash = meta[7];
      }
      return metadata;
    }
  }
}

function collectStrings(
  value: CompactValue,
  stringIds: Map<string, number>,
  strings: string[],
): void {
  if (typeof value === "string") {
    internString(value, stringIds, strings);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectStrings(value[index], stringIds, strings);
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, CompactValue>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    internString(key, stringIds, strings);
    collectStrings(record[key], stringIds, strings);
  }
}

function collectStringSet(value: unknown, strings: Set<string>): void {
  if (typeof value === "string") {
    strings.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      collectStringSet(value[index], strings);
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    strings.add(key);
    collectStringSet(record[key], strings);
  }
}

function internString(
  value: string,
  stringIds: Map<string, number>,
  strings: string[],
): number {
  const existing = stringIds.get(value);
  if (existing !== undefined) return existing;
  const id = strings.length;
  stringIds.set(value, id);
  strings.push(value);
  return id;
}

function writeValue(
  writer: ByteWriter,
  value: CompactValue,
  stringIds: ReadonlyMap<string, number>,
): void {
  if (value === null || value === undefined) {
    writer.u8(0);
  } else if (value === false) {
    writer.u8(1);
  } else if (value === true) {
    writer.u8(2);
  } else if (typeof value === "number") {
    writer.u8(3);
    writer.zigZag(value);
  } else if (typeof value === "string") {
    writer.u8(4);
    writer.varUint(requiredStringId(stringIds, value));
  } else if (Array.isArray(value)) {
    writer.u8(5);
    writer.varUint(value.length);
    for (let index = 0; index < value.length; index += 1) {
      writeValue(writer, value[index], stringIds);
    }
  } else {
    const record = value as Record<string, CompactValue>;
    const keys = Object.keys(record);
    writer.u8(6);
    writer.varUint(keys.length);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      writer.varUint(requiredStringId(stringIds, key));
      writeValue(writer, record[key], stringIds);
    }
  }
}

function readRootFilteredValue(
  reader: Reader,
  strings: readonly string[],
  excludedKey: string | undefined,
  selectedKey: string | undefined,
): CompactValue {
  const tag = reader.u8();
  if (tag !== 6) {
    return readValueWithTag(tag, reader, strings);
  }
  const length = reader.varUint();
  const value: Record<string, CompactValue> = {};
  const stringCount = strings.length;
  for (let index = 0; index < length; index += 1) {
    const key = requiredString(strings, reader.varUint());
    if (
      (excludedKey !== undefined && key === excludedKey) ||
      (selectedKey !== undefined && key !== selectedKey)
    ) {
      skipValue(reader, stringCount);
      continue;
    }
    value[key] = readValue(reader, strings);
  }
  return value;
}

function readValue(reader: Reader, strings: readonly string[]): CompactValue {
  return readValueWithTag(reader.u8(), reader, strings);
}

function readValueWithTag(
  tag: number,
  reader: Reader,
  strings: readonly string[],
): CompactValue {
  if (tag === 0) return null;
  if (tag === 1) return false;
  if (tag === 2) return true;
  if (tag === 3) return readZigZag(reader);
  if (tag === 4) return requiredString(strings, reader.varUint());
  if (tag === 5) {
    const length = reader.varUint();
    const values = new Array<CompactValue>(length);
    const source = reader.source;
    const sourceLength = source.length;
    let offset = reader.offset;
    for (let index = 0; index < length; index += 1) {
      if (offset + 2 <= sourceLength && source[offset] === 3) {
        const first = source[offset + 1];
        if (first < 0x80) {
          offset += 2;
          values[index] = (first >>> 1) ^ -(first & 1);
          continue;
        }
        if (offset + 3 <= sourceLength) {
          const second = source[offset + 2];
          if (second < 0x80) {
            offset += 3;
            const raw = (first & 0x7f) | (second << 7);
            values[index] = (raw >>> 1) ^ -(raw & 1);
            continue;
          }
        }
      }
      reader.offset = offset;
      values[index] = readValue(reader, strings);
      offset = reader.offset;
    }
    reader.offset = offset;
    return values;
  }
  if (tag === 6) {
    const length = reader.varUint();
    const value: Record<string, CompactValue> = {};
    for (let index = 0; index < length; index += 1) {
      const key = requiredString(strings, reader.varUint());
      value[key] = readValue(reader, strings);
    }
    return value;
  }
  throw new Error(`Unknown compact plan value tag ${tag}.`);
}

// Reusable tiny stack for iterative skipValue (no allocation per skipped plan).
let skipStackCounts = new Int32Array(64);
let skipStackModes = new Uint8Array(64);

function skipValue(reader: Reader, stringCount: number): void {
  const source = reader.source;
  const sourceLength = source.length;
  let offset = reader.offset;
  // Fully iterative stack over both arrays (mode 0) and objects (mode 1):
  // zero JS recursion, zero reader.offset ping-pong, while still validating
  // every wire tag, varint, and string table index.
  let remaining = 1;
  let mode = 0;
  let depth = 0;

  while (true) {
    if (remaining === 0) {
      if (depth === 0) {
        break;
      }
      depth -= 1;
      remaining = skipStackCounts[depth];
      mode = skipStackModes[depth];
      continue;
    }

    if (mode === 0) {
      // Dense transition arrays are long runs of 1-byte and 2-byte zigzag ints.
      while (
        remaining >= 4 &&
        offset + 8 <= sourceLength &&
        source[offset] === 3 &&
        source[offset + 1] < 0x80 &&
        source[offset + 2] === 3 &&
        source[offset + 3] < 0x80 &&
        source[offset + 4] === 3 &&
        source[offset + 5] < 0x80 &&
        source[offset + 6] === 3 &&
        source[offset + 7] < 0x80
      ) {
        offset += 8;
        remaining -= 4;
      }
      while (
        remaining > 0 &&
        offset + 2 <= sourceLength &&
        source[offset] === 3
      ) {
        const b1 = source[offset + 1];
        if (b1 < 0x80) {
          offset += 2;
          remaining -= 1;
        } else if (offset + 3 <= sourceLength && source[offset + 2] < 0x80) {
          offset += 3;
          remaining -= 1;
        } else {
          break;
        }
      }
      if (remaining === 0) {
        continue;
      }
      remaining -= 1;
    } else {
      // Fast-skip consecutive primitive object fields (1- or 2-byte key + primitive value).
      while (remaining > 0 && offset + 3 <= sourceLength) {
        let nextOff = offset;
        const key0 = source[nextOff];
        nextOff += 1;
        let keyId: number;
        if (key0 < 0x80) {
          keyId = key0;
        } else {
          const key1 = source[nextOff];
          if (key1 >= 0x80) {
            break;
          }
          nextOff += 1;
          keyId = (key0 & 0x7f) | (key1 << 7);
        }
        if (keyId >= stringCount || nextOff >= sourceLength) {
          break;
        }
        const valTag = source[nextOff];
        nextOff += 1;
        if (valTag === 3) {
          if (nextOff >= sourceLength) {
            break;
          }
          const v0 = source[nextOff];
          if (v0 < 0x80) {
            offset = nextOff + 1;
            remaining -= 1;
            continue;
          }
          if (nextOff + 1 < sourceLength && source[nextOff + 1] < 0x80) {
            offset = nextOff + 2;
            remaining -= 1;
            continue;
          }
          break;
        }
        if (valTag === 4) {
          if (nextOff >= sourceLength) {
            break;
          }
          const s0 = source[nextOff];
          if (s0 < 0x80) {
            if (s0 < stringCount) {
              offset = nextOff + 1;
              remaining -= 1;
              continue;
            }
            break;
          }
          if (nextOff + 1 < sourceLength) {
            const s1 = source[nextOff + 1];
            if (s1 < 0x80 && ((s0 & 0x7f) | (s1 << 7)) < stringCount) {
              offset = nextOff + 2;
              remaining -= 1;
              continue;
            }
          }
          break;
        }
        if (valTag <= 2) {
          offset = nextOff;
          remaining -= 1;
          continue;
        }
        break;
      }
      if (remaining === 0) {
        continue;
      }
      // mode === 1: object entry -> read string key id, then fall through to its value.
      remaining -= 1;
      if (offset >= sourceLength) {
        throw new Error("Unexpected end of compact plan.");
      }
      const keyFirst = source[offset];
      offset += 1;
      let keyId: number;
      if (keyFirst < 0x80) {
        keyId = keyFirst;
      } else if (offset < sourceLength && source[offset] < 0x80) {
        keyId = (keyFirst & 0x7f) | (source[offset] << 7);
        offset += 1;
      } else {
        reader.offset = offset - 1;
        keyId = reader.varUint();
        offset = reader.offset;
      }
      if (keyId >= stringCount) {
        throw new Error(`Invalid string id ${keyId}.`);
      }
    }

    if (offset >= sourceLength) {
      throw new Error("Unexpected end of compact plan.");
    }
    const tag = source[offset];
    offset += 1;
    if (tag === 3) {
      if (offset >= sourceLength) {
        throw new Error("Unexpected end of compact plan.");
      }
      const first = source[offset];
      offset += 1;
      if (first >= 0x80) {
        if (offset < sourceLength && source[offset] < 0x80) {
          offset += 1;
        } else {
          offset = skipVarUintContinuation(source, offset, sourceLength);
        }
      }
      continue;
    }
    if (tag <= 2) {
      continue;
    }
    if (tag === 4) {
      if (offset >= sourceLength) {
        throw new Error("Unexpected end of compact plan.");
      }
      const first = source[offset];
      if (first < 0x80) {
        offset += 1;
        if (first >= stringCount) {
          throw new Error(`Invalid string id ${first}.`);
        }
        continue;
      }
      if (offset + 1 < sourceLength && source[offset + 1] < 0x80) {
        const stringId = (first & 0x7f) | (source[offset + 1] << 7);
        offset += 2;
        if (stringId >= stringCount) {
          throw new Error(`Invalid string id ${stringId}.`);
        }
        continue;
      }
      reader.offset = offset;
      const stringId = reader.varUint();
      if (stringId >= stringCount) {
        throw new Error(`Invalid string id ${stringId}.`);
      }
      offset = reader.offset;
      continue;
    }
    if (tag === 5) {
      if (offset >= sourceLength) {
        throw new Error("Unexpected end of compact plan.");
      }
      const first = source[offset];
      let length: number;
      if (first < 0x80) {
        offset += 1;
        length = first;
      } else {
        reader.offset = offset;
        length = reader.varUint();
        offset = reader.offset;
      }
      if (length === 0) {
        continue;
      }
      if (mode === 0) {
        remaining += length;
      } else {
        if (remaining > 0) {
          if (depth >= skipStackCounts.length) {
            const nextCounts = new Int32Array(skipStackCounts.length * 2);
            nextCounts.set(skipStackCounts, 0);
            skipStackCounts = nextCounts;
            const nextModes = new Uint8Array(skipStackModes.length * 2);
            nextModes.set(skipStackModes, 0);
            skipStackModes = nextModes;
          }
          skipStackCounts[depth] = remaining;
          skipStackModes[depth] = 1;
          depth += 1;
        }
        remaining = length;
        mode = 0;
      }
      continue;
    }
    if (tag === 6) {
      if (offset >= sourceLength) {
        throw new Error("Unexpected end of compact plan.");
      }
      const first = source[offset];
      let length: number;
      if (first < 0x80) {
        offset += 1;
        length = first;
      } else {
        reader.offset = offset;
        length = reader.varUint();
        offset = reader.offset;
      }
      if (length === 0) {
        continue;
      }
      if (mode === 1) {
        remaining += length;
      } else {
        if (remaining > 0) {
          if (depth >= skipStackCounts.length) {
            const nextCounts = new Int32Array(skipStackCounts.length * 2);
            nextCounts.set(skipStackCounts, 0);
            skipStackCounts = nextCounts;
            const nextModes = new Uint8Array(skipStackModes.length * 2);
            nextModes.set(skipStackModes, 0);
            skipStackModes = nextModes;
          }
          skipStackCounts[depth] = remaining;
          skipStackModes[depth] = 0;
          depth += 1;
        }
        remaining = length;
        mode = 1;
      }
      continue;
    }
    throw new Error(`Unknown compact plan value tag ${tag}.`);
  }
  reader.offset = offset;
}

function skipVarUintContinuation(
  source: Uint8Array,
  offset: number,
  sourceLength: number,
): number {
  let factor = 0x80;
  while (true) {
    if (offset >= sourceLength) {
      throw new Error("Unexpected end of compact plan.");
    }
    const byte = source[offset];
    offset += 1;
    if ((byte & 0x80) === 0) {
      return offset;
    }
    factor *= 0x80;
    if (factor > Number.MAX_SAFE_INTEGER) {
      throw new RangeError("Compact plan integer is too large.");
    }
  }
}

function requiredStringId(
  stringIds: ReadonlyMap<string, number>,
  value: string,
): number {
  const id = stringIds.get(value);
  if (id === undefined) throw new Error(`Missing string table entry ${value}.`);
  return id;
}

function requiredString(strings: readonly string[], id: number): string {
  const value = strings[id];
  if (value === undefined) throw new Error(`Invalid string id ${id}.`);
  return value;
}

function readZigZag(reader: Reader): number {
  const value = reader.varUint();
  if (value < 0x100000000) {
    return (value >>> 1) ^ -(value & 1);
  }
  if (value % 2 === 0) {
    return value / 2;
  }
  return -(value + 1) / 2;
}

class Reader {
  offset = 0;

  constructor(readonly source: Uint8Array) {}

  u8(): number {
    if (this.offset >= this.source.length) {
      throw new Error("Unexpected end of compact plan.");
    }
    const value = this.source[this.offset];
    this.offset += 1;
    return value;
  }

  u16(): number {
    if (this.offset + 2 > this.source.length) {
      throw new Error("Unexpected end of compact plan.");
    }
    const low = this.source[this.offset];
    const high = this.source[this.offset + 1];
    this.offset += 2;
    return low | (high << 8);
  }

  utf8String(length: number): string {
    const start = this.offset;
    const end = start + length;
    if (end > this.source.length) {
      throw new Error("Unexpected end of compact plan.");
    }
    this.offset = end;
    if (length === 0) {
      return "";
    }
    const source = this.source;
    if (length <= 64) {
      let ascii = true;
      for (let index = start; index < end; index += 1) {
        if (source[index] >= 0x80) {
          ascii = false;
          break;
        }
      }
      if (ascii) {
        let result = "";
        for (let index = start; index < end; index += 1) {
          result += String.fromCharCode(source[index]);
        }
        return result;
      }
    }
    return TEXT_DECODER.decode(source.subarray(start, end));
  }

  varUint(): number {
    const source = this.source;
    let offset = this.offset;
    const length = source.length;
    if (offset >= length) {
      throw new Error("Unexpected end of compact plan.");
    }
    const first = source[offset];
    offset += 1;
    if (first < 0x80) {
      this.offset = offset;
      return first;
    }
    let value = first & 0x7f;
    let factor = 0x80;
    while (true) {
      if (offset >= length) {
        throw new Error("Unexpected end of compact plan.");
      }
      const byte = source[offset];
      offset += 1;
      value += (byte & 0x7f) * factor;
      if ((byte & 0x80) === 0) {
        this.offset = offset;
        return value;
      }
      factor *= 0x80;
      if (factor > Number.MAX_SAFE_INTEGER) {
        throw new RangeError("Compact plan integer is too large.");
      }
    }
  }
}
