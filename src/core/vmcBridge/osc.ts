import type {
  DecodeOscOptions,
  OscArg,
  OscMessage,
  OscPacket,
  SafeVmcOscDecodeResult,
} from "./types.ts";

const OSC_IMMEDIATE_TIMETAG = 1n;

/** Hardened VMC OSC protocol limits (`EM-8`). */
export const MAX_OSC_PACKET_BYTES = 4096 as const;
export const MAX_OSC_BUNDLE_DEPTH = 2 as const;
export const MAX_OSC_BUNDLE_ITEMS = 64 as const;
export const MAX_OSC_STRING_BYTES = 256 as const;
export const MAX_OSC_ARGS_PER_MESSAGE = 16 as const;

/** Strictly allowlisted `/VMC/Ext/*` OSC address patterns and expected argument tags (`EM-8`). */
export const VMC_EXT_ADDRESS_ALLOWLIST: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "/VMC/Ext/Bone/Pos": ["sfffffff"],
  "/VMC/Ext/Root/Pos": ["sfffffff"],
  "/VMC/Ext/Blend/Val": ["sf"],
  "/VMC/Ext/Blend/Apply": [""],
  "/VMC/Ext/T": ["f"],
  "/VMC/Ext/OK": ["i", "iii"],
  "/VMC/Ext/Hmd/Pos": ["sfffffff"],
  "/VMC/Ext/Con/Pos": ["sfffffff"],
  "/VMC/Ext/Tra/Pos": ["sfffffff"],
  "/VMC/Ext/Cam": ["sffffffff"],
});

const VMC_SAFE_IDENTIFIER_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const VMC_FORBIDDEN_IDENTIFIERS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

// =========================================================================
// Pure-TS OSC 1.0 Encoder & Decoder (Zero External Dependencies)
// =========================================================================

/** Encodes a null-terminated, 4-byte aligned OSC 1.0 string. */
export function encodeOscString(value: string): Buffer {
  if (value.includes("\0")) {
    throw new Error("OSC string must not contain embedded NUL bytes.");
  }
  const utf8 = Buffer.from(value, "utf8");
  const paddedLen = (utf8.byteLength + 4) & ~3;
  const out = Buffer.alloc(paddedLen); // zero-filled
  utf8.copy(out, 0);
  return out;
}

/** Encodes a single OSC 1.0 message (`address`, `,typeTags`, big-endian arguments). */
export function encodeOscMessage(address: string, args: readonly OscArg[] = []): Buffer {
  if (!address.startsWith("/") || address.includes("\0")) {
    throw new Error(`Invalid OSC address "${address}": must start with "/" and contain no NUL.`);
  }
  let typeTag = ",";
  const argBuffers: Buffer[] = [];

  for (const arg of args) {
    switch (arg.type) {
      case "s": {
        typeTag += "s";
        argBuffers.push(encodeOscString(arg.value));
        break;
      }
      case "f": {
        typeTag += "f";
        const buf = Buffer.allocUnsafe(4);
        buf.writeFloatBE(Number.isFinite(arg.value) ? arg.value : 0, 0);
        argBuffers.push(buf);
        break;
      }
      case "i": {
        typeTag += "i";
        const buf = Buffer.allocUnsafe(4);
        const clamped = Number.isFinite(arg.value)
          ? Math.max(-2147483648, Math.min(2147483647, Math.trunc(arg.value)))
          : 0;
        buf.writeInt32BE(clamped, 0);
        argBuffers.push(buf);
        break;
      }
      case "b": {
        typeTag += "b";
        const sizeBuf = Buffer.allocUnsafe(4);
        sizeBuf.writeInt32BE(arg.value.byteLength, 0);
        const paddedLen = (arg.value.byteLength + 3) & ~3;
        const dataBuf = Buffer.alloc(paddedLen);
        dataBuf.set(arg.value, 0);
        argBuffers.push(sizeBuf, dataBuf);
        break;
      }
    }
  }

  return Buffer.concat([encodeOscString(address), encodeOscString(typeTag), ...argBuffers]);
}

