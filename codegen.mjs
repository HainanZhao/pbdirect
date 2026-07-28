'use strict';
/**
 * pbdirect: schema-specialised Protobuf decoder generator.
 *
 * compile(schema) returns { createState, decode, decodeBatch, getString }.
 * The generated decode() writes fields straight into preallocated typed-array
 * state ("structure of arrays") at a caller-supplied slot index. No message
 * objects, no per-message allocation, unknown fields skipped per wire type
 * (forward compatible), out-of-order and duplicate fields follow standard
 * proto3 last-wins semantics.
 *
 * Supported field types: uint32, int32, sint32, uint64, int64, sint64,
 * fixed32, sfixed32, fixed64 (as hi/lo), double, float, bool, enum,
 * string (lazy: offset+len recorded, decoded on demand), bytes (lazy),
 * and one level of repeated nested message with scalar fields (bounded
 * repetition, e.g. depth levels).
 *
 * 64-bit integers are decoded into a Float64 fast path when they fit in
 * 2^53 (always true for realistic seq/size/ticks), with an exact hi/lo
 * Uint32 pair also available for fixed64 timestamps.
 */

const WT_VARINT = 0, WT_I64 = 1, WT_LEN = 2, WT_I32 = 5;

function wireTypeOf(t) {
  switch (t) {
    case 'uint32': case 'int32': case 'sint32':
    case 'uint64': case 'int64': case 'sint64':
    case 'bool': case 'enum': return WT_VARINT;
    case 'fixed64': case 'sfixed64': case 'double': return WT_I64;
    case 'fixed32': case 'sfixed32': case 'float': return WT_I32;
    case 'string': case 'bytes': case 'message': return WT_LEN;
    default: throw new Error('unsupported type ' + t);
  }
}

function stateDecl(fields, prefix, cap, lines) {
  for (const f of fields) {
    const n = prefix + f.name;
    switch (f.type) {
      case 'uint32': case 'fixed32': case 'enum':
        lines.push(`${n}: new Uint32Array(${cap}),`); break;
      case 'int32': case 'sint32': case 'sfixed32':
        lines.push(`${n}: new Int32Array(${cap}),`); break;
      case 'bool':
        lines.push(`${n}: new Uint8Array(${cap}),`); break;
      case 'float': case 'double':
      case 'uint64': case 'int64': case 'sint64':
        lines.push(`${n}: new Float64Array(${cap}),`); break;
      case 'fixed64': case 'sfixed64':
        lines.push(`${n}_lo: new Uint32Array(${cap}),`);
        lines.push(`${n}_hi: new Uint32Array(${cap}),`);
        lines.push(`${n}: new Float64Array(${cap}),`); break;
      case 'string': case 'bytes':
        lines.push(`${n}_off: new Uint32Array(${cap}),`);
        lines.push(`${n}_len: new Uint32Array(${cap}),`); break;
      case 'message': {
        if (!f.repeated || !f.max) throw new Error('nested message must be repeated with max');
        lines.push(`${prefix}${f.name}_count: new Uint8Array(${cap}),`);
        stateDecl(f.fields, `${prefix}${f.name}_`, `${cap} * ${f.max}`, lines);
        break;
      }
      default: throw new Error('unsupported type ' + f.type);
    }
  }
}

// Emit the per-field decode statement. `slotExpr` indexes the SoA arrays.
function fieldCase(f, slotExpr, statePrefix, indent) {
  const a = `S.${statePrefix}${f.name}`;
  const pad = ' '.repeat(indent);
  switch (f.type) {
    case 'uint32': case 'enum':
      return `${pad}${a}[${slotExpr}] = readVarint32();`;
    case 'int32':
      return `${pad}${a}[${slotExpr}] = readVarint32() | 0;`;
    case 'sint32':
      return `${pad}{ const z = readVarint32(); ${a}[${slotExpr}] = (z >>> 1) ^ -(z & 1); }`;
    case 'bool':
      return `${pad}${a}[${slotExpr}] = buf[pos++] & 1;`;
    case 'uint64': case 'int64':
      return `${pad}${a}[${slotExpr}] = readVarint64f();`;
    case 'sint64':
      return `${pad}${a}[${slotExpr}] = readSint64f();`;
    case 'fixed32':
      return `${pad}${a}[${slotExpr}] = dv.getUint32(pos, true); pos += 4;`;
    case 'sfixed32':
      return `${pad}${a}[${slotExpr}] = dv.getInt32(pos, true); pos += 4;`;
    case 'float':
      return `${pad}${a}[${slotExpr}] = dv.getFloat32(pos, true); pos += 4;`;
    case 'double':
      return `${pad}${a}[${slotExpr}] = dv.getFloat64(pos, true); pos += 8;`;
    case 'fixed64': case 'sfixed64':
      return `${pad}{ const lo = dv.getUint32(pos, true), hi = dv.getUint32(pos + 4, true); pos += 8;\n` +
             `${pad}  ${a}_lo[${slotExpr}] = lo; ${a}_hi[${slotExpr}] = hi; ${a}[${slotExpr}] = hi * 4294967296 + lo; }`;
    case 'string': case 'bytes':
      return `${pad}{ const len = readVarint32(); ${a}_off[${slotExpr}] = pos; ${a}_len[${slotExpr}] = len; pos += len; }`;
    default:
      throw new Error('unsupported in fieldCase: ' + f.type);
  }
}

