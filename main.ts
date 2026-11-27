// png-squeeze-01 entry: squeeze 1280x720 RGBA screenshots losslessly.
// Pure Node.js stdlib, deterministic (no clock, no randomness, no env-based
// variation in the output bytes). Strategy: decode the stored PNG, reduce
// the colour type (palette / grey / RGB / RGBA, with a tRNS key where it
// applies), choose per-row PNG filters (fixed, minimum-sum, fewest-pairs,
// brute-force weighed by zlib), screen every candidate with zlib level 6,
// and write the winner with zlib level 9.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const BRUTE_CONTEXT = 32768;

/* ---------------- CRC-32 (PNG's, ISO 3309) ---------------- */
const CRC_TABLE = ((): Int32Array => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ---------------- PNG assembly ---------------- */
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ---------------- PNG decoding (to RGBA) ---------------- */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC mismatch');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('bad colour type ' + colourType);
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' has filter type ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

/* ---------------- Image analysis ---------------- */
interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
  first: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  const firstSeen = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const w = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else {
          counts.set(w, 1);
          firstSeen.set(w, i);
        }
      } else {
        counts.set(w, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [];
    for (const [w, count] of counts) {
      colours.push({ r: (w >>> 24) & 0xff, g: (w >>> 16) & 0xff, b: (w >>> 8) & 0xff, a: w & 0xff, word: w, count, first: firstSeen.get(w) as number });
    }
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/* ---------------- Palette forms ---------------- */
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(
  rgba: Uint8Array,
  colours: Colour[],
  order: string,
): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(w) as number;
  }
  return { plte, trns, indices };
}

/* ---------------- Filters ---------------- */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

// The raw data of an image of `samples`, each row behind its filter byte.
// `choice` is a fixed filter type for every row, or 'minsum' / 'pairs' /
// 'brute' per-row heuristics; 'brute' weighs each row's five trials by
// zlib level 4 after the 32 KiB written before it. Written into `raw`.
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
  raw: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/* ---------------- Optimal-parse deflate (zopfli-style) ---------------- */
// A small optimal-parsing deflate: lazy longest-match search over hash
// chains, two passes (fixed Huffman costs, then costs from the first
// pass's frequencies), length-limited Huffman codes, dynamic or fixed
// blocks, whichever is smaller. Only used for the winning filtered data;
// the entry verifies the stream by inflating it and falls back to zlib.

const BLOCK_SIZE = 131072;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint16Array(259);
const LEN_EXT = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s];
  const next = s === 28 ? 259 : LEN_BASE[s + 1];
  for (let l = base; l < next; l++) {
    LEN_SYM[l] = 257 + s;
    LEN_EXT[l] = LEN_EXTRA[s];
  }
}
const DIST_SYM = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s];
  const next = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = base; d < next; d++) {
    DIST_SYM[d] = s;
    DIST_EXT[d] = DIST_EXTRA[s];
  }
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30);
FIXED_DIST_LEN.fill(5);
const FIXED_LIT_CODES = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODES = canonicalCodes(FIXED_DIST_LEN);

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

function canonicalCodes(lengths: Uint8Array): Uint16Array {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return codes;
}

// Length-limited Huffman code lengths from symbol frequencies (zlib's
// gen_bitlen method: Huffman tree, clamp over-long codes, redistribute).
function codeLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  const nodeFreq: number[] = [];
  const nodeSym: number[] = [];
  const nodeLeft: number[] = [];
  const nodeRight: number[] = [];
  for (const s of used) {
    nodeFreq.push(freq[s]);
    nodeSym.push(s);
    nodeLeft.push(-1);
    nodeRight.push(-1);
  }
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] !== nodeFreq[b] ? nodeFreq[a] < nodeFreq[b] : a < b;
  const heapPush = (x: number): void => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const heapPop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let s = i;
        if (l < heap.length && less(heap[l], heap[s])) s = l;
        if (r < heap.length && less(heap[r], heap[s])) s = r;
        if (s === i) break;
        const t = heap[i];
        heap[i] = heap[s];
        heap[s] = t;
        i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < used.length; i++) heapPush(i);
  let next = used.length;
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeSym.push(-1);
    nodeLeft.push(a);
    nodeRight.push(b);
    heapPush(next++);
  }
  const root = heap[0];
  const depths = new Int32Array(nodeFreq.length);
  const stack: number[] = [root];
  while (stack.length > 0) {
    const x = stack.pop() as number;
    if (nodeSym[x] >= 0) continue;
    depths[nodeLeft[x]] = depths[x] + 1;
    depths[nodeRight[x]] = depths[x] + 1;
    stack.push(nodeLeft[x]);
    stack.push(nodeRight[x]);
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  // Leaf node i holds symbol used[i]: depths are indexed by node, not symbol.
  for (let i = 0; i < used.length; i++) {
    let d = depths[i];
    if (d > maxBits) {
      d = maxBits;
      overflow++;
    }
    blCount[d]++;
  }
  // Fix the overflow by Kraft units: each round splits one code at the
  // longest length below maxBits (Kraft-neutral) and drops one code at
  // maxBits (Kraft minus one unit), until Kraft is exactly 1.
  let kraft = 0;
  for (let b = 1; b <= maxBits; b++) kraft += blCount[b] * (1 << (maxBits - b));
  const target = 1 << maxBits;
  while (kraft > target) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // degenerate; the entry verifies the stream and falls back
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    kraft -= 1;
  }
  const byFreq = [...used].sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits]; k++) lengths[byFreq[at++]] = bits;
  }
  return lengths;
}