/** Wraps one or more encoded OSC packets in an OSC 1.0 `#bundle`. */
export function encodeOscBundle(
  elements: readonly Buffer[],
  timetag: bigint = OSC_IMMEDIATE_TIMETAG,
): Buffer {
  const header = encodeOscString("#bundle");
  const timeBuf = Buffer.allocUnsafe(8);
  timeBuf.writeBigUInt64BE(timetag, 0);
  const parts: Buffer[] = [header, timeBuf];
  for (const element of elements) {
    if (element.byteLength === 0 || element.byteLength % 4 !== 0) {
      throw new Error(
        `Invalid OSC bundle element length (${element.byteLength}): must be a non-zero multiple of 4.`,
      );
    }
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeInt32BE(element.byteLength, 0);
    parts.push(lenBuf, element);
  }
  return Buffer.concat(parts);
}

function hasOscControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function readOscString(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  let nulIdx = -1;
  const maxScan = Math.min(buf.byteLength, offset + MAX_OSC_STRING_BYTES + 1);
  for (let i = offset; i < maxScan; i += 1) {
    if (buf[i] === 0) {
      nulIdx = i;
      break;
    }
  }
  if (nulIdx < 0) {
    if (offset + MAX_OSC_STRING_BYTES < buf.byteLength) {
      throw new Error(`Oversized OSC string (exceeds ${MAX_OSC_STRING_BYTES} bytes).`);
    }
    throw new Error("Unterminated OSC string (missing NUL terminator).");
  }
  const strBytes = nulIdx - offset;
  if (strBytes > MAX_OSC_STRING_BYTES) {
    throw new Error(`Oversized OSC string (${strBytes} > ${MAX_OSC_STRING_BYTES} bytes).`);
  }
  const lenWithNul = strBytes + 1;
  const paddedLen = (lenWithNul + 3) & ~3;
  const nextOffset = offset + paddedLen;
  if (nextOffset > buf.byteLength) {
    throw new Error("Truncated OSC string padding.");
  }
  // Strictly require every trailing alignment pad byte after NUL to be 0x00.
  for (let p = nulIdx + 1; p < nextOffset; p += 1) {
    if (buf[p] !== 0) {
      throw new Error("Malformed OSC string padding (non-zero pad byte).");
    }
  }
  const value = buf.subarray(offset, nulIdx).toString("utf8");
  if (hasOscControlChars(value)) {
    throw new Error("OSC string contains forbidden control characters.");
  }
  return { value, nextOffset };
}

/** Validates a decoded OSC message against the strict `/VMC/Ext/*` allowlist & finite-float rules. */
export function validateVmcOscMessage(msg: OscMessage): { ok: true } | { ok: false; reason: string } {
  const allowedTagSignatures = VMC_EXT_ADDRESS_ALLOWLIST[msg.address];
  if (!allowedTagSignatures) {
    return {
      ok: false,
      reason: `Disallowed OSC address "${msg.address}": only allowlisted /VMC/Ext/* paths are permitted.`,
    };
  }
  let actualSig = "";
  for (const arg of msg.args) {
    actualSig += arg.type;
    if (arg.type === "f" && !Number.isFinite(arg.value)) {
      return { ok: false, reason: `Non-finite float argument in "${msg.address}".` };
    }
    if (arg.type === "s") {
      if (!VMC_SAFE_IDENTIFIER_RE.test(arg.value) || VMC_FORBIDDEN_IDENTIFIERS.has(arg.value)) {
        return { ok: false, reason: `Invalid VMC identifier "${arg.value}" in "${msg.address}".` };
      }
    }
  }
  if (!allowedTagSignatures.includes(actualSig)) {
    return {
      ok: false,
      reason: `Invalid VMC argument signature "${actualSig}" for "${msg.address}".`,
    };
  }
  return { ok: true };
}