export function compile(schema) {
  const cap = 'capacity';
  const stateLines = [];
  stateDecl(schema.fields, '', cap, stateLines);

  // ---- generated source ----
  const src = [];
  src.push(`'use strict';`);
  src.push(`let buf = null, dv = null, pos = 0;`);
  src.push(`function attach(b) { if (b !== buf) { buf = b; dv = new DataView(b.buffer, b.byteOffset, b.byteLength); } }`);

  // varint readers (closure-local, monomorphic, JIT-inlined)
  src.push(`
function readVarint32() {
  let b = buf[pos++]; let v = b & 0x7f;
  if (b < 0x80) return v;
  b = buf[pos++]; v |= (b & 0x7f) << 7;  if (b < 0x80) return v >>> 0;
  b = buf[pos++]; v |= (b & 0x7f) << 14; if (b < 0x80) return v >>> 0;
  b = buf[pos++]; v |= (b & 0x7f) << 21; if (b < 0x80) return v >>> 0;
  b = buf[pos++]; v = (v | (b & 0x0f) << 28) >>> 0;
  while (b >= 0x80) b = buf[pos++]; // tolerate oversized encodings
  return v;
}
function readVarint64f() { // -> Float64, exact up to 2^53
  let b = buf[pos++]; let lo = b & 0x7f;
  if (b < 0x80) return lo;
  b = buf[pos++]; lo |= (b & 0x7f) << 7;  if (b < 0x80) return lo >>> 0;
  b = buf[pos++]; lo |= (b & 0x7f) << 14; if (b < 0x80) return lo >>> 0;
  b = buf[pos++]; lo |= (b & 0x7f) << 21; if (b < 0x80) return lo >>> 0;
  lo = lo >>> 0;
  let hi = 0, shift = 0;
  do { b = buf[pos++]; hi |= (b & 0x7f) << shift; shift += 7; } while (b >= 0x80 && shift < 32);
  return (hi >>> 4 === 0 ? hi >>> 0 : hi >>> 0) * 268435456 + lo; // hi * 2^28
}
function readSint64f() {
  const v = readVarint64f();
  // zigzag on Float64: even -> v/2, odd -> -(v+1)/2 (exact for |v|<2^53)
  return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
}
function skipField(wt) {
  switch (wt) {
    case 0: while (buf[pos++] >= 0x80); break;
    case 1: pos += 8; break;
    case 2: pos += readVarint32(); break;
    case 5: pos += 4; break;
    default: throw new Error('bad wire type ' + wt);
  }
}`);

  // nested message decoders
  for (const f of schema.fields) {
    if (f.type !== 'message') continue;
    const p = `${f.name}_`;
    const cases = f.fields.map(sf =>
      `      case ${(sf.no << 3) | wireTypeOf(sf.type)}:\n${fieldCase(sf, 'idx', p, 8)}\n        break;`
    ).join('\n');
    src.push(`
function decode_${f.name}(end, idx) {
  while (pos < end) {
    const key = readVarint32();
    switch (key) {
${cases}
      default: skipField(key & 7);
    }
  }
}`);
  }

  // top-level decoder
  const topCases = [];
  for (const f of schema.fields) {
    const key = (f.no << 3) | wireTypeOf(f.type);
    if (f.type === 'message') {
      topCases.push(
`      case ${key}: {
        const len = readVarint32();
        const c = S.${f.name}_count[slot];
        if (c < ${f.max}) { decode_${f.name}(pos + len, slot * ${f.max} + c); S.${f.name}_count[slot] = c + 1; }
        else pos += len;
        break;
      }`);
    } else {
      topCases.push(`      case ${key}:\n${fieldCase(f, 'slot', '', 8)}\n        break;`);
    }
  }
  const resetCounts = schema.fields.filter(f => f.type === 'message')
    .map(f => `  S.${f.name}_count[slot] = 0;`).join('\n');

  src.push(`
let S = null;
function bindState(s) { S = s; }
function decode(b, offset, length, slot) {
  attach(b); pos = offset; const end = offset + length;
${resetCounts}
  while (pos < end) {
    const key = readVarint32();
    switch (key) {
${topCases.join('\n')}
      default: skipField(key & 7);
    }
  }
  return pos;
}
// frames: Uint32Array of [offset,length] pairs; slots: base slot for ring write
function decodeBatch(b, frames, nFrames, slotBase, slotMask) {
  attach(b);
  for (let i = 0; i < nFrames; i++) {
    decode(b, frames[2*i], frames[2*i+1], (slotBase + i) & slotMask);
  }
}
return { decode, decodeBatch, bindState };`);

  const factory = new Function(src.join('\n'));
  const inner = factory();

  const createStateSrc =
    `return { capacity,\n` + stateLines.map(l => '  ' + l).join('\n') + `\n};`;
  const createState = new Function('capacity', createStateSrc);

  const td = new TextDecoder();
  const asciiScratch = [];
  function getString(state, buf, name, slot) {
    const off = state[name + '_off'][slot], len = state[name + '_len'][slot];
    if (len < 24) { // ASCII fast path, no TextDecoder call
      let s = '', i = off, e = off + len, ok = true;
      for (; i < e; i++) { const c = buf[i]; if (c > 127) { ok = false; break; } s += String.fromCharCode(c); }
      if (ok) return s;
    }
    return td.decode(buf.subarray(off, off + len));
  }

  return {
    createState,
    bindState: inner.bindState,
    decode: inner.decode,
    decodeBatch: inner.decodeBatch,
    getString,
    generatedSource: src.join('\n'),
  };
}