class BitWriter {
  bytes: number[] = [];
  bitBuf = 0;
  bitCnt = 0;
  totalBits = 0;
  write(value: number, len: number): void {
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    this.totalBits += len;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.write(reverseBits(code, len), len);
  }
  finish(): Uint8Array {
    if (this.bitCnt > 0) this.bytes.push(this.bitBuf & 0xff);
    this.bitBuf = 0;
    this.bitCnt = 0;
    return Uint8Array.from(this.bytes);
  }
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

function hash3(data: Uint8Array, i: number): number {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return (Math.imul(v, 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

interface Parse {
  sym: number[];
  len: number[];
  dist: number[];
  litFreq: Uint32Array;
  distFreq: Uint32Array;
}

// Lazy longest-match parse of data[bs, be) with the given code-length
// costs. `collect` false skips storing the events (frequencies only).
function parseBlock(
  data: Uint8Array,
  bs: number,
  be: number,
  litLen: Uint8Array,
  lenSymLen: Uint8Array,
  distLen: Uint8Array,
  chainLimit: number,
  collect: boolean,
): Parse {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(be - bs).fill(-1);
  const sym: number[] = [];
  const mlen: number[] = [];
  const mdist: number[] = [];
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const matchLenCost = new Uint16Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    matchLenCost[l] = lenSymLen[s] === 0 ? 511 : lenSymLen[s] + LEN_EXT[l];
  }
  const distCost = new Uint16Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distCost[d] = distLen[s] === 0 ? 511 : distLen[s] + DIST_EXT[d];
  }
  const litCost = new Uint8Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b] === 0 ? 8 : litLen[b];

  const insertPos = (p: number): void => {
    const h = hash3(data, p);
    prev[p - bs] = head[h];
    head[h] = p;
  };
  const longestMatch = (pos: number, minLen: number, maxLen: number): [number, number] => {
    if (pos + 2 >= be) return [0, 0];
    const h = hash3(data, pos);
    let cand = head[h];
    let bestLen = minLen;
    let bestDist = 0;
    const limit = Math.max(bs, pos - 32768);
    let steps = chainLimit;
    const maxL = Math.min(maxLen, be - pos);
    while (cand >= limit && steps > 0) {
      steps--;
      if (bestLen < maxL && data[cand + bestLen] === data[pos + bestLen]) {
        let len = 0;
        while (len < maxL && data[cand + len] === data[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = pos - cand;
          if (bestLen >= maxL) break;
          if (bestLen >= 32) steps >>= 2;
        }
      }
      cand = prev[cand - bs];
    }
    return [bestLen, bestDist];
  };

  const emitLit = (b: number): void => {
    if (collect) {
      sym.push(b);
      mlen.push(0);
      mdist.push(0);
    }
    litFreq[b]++;
  };
  const emitMatch = (s: number, len: number, dist: number): void => {
    if (collect) {
      sym.push(s);
      mlen.push(len);
      mdist.push(dist);
    }
    litFreq[s]++;
    distFreq[DIST_SYM[dist]]++;
  };

  let pos = bs;
  while (pos < be) {
    const maxLen = Math.min(258, be - pos);
    let len1 = 0;
    let dist1 = 0;
    if (pos + 2 < be) {
      const m = longestMatch(pos, 2, maxLen);
      len1 = m[0];
      dist1 = m[1];
      if (len1 >= 3 && (lenSymLen[LEN_SYM[len1]] === 0 || distLen[DIST_SYM[dist1]] === 0)) len1 = 0;
    }
    if (len1 >= 3) {
      insertPos(pos);
      let len2 = 0;
      let dist2 = 0;
      if (pos + 3 < be) {
        const m = longestMatch(pos + 1, len1, Math.min(258, be - (pos + 1)));
        len2 = m[0];
        dist2 = m[1];
        if (len2 > len1 && (lenSymLen[LEN_SYM[len2]] === 0 || distLen[DIST_SYM[dist2]] === 0)) len2 = 0;
      }
      if (len2 > len1) {
        const cost1 = matchLenCost[len1] + distCost[dist1];
        const cost2 = litCost[data[pos]] + matchLenCost[len2] + distCost[dist2];
        if (cost2 < cost1) {
          emitLit(data[pos]);
          pos++;
          continue;
        }
      }
      const s = LEN_SYM[len1];
      emitMatch(s, len1, dist1);
      for (let j = 1; j < len1; j++) {
        if (pos + j + 2 < be) insertPos(pos + j);
      }
      pos += len1;
    } else {
      if (pos + 2 < be) insertPos(pos);
      emitLit(data[pos]);
      pos++;
    }
  }
  return { sym, len: mlen, dist: mdist, litFreq, distFreq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function rleLengths(seq: number[]): { clSym: number[]; clExtra: number[]; clFreq: Uint32Array } {
  const clSym: number[] = [];
  const clExtra: number[] = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clSym.push(18);
        clExtra.push(take - 11);
        clFreq[18]++;
        r -= take;
      }
      if (r >= 3) {
        clSym.push(17);
        clExtra.push(r - 3);
        clFreq[17]++;
        r = 0;
      }
      while (r > 0) {
        clSym.push(0);
        clExtra.push(0);
        clFreq[0]++;
        r--;
      }
    } else {
      clSym.push(v);
      clExtra.push(0);
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clSym.push(16);
        clExtra.push(take - 3);
        clFreq[16]++;
        r -= take;
      }
      while (r > 0) {
        clSym.push(v);
        clExtra.push(0);
        clFreq[v]++;
        r--;
      }
    }
    i += run;
  }
  return { clSym, clExtra, clFreq };
}