function decodeOscPacketInternal(
  buf: Buffer,
  depth: number,
  maxDepth: number,
  maxItems: number,
  allowlistVmcOnly: boolean,
  counter: { items: number },
): OscPacket {
  if (depth > maxDepth) {
    throw new Error(`OSC bundle nesting depth exceeded (max ${maxDepth}).`);
  }
  if (buf.byteLength < 4 || buf.byteLength % 4 !== 0) {
    throw new Error(`Invalid OSC packet length (${buf.byteLength}).`);
  }
  const first = readOscString(buf, 0);
  if (first.value === "#bundle") {
    if (depth >= maxDepth) {
      throw new Error(`OSC bundle nesting depth exceeded (max ${maxDepth}).`);
    }
    if (first.nextOffset + 8 > buf.byteLength) {
      throw new Error("Truncated OSC #bundle timetag.");
    }
    const timetag = buf.readBigUInt64BE(first.nextOffset);
    let offset = first.nextOffset + 8;
    const elements: OscPacket[] = [];
    while (offset < buf.byteLength) {
      if (offset + 4 > buf.byteLength) {
        throw new Error("Truncated OSC #bundle element length.");
      }
      const size = buf.readInt32BE(offset);
      offset += 4;
      if (size <= 0 || size % 4 !== 0 || offset + size > buf.byteLength) {
        throw new Error(`Invalid OSC #bundle element size (${size}).`);
      }
      counter.items += 1;
      if (counter.items > maxItems) {
        throw new Error(`OSC bundle item count exceeded (max ${maxItems}).`);
      }
      elements.push(
        decodeOscPacketInternal(
          buf.subarray(offset, offset + size),
          depth + 1,
          maxDepth,
          maxItems,
          allowlistVmcOnly,
          counter,
        ),
      );
      offset += size;
    }
    return { kind: "bundle", timetag, elements };
  }

  if (!first.value.startsWith("/") || first.value.length > 128) {
    throw new Error(`Invalid OSC message address "${first.value}".`);
  }
  const typeTagRes = readOscString(buf, first.nextOffset);
  if (!typeTagRes.value.startsWith(",")) {
    throw new Error(`Invalid OSC type tag string "${typeTagRes.value}".`);
  }
  if (typeTagRes.value.length - 1 > MAX_OSC_ARGS_PER_MESSAGE) {
    throw new Error(`OSC argument count exceeded (max ${MAX_OSC_ARGS_PER_MESSAGE}).`);
  }
  let offset = typeTagRes.nextOffset;
  const args: OscArg[] = [];

  for (let i = 1; i < typeTagRes.value.length; i += 1) {
    const tag = typeTagRes.value[i];
    switch (tag) {
      case "s": {
        const str = readOscString(buf, offset);
        args.push({ type: "s", value: str.value });
        offset = str.nextOffset;
        break;
      }
      case "f": {
        if (offset + 4 > buf.byteLength) throw new Error("Truncated OSC float32 argument.");
        const f = buf.readFloatBE(offset);
        if (!Number.isFinite(f)) {
          throw new Error("Non-finite OSC float32 argument (NaN or Infinity rejected).");
        }
        args.push({ type: "f", value: f });
        offset += 4;
        break;
      }
      case "i": {
        if (offset + 4 > buf.byteLength) throw new Error("Truncated OSC int32 argument.");
        args.push({ type: "i", value: buf.readInt32BE(offset) });
        offset += 4;
        break;
      }
      case "b": {
        if (offset + 4 > buf.byteLength) throw new Error("Truncated OSC blob size.");
        const size = buf.readInt32BE(offset);
        offset += 4;
        if (size < 0 || size > MAX_OSC_PACKET_BYTES) {
          throw new Error("Invalid OSC blob size.");
        }
        const padded = (size + 3) & ~3;
        if (offset + padded > buf.byteLength) {
          throw new Error("Truncated OSC blob payload.");
        }
        for (let p = offset + size; p < offset + padded; p += 1) {
          if (buf[p] !== 0) {
            throw new Error("Malformed OSC blob padding (non-zero pad byte).");
          }
        }
        args.push({ type: "b", value: new Uint8Array(buf.subarray(offset, offset + size)) });
        offset += padded;
        break;
      }
      default:
        throw new Error(`Unsupported OSC type tag "${String(tag)}".`);
    }
  }

  if (offset !== buf.byteLength) {
    throw new Error("Malformed OSC message: trailing unconsumed bytes.");
  }

  const msg: OscMessage = { kind: "message", address: first.value, args };
  if (allowlistVmcOnly) {
    const check = validateVmcOscMessage(msg);
    if (!check.ok) {
      throw new Error(check.reason);
    }
  }
  return msg;
}

/**
 * Decodes an OSC 1.0 message or `#bundle` packet from wire bytes (`EM-8` hardened):
 * - Enforces packet size cap `<= 4096 B`
 * - Enforces `#bundle` nesting depth `<= 2` and `<= 64` total items
 * - Rejects `NaN` / `±Infinity` float32s, oversized strings, malformed non-zero padding,
 *   and trailing unconsumed bytes
 * - Optional `allowlistVmcOnly: true` enforces strict `/VMC/Ext/*` address & schema allowlist.
 */
