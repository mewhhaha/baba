import {
  COMPACT_PLAN_VERSION,
  PARSER_PLAN_RUNTIME_METADATA_VERSION,
} from "../targets/runtime/parser_plan_contract.ts";

const MAGIC = new Uint8Array([66, 65, 66, 65, 95, 80, 76, 65, 78, 0]);
const TEXT_ENCODER = new TextEncoder();
// These are length-prefixed values. A leading U+FEFF is part of the string.
const TEXT_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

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
    if (length < 0x80) {
      this.ensure(length + 1);
      const base = this.length;
      const buffer = this.buffer;
      let index = 0;
      for (; index < length; index++) {
        const unit = value.charCodeAt(index);
        if (unit >= 0x80) break;
        buffer[base + index + 1] = unit;
      }
      if (index === length) {
        buffer[base] = length;
        this.length += length + 1;
        return;
      }
    }
    const encoded = TEXT_ENCODER.encode(value);
    this.varUint(encoded.length);
    this.bytes(encoded);
  }
}

/** Reserve an optional prefix so the combined plan needs only one final allocation. */
export function encodeCompactPlanBinary(
  value: unknown,
  prefixBytes = 0,
): Uint8Array {
  // Intern keys and values in wire order while emitting the payload.
  const strings = new Map<string, number>();
  const payload = new ByteWriter(1024);
  writeValue(payload, value as CompactValue, strings);
  const header = new ByteWriter(Math.max(256, strings.size * 16 + 32));
  header.bytes(MAGIC);
  header.u16(COMPACT_PLAN_VERSION);
  header.varUint(strings.size);
  for (const text of strings.keys()) header.utf8String(text);
  header.varUint(payload.length);
  const output = new Uint8Array(prefixBytes + header.length + payload.length);
  output.set(header.buffer.subarray(0, header.length), prefixBytes);
  output.set(
    payload.buffer.subarray(0, payload.length),
    prefixBytes + header.length,
  );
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
  if (stringCount > bytes.length - reader.offset) {
    throw new Error("Unexpected end of compact plan.");
  }
  reader.readStrings(stringCount);
  const payloadLength = reader.varUint();
  const payloadEnd = reader.offset + payloadLength;
  const value = readValue(reader, excludedKey, selectedKey);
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
): number {
  const existing = stringIds.get(value);
  if (existing !== undefined) return existing;
  const id = stringIds.size;
  stringIds.set(value, id);
  return id;
}

function writeValue(
  writer: ByteWriter,
  value: CompactValue,
  stringIds: Map<string, number>,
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
    writer.varUint(internString(value, stringIds));
  } else if (Array.isArray(value)) {
    writer.u8(5);
    writer.varUint(value.length);
    let index = 0;
    // Large transition arrays are predominantly one- and two-byte zigzags.
    // Encode the integer prefix directly, then resume generic value encoding.
    if (value.length >= 16 && typeof value[0] === "number") {
      writer.ensure(value.length * 3);
      const buffer = writer.buffer;
      let offset = writer.length;
      for (; index < value.length; index++) {
        const item = value[index];
        if (!Number.isInteger(item) || item < -8192 || item >= 8192) break;
        const raw = (item << 1) ^ (item >> 31);
        buffer[offset++] = 3;
        if (raw >= 128) {
          buffer[offset++] = raw | 128;
          buffer[offset++] = raw >>> 7;
        } else {
          buffer[offset++] = raw;
        }
      }
      writer.length = offset;
    }
    for (; index < value.length; index++) {
      writeValue(writer, value[index], stringIds);
    }
  } else {
    const record = value as Record<string, CompactValue>;
    const keys = Object.keys(record);
    writer.u8(6);
    writer.varUint(keys.length);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      writer.varUint(internString(key, stringIds));
      writeValue(writer, record[key], stringIds);
    }
  }
}