function emitData(
  bw: BitWriter,
  parse: Parse,
  litCodes: Uint16Array,
  litLen: Uint8Array,
  distCodes: Uint16Array,
  distLen: Uint8Array,
): void {
  for (let k = 0; k < parse.sym.length; k++) {
    const s = parse.sym[k];
    if (s < 256) {
      bw.writeCode(litCodes[s], litLen[s]);
    } else {
      bw.writeCode(litCodes[s], litLen[s]);
      const len = parse.len[k];
      bw.write(len - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const d = parse.dist[k];
      const ds = DIST_SYM[d];
      bw.writeCode(distCodes[ds], distLen[ds]);
      bw.write(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCodes[256], litLen[256]);
}

function emitBlock(
  bw: BitWriter,
  isLast: boolean,
  parse: Parse,
  litLen: Uint8Array,
  distLen: Uint8Array,
  dynamic: boolean,
): void {
  bw.write(isLast ? 1 : 0, 1);
  if (!dynamic) {
    bw.write(1, 2); // BTYPE 01, fixed Huffman
    emitData(bw, parse, FIXED_LIT_CODES, FIXED_LIT_LEN, FIXED_DIST_CODES, FIXED_DIST_LEN);
    return;
  }
  bw.write(2, 2); // BTYPE 10, dynamic Huffman
  let litCount = 257;
  for (let s = 285; s >= 257; s--) {
    if (litLen[s] > 0) {
      litCount = s + 1;
      break;
    }
  }
  let distCount = 1;
  for (let s = 29; s >= 0; s--) {
    if (distLen[s] > 0) {
      distCount = s + 1;
      break;
    }
  }
  const seq: number[] = [];
  for (let s = 0; s < litCount; s++) seq.push(litLen[s]);
  for (let s = 0; s < distCount; s++) seq.push(distLen[s]);
  const { clSym, clExtra, clFreq } = rleLengths(seq);
  const clLen = codeLengths(clFreq, 7);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLen[CL_ORDER[k]] > 0) {
      hclen = k + 1;
      break;
    }
  }
  bw.write(litCount - 257, 5);
  bw.write(distCount - 1, 5);
  bw.write(hclen - 4, 4);
  const clCodes = canonicalCodes(clLen);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < clSym.length; k++) {
    const s = clSym[k];
    bw.writeCode(clCodes[s], clLen[s]);
    if (s === 16) bw.write(clExtra[k], 2);
    else if (s === 17) bw.write(clExtra[k], 3);
    else if (s === 18) bw.write(clExtra[k], 7);
  }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  emitData(bw, parse, litCodes, litLen, distCodes, distLen);
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// The optimal-parse zlib stream of `data`, or an error when a block's
// Huffman lengths come out degenerate (the caller falls back to zlib).
// Blocks share one bit writer: deflate blocks continue at bit level, so
// each block is emitted into the same stream, never padded separately.
function deflateOptimal(data: Uint8Array): Uint8Array {
  const bw = new BitWriter();
  for (let bs = 0; bs < data.length; bs += BLOCK_SIZE) {
    const be = Math.min(data.length, bs + BLOCK_SIZE);
    const isLast = be === data.length;
    const p1 = parseBlock(data, bs, be, FIXED_LIT_LEN, FIXED_LIT_LEN, FIXED_DIST_LEN, 64, false);
    p1.litFreq[256]++;
    const litLen1 = codeLengths(p1.litFreq, 15);
    const distLen1 = codeLengths(p1.distFreq, 15);
    if (distLen1.every((v) => v === 0)) distLen1[0] = 1;
    const p2 = parseBlock(data, bs, be, litLen1, litLen1, distLen1, 128, true);
    p2.litFreq[256]++;
    const litLen2 = codeLengths(p2.litFreq, 15);
    const distLen2 = codeLengths(p2.distFreq, 15);
    if (distLen2.every((v) => v === 0)) distLen2[0] = 1;
    const bwDyn = new BitWriter();
    emitBlock(bwDyn, isLast, p2, litLen2, distLen2, true);
    const bwFix = new BitWriter();
    emitBlock(bwFix, isLast, p2, FIXED_LIT_LEN, FIXED_DIST_LEN, false);
    if (bwDyn.totalBits <= bwFix.totalBits) emitBlock(bw, isLast, p2, litLen2, distLen2, true);
    else emitBlock(bw, isLast, p2, FIXED_LIT_LEN, FIXED_DIST_LEN, false);
  }
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

/* ---------------- Forms and screening ---------------- */
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

const CHANNEL_FILTERS: FilterChoice[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0, 'minsum', 'pairs'] as FilterChoice[]],
      ['luminance', [0, 'minsum', 'pairs', 'brute'] as FilterChoice[]],
      ['first', [0, 'minsum', 'pairs'] as FilterChoice[]],
    ] as [string, FilterChoice[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/* ---------------- One image ---------------- */
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const forms = formsOf(rgba);
  // Screen every (form, filter choice) with zlib level 6; keep the best few.
  interface Candidate {
    form: Form;
    data: Uint8Array;
    bytes: number;
  }
  const ranked: Candidate[] = [];
  let spare: Uint8Array | null = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (ranked.length < 3 || bytes < ranked[ranked.length - 1].bytes) {
        ranked.push({ form, data, bytes });
        ranked.sort((a, b) => a.bytes - b.bytes);
        if (ranked.length > 3) {
          const dropped = ranked.pop() as Candidate;
          spare = dropped.data;
        }
      } else {
        spare = data;
      }
    }
  }
  // Re-compress the best few with zlib level 9 (default and filtered
  // strategies) and level 6, and keep the smallest whole PNG.
  let best: Uint8Array | null = null;
  let bestCand: Candidate | null = null;
  for (const cand of ranked.slice(0, 2)) {
    for (const opts of [
      { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
      { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
      SCREEN,
    ]) {
      const idat = deflateSync(cand.data, opts);
      const png = pngOfForm(width, height, cand.form, new Uint8Array(idat.buffer, idat.byteOffset, idat.length));
      if (best === null || png.length < best.length) {
        best = png;
        bestCand = cand;
      }
    }
  }
  // Optimal-parse deflate on the winner; keep it only if it inflates back
  // to the same bytes and wins.
  if (bestCand !== null) {
    try {
      const opt = deflateOptimal(bestCand.data);
      const back = inflateSync(opt);
      if (back.length === bestCand.data.length && back.equals(bestCand.data)) {
        const png = pngOfForm(width, height, bestCand.form, opt);
        if (png.length < (best as Uint8Array).length) best = png;
      }
    } catch {
      // fall back to the zlib stream
    }
  }
  return best as Uint8Array;
}

/* ---------------- Driver ---------------- */
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const png = squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