export function decodeOscPacket(
  buf: Buffer,
  depthOrOptions: number | DecodeOscOptions = 0,
): OscPacket {
  const opts: DecodeOscOptions =
    typeof depthOrOptions === "number" ? {} : (depthOrOptions ?? {});
  const startDepth = typeof depthOrOptions === "number" ? depthOrOptions : 0;
  const maxPacketBytes = Math.min(
    MAX_OSC_PACKET_BYTES,
    Math.max(4, Math.trunc(opts.maxPacketBytes ?? MAX_OSC_PACKET_BYTES)),
  );
  const maxDepth = Math.min(
    MAX_OSC_BUNDLE_DEPTH,
    Math.max(0, Math.trunc(opts.maxBundleDepth ?? MAX_OSC_BUNDLE_DEPTH)),
  );
  const maxItems = Math.min(
    MAX_OSC_BUNDLE_ITEMS,
    Math.max(1, Math.trunc(opts.maxItems ?? MAX_OSC_BUNDLE_ITEMS)),
  );
  if (!Buffer.isBuffer(buf)) {
    throw new Error("OSC packet must be a Buffer.");
  }
  if (buf.byteLength > maxPacketBytes) {
    throw new Error(
      `OSC packet exceeds maximum size cap (${buf.byteLength} > ${maxPacketBytes} bytes).`,
    );
  }
  const counter = { items: 0 };
  return decodeOscPacketInternal(
    buf,
    startDepth,
    maxDepth,
    maxItems,
    opts.allowlistVmcOnly === true,
    counter,
  );
}

function flattenOscMessages(packet: OscPacket, out: OscMessage[] = []): OscMessage[] {
  if (packet.kind === "message") {
    out.push(packet);
  } else {
    for (const el of packet.elements) {
      flattenOscMessages(el, out);
    }
  }
  return out;
}

/**
 * Total, non-throwing VMC OSC packet decoder enforcing ALL `EM-8` invariants:
 * `<= 4096 B`, bundle depth `<= 2`, `<= 64` items, strict `/VMC/Ext/*` allowlist,
 * finite floats only, and strict zero-byte alignment padding.
 */
export function safeDecodeVmcOscPacket(buf: Buffer): SafeVmcOscDecodeResult {
  if (!Buffer.isBuffer(buf)) {
    return { ok: false, code: "PARSE_ERROR", reason: "OSC packet must be a Buffer." };
  }
  if (buf.byteLength > MAX_OSC_PACKET_BYTES) {
    return {
      ok: false,
      code: "PACKET_TOO_LARGE",
      reason: `OSC packet exceeds ${MAX_OSC_PACKET_BYTES} byte cap (${buf.byteLength} bytes).`,
    };
  }
  try {
    const packet = decodeOscPacket(buf, {
      maxPacketBytes: MAX_OSC_PACKET_BYTES,
      maxBundleDepth: MAX_OSC_BUNDLE_DEPTH,
      maxItems: MAX_OSC_BUNDLE_ITEMS,
      allowlistVmcOnly: true,
    });
    return { ok: true, packet, messages: flattenOscMessages(packet) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    let code: Extract<SafeVmcOscDecodeResult, { ok: false }>["code"] = "PARSE_ERROR";
    if (/exceeds maximum size/i.test(reason)) code = "PACKET_TOO_LARGE";
    else if (/padding/i.test(reason)) code = "MALFORMED_PADDING";
    else if (/nesting depth/i.test(reason)) code = "BUNDLE_DEPTH_EXCEEDED";
    else if (/item count/i.test(reason)) code = "BUNDLE_ITEMS_EXCEEDED";
    else if (/Non-finite/i.test(reason)) code = "NON_FINITE_FLOAT";
    else if (/Oversized OSC string/i.test(reason)) code = "OVERSIZED_STRING";
    else if (/Disallowed OSC address/i.test(reason)) code = "DISALLOWED_ADDRESS";
    else if (/Invalid VMC/i.test(reason)) code = "INVALID_VMC_SCHEMA";
    else if (/Invalid OSC packet length/i.test(reason)) code = "MALFORMED_LENGTH";
    return { ok: false, code, reason };
  }
}