function readValue(
  reader: Reader,
  excludedKey?: string,
  selectedKey?: string,
): CompactValue {
  const tag = reader.u8();
  if (tag === 0) return null;
  if (tag === 1) return false;
  if (tag === 2) return true;
  if (tag === 3) return readZigZag(reader);
  if (tag === 4) return reader.string();
  if (tag === 5) {
    const length = reader.varUint();
    if (length > reader.source.length - reader.offset) {
      throw new Error("Unexpected end of compact plan.");
    }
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
      values[index] = readValue(reader);
      offset = reader.offset;
    }
    reader.offset = offset;
    return values;
  }
  if (tag === 6) {
    const length = reader.varUint();
    const value: Record<string, CompactValue> = {};
    for (let index = 0; index < length; index += 1) {
      const key = reader.string();
      if (
        key === excludedKey ||
        (selectedKey !== undefined && key !== selectedKey)
      ) {
        skipValue(reader);
      } else if (key === "__proto__") {
        Object.defineProperty(value, key, {
          value: readValue(reader),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        value[key] = readValue(reader);
      }
    }
    return value;
  }
  throw new Error(`Unknown compact plan value tag ${tag}.`);
}

// Positive counts are pending array elements, negative counts are object
// fields. Nesting of the same kind needs no stack entry. Validate every tag,
// varint and reference even when omitting an entire subtree.
function skipValue(reader: Reader): void {
  const stack: number[] = [];
  let remaining = 1;
  const source = reader.source;
  const length = source.length;
  const count = reader.strings.length;
  let offset = reader.offset;
  const view = reader.view;
  while (true) {
    if (remaining === 0) {
      const parent = stack.pop();
      if (parent === undefined) break;
      remaining = parent;
    }
    if (remaining < 0) {
      let key = source[offset];
      if (key < 128) offset++;
      else if (source[offset + 1] < 128) {
        key = (key & 127) | (source[offset + 1] << 7);
        offset += 2;
      } else {
        reader.offset = offset;
        key = reader.varUint();
        offset = reader.offset;
      }
      if (key >= count) throw new Error(`Invalid string id ${key}.`);
      remaining++;
    } else {
      // Two tagged one-byte integers per word. Require both tags to be 3
      // and both continuation bits to be clear. Resume after wider integers.
      while (
        remaining >= 4 && offset + 8 <= length &&
        (view.getUint32(offset, true) & 0x80ff80ff) === 0x00030003 &&
        (view.getUint32(offset + 4, true) & 0x80ff80ff) === 0x00030003
      ) {
        remaining -= 4;
        offset += 8;
      }
      if (!remaining) continue;
      remaining--;
    }
    if (offset >= length) throw new Error("Unexpected end of compact plan.");
    const tag = source[offset++];
    if (tag <= 2) continue;
    if (tag > 6) throw new Error(`Unknown compact plan value tag ${tag}.`);
    let arg = source[offset];
    if (arg < 128) offset++;
    else if (source[offset + 1] < 128) {
      arg = (arg & 127) | (source[offset + 1] << 7);
      offset += 2;
    } else {
      reader.offset = offset;
      arg = reader.varUint();
      offset = reader.offset;
    }
    if (tag === 3) continue;
    if (tag === 4) {
      if (arg >= count) throw new Error(`Invalid string id ${arg}.`);
      continue;
    }
    if (tag === 6) arg = -arg;
    if (remaining * arg < 0) {
      stack.push(remaining);
      remaining = 0;
    }
    remaining += arg;
  }
  reader.offset = offset;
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

  readonly view: DataView;
  strings: string[] = [];

  constructor(readonly source: Uint8Array) {
    this.view = new DataView(source.buffer, source.byteOffset, source.length);
  }

  readStrings(count: number): void {
    const source = this.source;
    const strings = new Array<string>(count);
    this.strings = strings;
    const start = this.offset;
    // Most tables contain short ASCII identifiers. Decode the whole table in
    // one call and use its single-byte length prefixes as string boundaries.
    let end = start;
    let index = 0;
    for (; index < count; index++) {
      if (end >= source.length || source[end] >= 128) break;
      end += source[end] + 1;
    }
    if (index === count && end <= source.length) {
      const table = TEXT_DECODER.decode(source.subarray(start, end));
      if (table.length === end - start) {
        let cursor = 0;
        for (let id = 0; id < count; id++) {
          const length = source[start + cursor++];
          strings[id] = table.slice(cursor, cursor + length);
          cursor += length;
        }
        this.offset = end;
        return;
      }
    }
    for (let id = 0; id < count; id++) {
      const length = this.varUint();
      const start = this.offset;
      this.offset += length;
      if (this.offset > source.length) {
        throw new Error("Unexpected end of compact plan.");
      }
      strings[id] = TEXT_DECODER.decode(source.subarray(start, this.offset));
    }
  }

  string(): string {
    const id = this.varUint();
    const text = this.strings[id];
    if (text === undefined) throw new Error(`Invalid string id ${id}.`);
    return text;
  }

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

  varUint(): number {
    const offset = this.offset;
    const first = this.source[offset];
    if (first < 128) {
      this.offset = offset + 1;
      return first;
    }
    const second = this.source[offset + 1];
    if (second < 128) {
      this.offset = offset + 2;
      return (first & 127) | (second << 7);
    }
    return this.longVarUint();
  }

  longVarUint(): number {
    let value = 0;
    for (let factor = 1; factor <= Number.MAX_SAFE_INTEGER; factor *= 128) {
      const byte = this.u8();
      value += (byte & 127) * factor;
      if (byte < 128) {
        if (Number.isSafeInteger(value)) return value;
        break;
      }
    }
    throw new RangeError("Compact plan integer is too large.");
  }
}
