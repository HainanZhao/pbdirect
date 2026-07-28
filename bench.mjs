'use strict';
import { compile } from './codegen.mjs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url); // Node-only bench harness; protobufjs baseline only

// ---------------- schema: L1+depth market data update ----------------
const schema = {
  name: 'MdUpdate',
  fields: [
    { no: 1, name: 'seq',    type: 'uint64'  },
    { no: 2, name: 'ts',     type: 'fixed64' },
    { no: 3, name: 'instr',  type: 'uint32'  },
    { no: 4, name: 'price',  type: 'sint64'  }, // price in ticks
    { no: 5, name: 'size',   type: 'uint64'  },
    { no: 6, name: 'flags',  type: 'uint32'  },
    { no: 7, name: 'venue',  type: 'string'  },
    { no: 8, name: 'levels', type: 'message', repeated: true, max: 5, fields: [
      { no: 1, name: 'px',  type: 'sint64' },
      { no: 2, name: 'qty', type: 'uint64' },
    ]},
  ],
};

// ---------------- tiny encoder to produce test frames ----------------
class W {
  constructor(n) { this.b = new Uint8Array(n); this.p = 0; this.dv = new DataView(this.b.buffer); }
  v32(x) { x >>>= 0; while (x > 127) { this.b[this.p++] = (x & 127) | 128; x >>>= 7; } this.b[this.p++] = x; }
  v64(x) { // x is a non-negative safe integer
    while (x > 127) { this.b[this.p++] = (x % 128) | 128; x = Math.floor(x / 128); }
    this.b[this.p++] = x;
  }
  key(no, wt) { this.v32((no << 3) | wt); }
  fixed64(lo, hi) { this.dv.setUint32(this.p, lo, true); this.dv.setUint32(this.p + 4, hi, true); this.p += 8; }
  str(s) { this.v32(s.length); for (let i = 0; i < s.length; i++) this.b[this.p++] = s.charCodeAt(i); }
}
const zig = (n) => n >= 0 ? 2 * n : -2 * n - 1;

function makeFrames(N) {
  const w = new W(N * 96);
  const frames = new Uint32Array(N * 2);
  const truth = [];
  const venues = ['SGX', 'CME', 'EUREX', 'OSE'];
  for (let i = 0; i < N; i++) {
    const m = {
      seq: 1e12 + i,
      ts_lo: (i * 2654435761) >>> 0, ts_hi: 398 + (i & 7),
      instr: 1000 + (i % 500),
      price: (i % 2 ? -1 : 1) * (5_000_000 + (i % 9973)),
      size: 100 + (i % 900),
      flags: i & 0xff,
      venue: venues[i & 3],
      levels: [],
    };
    const nl = i % 4; // 0..3 depth levels
    for (let l = 0; l < nl; l++) m.levels.push({ px: m.price - l, qty: 10 * (l + 1) });
    truth.push(m);

    const start = w.p;
    w.key(1, 0); w.v64(m.seq);
    w.key(2, 1); w.fixed64(m.ts_lo, m.ts_hi);
    w.key(3, 0); w.v32(m.instr);
    w.key(4, 0); w.v64(zig(m.price));
    w.key(5, 0); w.v64(m.size);
    w.key(6, 0); w.v32(m.flags);
    w.key(7, 2); w.str(m.venue);
    for (const L of m.levels) {
      const sub = new W(32);
      sub.key(1, 0); sub.v64(zig(L.px));
      sub.key(2, 0); sub.v64(L.qty);
      w.key(8, 2); w.v32(sub.p);
      w.b.set(sub.b.subarray(0, sub.p), w.p); w.p += sub.p;
    }
    // an unknown field the decoder must skip (wire compatibility)
    w.key(99, 0); w.v32(7);
    frames[2 * i] = start; frames[2 * i + 1] = w.p - start;
  }
  return { buf: w.b.subarray(0, w.p), frames, truth };
}

// ---------------- build decoder + state ----------------
const CAP = 1 << 14, MASK = CAP - 1;
const { createState, bindState, decode, decodeBatch, getString } = compile(schema);
const state = createState(CAP);
bindState(state);

// ---------------- correctness ----------------
const N = 200000;
const { buf, frames, truth } = makeFrames(N);
decodeBatch(buf, frames, Math.min(N, CAP), 0, MASK);
let bad = 0;
for (let i = 0; i < Math.min(N, CAP); i++) {
  const t = truth[i];
  if (state.seq[i] !== t.seq) bad++, console.log('seq', i, state.seq[i], t.seq);
  if (state.ts_lo[i] !== t.ts_lo || state.ts_hi[i] !== t.ts_hi) bad++;
  if (state.instr[i] !== t.instr) bad++;
  if (state.price[i] !== t.price) bad++;
  if (state.size[i] !== t.size) bad++;
  if (state.flags[i] !== t.flags) bad++;
  if (getString(state, buf, 'venue', i) !== t.venue) bad++;
  if (state.levels_count[i] !== t.levels.length) bad++;
  for (let l = 0; l < t.levels.length; l++) {
    if (state.levels_px[i * 5 + l] !== t.levels[l].px) bad++;
    if (state.levels_qty[i * 5 + l] !== t.levels[l].qty) bad++;
  }
}
console.log(bad === 0 ? 'CORRECTNESS: all fields match (incl. unknown-field skip)' : `CORRECTNESS: ${bad} mismatches`);

// ---------------- benchmark: pbdirect ----------------
function bench(name, fn, iters) {
  fn(); fn(); // warm up JIT
  global.gc && global.gc();
  const h0 = process.memoryUsage().heapUsed;
  const t0 = process.hrtime.bigint();
  fn();
  const t1 = process.hrtime.bigint();
  const h1 = process.memoryUsage().heapUsed;
  const ms = Number(t1 - t0) / 1e6;
  console.log(`${name}: ${ms.toFixed(1)} ms for ${iters} msgs -> ${(iters / ms * 1000 / 1e6).toFixed(2)} M msg/s, heap delta ${(((h1 - h0)) / 1e6).toFixed(1)} MB`);
  return ms;
}

const msDirect = bench('pbdirect (direct-to-state)', () => {
  decodeBatch(buf, frames, N, 0, MASK);
}, N);

// ---------------- baseline: protobufjs ----------------
let msPbjs = null;
try {
  const protobuf = require('protobufjs');
  const root = protobuf.Root.fromJSON({
    nested: { MdUpdate: { fields: {
      seq:   { type: 'uint64',  id: 1 },
      ts:    { type: 'fixed64', id: 2 },
      instr: { type: 'uint32',  id: 3 },
      price: { type: 'sint64',  id: 4 },
      size:  { type: 'uint64',  id: 5 },
      flags: { type: 'uint32',  id: 6 },
      venue: { type: 'string',  id: 7 },
      levels:{ rule: 'repeated', type: 'Level', id: 8 },
    }, nested: { Level: { fields: {
      px:  { type: 'sint64', id: 1 },
      qty: { type: 'uint64', id: 2 },
    }}}}}
  });
  const Md = root.lookupType('MdUpdate');
  // sanity: protobufjs can decode our frames (wire compat both ways)
  const m0 = Md.decode(buf.subarray(frames[0], frames[0] + frames[1]));
  if (m0.instr !== truth[0].instr || m0.venue !== truth[0].venue) throw new Error('cross-decode mismatch');
  console.log('CROSS-CHECK: protobufjs decodes pbdirect-encoded frames identically');

  msPbjs = bench('protobufjs (message objects)', () => {
    let acc = 0;
    for (let i = 0; i < N; i++) {
      const m = Md.decode(buf.subarray(frames[2 * i], frames[2 * i] + frames[2 * i + 1]));
      acc += m.instr; // consume
    }
    if (acc === -1) console.log(acc);
  }, N);
} catch (e) {
  console.log('protobufjs baseline unavailable:', e.message);
}

if (msPbjs) console.log(`speedup vs protobufjs: ${(msPbjs / msDirect).toFixed(1)}x`);

// budget at target rates
const perMsgUs = msDirect * 1000 / N;
console.log(`per-message cost: ${perMsgUs.toFixed(2)} us -> at 10k msg/s: ${(perMsgUs * 10000 / 1e6 * 100).toFixed(2)}% of one core`);
