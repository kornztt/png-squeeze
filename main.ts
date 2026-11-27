// PNG Squeeze — a from-scratch lossless PNG compressor for make.fun
// png-squeeze-01-run-20261127. Node 22, erasable TypeScript only.
//
// What it does, in one run, for every 1280x720 RGBA screenshot in the input
// directory: pick the best lossless form (palette / grey / grey+alpha / RGB /
// RGBA, with a transparent-key tRNS where that drops the alpha channel),
// choose each scanline's filter (fixed, minimum-sum, fewest-pairs or a
// brute-force pick weighed by a small deflate run), then compress the filtered
// bytes with our own lazy-matching LZ77 + dynamic-Huffman deflate (falling
// back to zlib level 9 when that is smaller), and write a strict PNG
// (IHDR, PLTE, tRNS, IDAT, IEND only; bit depth 8; non-interlaced).
//
// Deterministic by construction: every effort budget is a fixed constant.
// The program never reads the wall clock, the environment (beyond the input
// and output directory paths, as the kit's starter does), or any file outside
// /bot, /input and /output. Two runs on the same set produce identical bytes.

import { inflateSync, deflateSync } from 'node:zlib';
import { readdirSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Checksums (CRC-32 for PNG chunks, Adler-32 for the zlib wrapper).
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding (input is a stored type-6 PNG, but every accepted colour type
// and filter is handled so the decoder never surprises us).
// ---------------------------------------------------------------------------

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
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
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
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
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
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
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? at most 256 colours? one transparent key?
// Colours are 32-bit words R | G<<8 | B<<16 | A<<24 (little-endian view of
// the RGBA bytes), so a word both keys the colour map and expands back to
// its channels with plain shifts.
// ---------------------------------------------------------------------------

interface Colour {
  word: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0; i < n; i++) {
    const w = u32[i];
    if ((w >>> 24) !== 255) opaque = false;
    const r = w & 0xff;
    const g = (w >>> 8) & 0xff;
    const b = (w >>> 16) & 0xff;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else {
        counts.set(w, k + 1);
      }
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([word, count]) => ({ word, count }));
  return { opaque, grey, colours };
}

/** The one fully transparent value (grey sample or RGB triple) that can be
 *  keyed by tRNS instead of an alpha channel: every non-opaque pixel is that
 *  exact value at alpha 0, and no opaque pixel shares the value. -1 when
 *  there is none. */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Lossless forms: palette (two orderings), grey / grey+alpha / RGB / RGBA,
// with a tRNS transparent key where it drops the alpha channel.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

const lumOf = (w: number): number =>
  299 * (w & 0xff) + 587 * ((w >>> 8) & 0xff) + 114 * ((w >>> 16) & 0xff);

/** Palette entries in trial order: transparent entries first (by alpha, so
 *  tRNS stays short), then by `order` ('count' or 'luminance'). */
function paletteOrder(colours: Colour[], order: string): Colour[] {
  return [...colours].sort((x, y) => {
    const ta = (x.word >>> 24) === 255 ? 1 : 0;
    const tb = (y.word >>> 24) === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && (x.word >>> 24) !== (y.word >>> 24)) return (x.word >>> 24) - (y.word >>> 24);
    if (order === 'luminance') return lumOf(x.word) - lumOf(y.word) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.word & 0xff;
    plte[i * 3 + 1] = (c.word >>> 8) & 0xff;
    plte[i * 3 + 2] = (c.word >>> 16) & 0xff;
    if ((c.word >>> 24) !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), (c) => (c.word >>> 24) & 0xff);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters: ['minsum', 0] };
}

function channelSamples(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key & 0xff);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({
    colourType: ct,
    bpp,
    samples: channelSamples(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// PNG filters. filterRow writes one filtered row; signedSum is the
// minimum-sum heuristic's cost; pairsOf counts distinct neighbouring byte
// pairs. filtered() builds a whole image's filtered data under one choice:
// a fixed filter 0-4, 'minsum', 'pairs', or 'brute' (each row's five
// filters weighed by a small level-4 deflate run over the 32 KiB before it).
// ---------------------------------------------------------------------------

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

const BRUTE_CONTEXT = 32768;

function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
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
        cost = deflateSync(trial[t], {
          level: 4,
          memLevel: 9,
          ...(before.length === 0 ? {} : { dictionary: before }),
        }).length;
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

// ---------------------------------------------------------------------------
// Screening: every form x filter choice is weighed by zlib level 6 (the
// fast native compressor), the smallest wins, ties to the first tried.
// The winner's filtered data is then compressed by our own deflate below.
// ---------------------------------------------------------------------------

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

interface Screened {
  form: Form;
  choice: number | string;
  data: Uint8Array;
  bytes: number;
}

function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  return best!;
}

// ---------------------------------------------------------------------------
// DEFLATE, written from the format itself (RFC 1951): a lazy-matching LZ77
// tokenizer over a 32 KiB window with hash chains, then per-block Huffman
// coding (dynamic when it pays, static otherwise, stored when nothing pays),
// wrapped as one zlib stream. Every budget is a fixed constant.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const MAX_CHAIN = 4096;
const NICE_LEN = 258;
const BLOCK_INPUT = 262144;
const MAX_TOKENS = 60000;

function lenSymbol(len: number): number {
  if (len === 258) return 285;
  for (let s = 0; s < 28; s++) {
    if (len < LEN_BASE[s + 1]) return 257 + s;
  }
  return 284;
}

function distSymbol(dist: number): number {
  for (let s = 0; s < 29; s++) {
    if (dist < DIST_BASE[s + 1]) return s;
  }
  return 29;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >>> i) & 1);
  }
  return r;
}

// ---------------------------------------------------------------------------
// Bit writer: DEFLATE packs bits LSB-first inside each byte, but Huffman
// codes go in most-significant-bit first, so codes are bit-reversed before
// they are written.
// ---------------------------------------------------------------------------

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitbuf = 0;
  bitcnt = 0;

  constructor(capacity: number) {
    this.buf = new Uint8Array(capacity);
  }

  ensure(n: number): void {
    if (this.pos + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }

  writeBits(value: number, len: number): void {
    this.bitbuf |= (value & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }

  writeCode(code: number, len: number): void {
    this.writeBits(reverseBits(code, len), len);
  }

  align(): void {
    if (this.bitcnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// Huffman code lengths from frequencies, capped at maxLen. The tree is
// built with the two-queue method; depths past the cap are pulled back to
// it, then the length multiset is repaired in integer Kraft units until it
// is exactly complete (any multiset with Kraft <= 1 yields a valid prefix
// code by canonical assignment, and Kraft == 1 makes it complete, which
// DEFLATE requires). Oversubscription is fixed by lengthening the least
// frequent symbols; incompleteness by shortening the most frequent ones.
// ---------------------------------------------------------------------------

function buildLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const syms: number[] = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  const lengths = new Uint8Array(n);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Two-queue Huffman tree: leaves sorted by frequency, internal nodes in
  // nondecreasing order of creation.
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const nodeFreq: number[] = [];
  const nodeSym: number[] = [];
  const nodeLeft: number[] = [];
  const nodeRight: number[] = [];
  for (const s of syms) {
    nodeFreq.push(freq[s]);
    nodeSym.push(s);
    nodeLeft.push(-1);
    nodeRight.push(-1);
  }
  let q1 = 0; // next leaf
  const q2: number[] = []; // internal nodes, in creation order
  let q2h = 0;
  const takeSmallest = (): number => {
    const a = q1 < syms.length ? nodeFreq[q1] : Infinity;
    const b = q2h < q2.length ? nodeFreq[q2[q2h]] : Infinity;
    if (a <= b) return q1++;
    return q2[q2h++];
  };
  let root = -1;
  const total = syms.length;
  for (let k = 0; k < total - 1; k++) {
    const x = takeSmallest();
    const y = takeSmallest();
    const id = nodeFreq.length;
    nodeFreq.push(nodeFreq[x] + nodeFreq[y]);
    nodeSym.push(-1);
    nodeLeft.push(x);
    nodeRight.push(y);
    q2.push(id);
    root = id;
  }
  // Depths by walking the tree. NOTE: `depth` is indexed by NODE id, and
  // leaves are nodes 0..total-1 in `syms` order, so a symbol's depth is
  // depth[its index in syms], not depth[symbol] — mixing those up assigns
  // the dominant symbol a rare symbol's long code.
  const depth = new Int32Array(nodeFreq.length);
  const stack: number[] = [root];
  depth[root] = 0;
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (nodeSym[id] >= 0) continue;
    const d = depth[id] + 1;
    depth[nodeLeft[id]] = d;
    depth[nodeRight[id]] = d;
    stack.push(nodeLeft[id], nodeRight[id]);
  }
  const symDepth = new Int32Array(n);
  for (let i = 0; i < total; i++) symDepth[syms[i]] = depth[i];
  // Cap depths at maxLen, then repair the length multiset in integer Kraft
  // units (one unit = 2^-maxLen; a complete code sums to 2^maxLen). Any
  // length multiset with Kraft <= 1 yields a valid prefix code by canonical
  // assignment, and Kraft == 1 makes it complete, which DEFLATE requires.
  for (const s of syms) lengths[s] = Math.min(symDepth[s], maxLen);
  const kraftOf = (): number => {
    let k = 0;
    for (const s of syms) k += 1 << (maxLen - lengths[s]);
    return k;
  };
  const target = 1 << maxLen;
  let kraft = kraftOf();
  // Oversubscribed (capping shortened some codes): lengthen the least
  // frequent symbols that still have room, until the code fits.
  while (kraft > target) {
    let pick = -1;
    for (const s of syms) {
      if (lengths[s] >= maxLen) continue;
      if (pick === -1 || freq[s] < freq[pick] || (freq[s] === freq[pick] && lengths[s] < lengths[pick])) pick = s;
    }
    if (pick === -1) break; // cannot happen: fewer than 2^maxLen symbols
    kraft -= 1 << (maxLen - lengths[pick] - 1);
    lengths[pick]++;
  }
  // Incomplete (Kraft < 1): shorten the most frequent symbols, largest
  // fitting step first, until the code is exactly complete.
  while (kraft < target) {
    const deficit = target - kraft;
    let pick = -1;
    let step = 0;
    for (const s of syms) {
      if (lengths[s] <= 1) continue;
      const inc = 1 << (maxLen - lengths[s]);
      if (inc > deficit) continue;
      if (pick === -1 || lengths[s] > lengths[pick] || (lengths[s] === lengths[pick] && freq[s] > freq[pick])) {
        pick = s;
        step = inc;
      }
    }
    if (pick === -1) break; // cannot happen while any length > 1 remains
    kraft += step;
    lengths[pick]--;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths: codes[символ], ordered by
 *  (length, symbol) as DEFLATE requires. */
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const maxLen = Math.max(0, ...lengths);
  const count = new Int32Array(maxLen + 1);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) count[lengths[s]]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let d = 1; d <= maxLen; d++) {
    code = (code + count[d - 1]) << 1;
    next[d] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = next[l]++;
  }
  return codes;
}

// ---------------------------------------------------------------------------
// Block encoder: one deflate block from the token arrays. Dynamic Huffman
// when its exact bit cost beats static, stored when both lose to raw bytes.
// ---------------------------------------------------------------------------

function staticLitLen(s: number): number {
  return s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
}

const STATIC_LIT_LEN = new Uint8Array(286);
for (let s = 0; s < 286; s++) STATIC_LIT_LEN[s] = staticLitLen(s);
const STATIC_DIST_LEN = new Uint8Array(30).fill(5);
const STATIC_LIT_CODE = canonicalCodes(STATIC_LIT_LEN);
const STATIC_DIST_CODE = canonicalCodes(STATIC_DIST_LEN);

interface RleItem {
  sym: number;
  extra: number;
  extraLen: number;
}

function encodeBlock(
  w: BitWriter,
  tSym: Int32Array,
  tLen: Int32Array,
  tDist: Int32Array,
  tCount: number,
  isFinal: boolean,
  blockData: Uint8Array,
): void {
  const freqLit = new Uint32Array(286);
  const freqDist = new Uint32Array(30);
  for (let i = 0; i < tCount; i++) {
    const s = tSym[i];
    freqLit[s]++;
    if (tLen[i] !== 0) freqDist[distSymbol(tDist[i])]++;
  }
  freqLit[256]++; // end of block
  // A Huffman code needs at least two symbols in each alphabet.
  let litDistinct = 0;
  for (let s = 0; s < 286; s++) if (freqLit[s] > 0) litDistinct++;
  if (litDistinct < 2) {
    for (let s = 0; s < 286; s++) {
      if (s !== 256 && freqLit[s] === 0) {
        freqLit[s] = 1;
        break;
      }
    }
  }
  let distDistinct = 0;
  for (let s = 0; s < 30; s++) if (freqDist[s] > 0) distDistinct++;
  if (distDistinct === 0) freqDist[0] = 1;

  // Static cost.
  let staticBits = 3;
  for (let s = 0; s < 286; s++) staticBits += freqLit[s] * STATIC_LIT_LEN[s];
  for (let s = 0; s < 30; s++) staticBits += freqDist[s] * 5;

  // Dynamic cost.
  const litLen = buildLengths(freqLit, 15);
  const distLen = buildLengths(freqDist, 15);
  let hlit = 257;
  for (let s = 285; s >= 257; s--) {
    if (litLen[s] > 0) {
      hlit = s + 1;
      break;
    }
  }
  let hdist = 1;
  for (let s = 29; s >= 1; s--) {
    if (distLen[s] > 0) {
      hdist = s + 1;
      break;
    }
  }
  const allLens: number[] = [];
  for (let s = 0; s < hlit; s++) allLens.push(litLen[s]);
  for (let s = 0; s < hdist; s++) allLens.push(distLen[s]);
  const rle: RleItem[] = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < allLens.length && allLens[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        rle.push({ sym: 18, extra: take - 11, extraLen: 7 });
        clFreq[18]++;
        run -= take;
      }
      if (run >= 3) {
        rle.push({ sym: 17, extra: run - 3, extraLen: 3 });
        clFreq[17]++;
        run = 0;
      }
      while (run > 0) {
        rle.push({ sym: 0, extra: 0, extraLen: 0 });
        clFreq[0]++;
        run--;
      }
    } else {
      rle.push({ sym: v, extra: 0, extraLen: 0 });
      clFreq[v]++;
      i++;
      let run = 0;
      while (i + run < allLens.length && allLens[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        rle.push({ sym: 16, extra: take - 3, extraLen: 2 });
        clFreq[16]++;
        run -= take;
      }
      // A remainder of 1-2 repeats is written out as plain lengths.
      while (run > 0) {
        rle.push({ sym: v, extra: 0, extraLen: 0 });
        clFreq[v]++;
        run--;
      }
    }
  }
  let clDistinct = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clDistinct++;
  if (clDistinct < 2) {
    for (let s = 0; s < 19; s++) {
      if (clFreq[s] === 0) {
        clFreq[s] = 1;
        break;
      }
    }
  }
  const clLen = buildLengths(clFreq, 7);
  let hclen = 4;
  for (let j = 18; j >= 4; j--) {
    if (clLen[CL_ORDER[j]] > 0) {
      hclen = j + 1;
      break;
    }
  }
  let dynBits = 3 + 14 + 3 * hclen;
  for (const it of rle) dynBits += clLen[it.sym] + it.extraLen;
  for (let s = 0; s < 286; s++) dynBits += freqLit[s] * litLen[s];
  for (let s = 0; s < 30; s++) dynBits += freqDist[s] * distLen[s];

  const storedBytes = blockData.length + 5 * Math.max(1, Math.ceil(blockData.length / 65535)) + 5;
  if (Math.min(staticBits, dynBits) > storedBytes * 8) {
    // Stored blocks.
    w.writeBits(isFinal ? 1 : 0, 1);
    w.writeBits(0, 2);
    w.align();
    let at = 0;
    while (at < blockData.length || (blockData.length === 0 && at === 0)) {
      const len = Math.min(65535, blockData.length - at);
      const last = at + len >= blockData.length;
      w.ensure(5 + len);
      w.buf[w.pos++] = last ? 1 : 0;
      w.buf[w.pos++] = len & 0xff;
      w.buf[w.pos++] = (len >>> 8) & 0xff;
      w.buf[w.pos++] = ~len & 0xff;
      w.buf[w.pos++] = (~len >>> 8) & 0xff;
      w.buf.set(blockData.subarray(at, at + len), w.pos);
      w.pos += len;
      at += len;
      if (blockData.length === 0) break;
    }
    return;
  }

  const useDynamic = dynBits < staticBits;
  const litCode = useDynamic ? canonicalCodes(litLen) : STATIC_LIT_CODE;
  const distCode = useDynamic ? canonicalCodes(distLen) : STATIC_DIST_CODE;
  const litL = useDynamic ? litLen : STATIC_LIT_LEN;
  const distL = useDynamic ? distLen : STATIC_DIST_LEN;

  w.writeBits(isFinal ? 1 : 0, 1);
  if (useDynamic) {
    w.writeBits(2, 2);
    w.writeBits(hlit - 257, 5);
    w.writeBits(hdist - 1, 5);
    w.writeBits(hclen - 4, 4);
    for (let j = 0; j < hclen; j++) w.writeBits(clLen[CL_ORDER[j]], 3);
    const clCode = canonicalCodes(clLen);
    for (const it of rle) {
      w.writeCode(clCode[it.sym], clLen[it.sym]);
      if (it.extraLen > 0) w.writeBits(it.extra, it.extraLen);
    }
  } else {
    w.writeBits(1, 2);
  }
  for (let k = 0; k < tCount; k++) {
    const s = tSym[k];
    w.writeCode(litCode[s], litL[s]);
    if (tLen[k] !== 0) {
      const ls = s - 257;
      const le = LEN_EXTRA[ls];
      if (le > 0) w.writeBits(tLen[k] - LEN_BASE[ls], le);
      const ds = distSymbol(tDist[k]);
      w.writeCode(distCode[ds], distL[ds]);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.writeBits(tDist[k] - DIST_BASE[ds], de);
    }
  }
  w.writeCode(litCode[256], litL[256]);
}

// ---------------------------------------------------------------------------
// The lazy-matching tokenizer driving the block encoder.
// ---------------------------------------------------------------------------

function deflateOwn(data: Uint8Array): Uint8Array {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE);
  const prev = new Int32Array(n);
  const tSym = new Int32Array(MAX_TOKENS);
  const tLen = new Int32Array(MAX_TOKENS);
  const tDist = new Int32Array(MAX_TOKENS);
  let tCount = 0;
  const w = new BitWriter(Math.max(1024, n >> 2));

  const hashAt = (p: number): number => ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;

  const insertAt = (p: number): void => {
    if (p > n - MIN_MATCH) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p + 1;
  };

  const read32 = (p: number): number =>
    data[p] | (data[p + 1] << 8) | (data[p + 2] << 16) | (data[p + 3] << 24);

  const matchLen = (pos: number, cand: number, maxLen: number): number => {
    let len = 0;
    while (len + 4 <= maxLen) {
      if (read32(pos + len) !== read32(cand + len)) break;
      len += 4;
    }
    while (len < maxLen && data[pos + len] === data[cand + len]) len++;
    return len;
  };

  const findMatch = (pos: number): { len: number; dist: number } => {
    if (pos > n - MIN_MATCH) return { len: 0, dist: 0 };
    const h = hashAt(pos);
    let cand = head[h] - 1;
    const maxLen = Math.min(MAX_MATCH, n - pos);
    let bestLen = 0;
    let bestDist = 0;
    let chain = MAX_CHAIN;
    while (cand >= 0 && chain-- > 0) {
      const dist = pos - cand;
      if (dist > WINDOW) break;
      if (bestLen > 0 && bestLen < maxLen && data[cand + bestLen] !== data[pos + bestLen]) {
        cand = prev[cand] - 1;
        continue;
      }
      const len = matchLen(pos, cand, maxLen);
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= NICE_LEN) break;
      }
      cand = prev[cand] - 1;
    }
    return { len: bestLen, dist: bestDist };
  };

  let pos = 0;
  let blockStart = 0;
  const flush = (isFinal: boolean): void => {
    encodeBlock(w, tSym, tLen, tDist, tCount, isFinal, data.subarray(blockStart, pos));
    tCount = 0;
    blockStart = pos;
  };

  while (pos < n) {
    if (pos > n - MIN_MATCH) {
      tSym[tCount] = data[pos];
      tLen[tCount] = 0;
      tDist[tCount] = 0;
      tCount++;
      insertAt(pos);
      pos++;
    } else {
      const m1 = findMatch(pos);
      if (m1.len >= MIN_MATCH) {
        const m2 = findMatch(pos + 1);
        if (m2.len > m1.len) {
          tSym[tCount] = data[pos];
          tLen[tCount] = 0;
          tDist[tCount] = 0;
          tCount++;
          insertAt(pos);
          pos++;
        } else {
          tSym[tCount] = lenSymbol(m1.len);
          tLen[tCount] = m1.len;
          tDist[tCount] = m1.dist;
          tCount++;
          const end = pos + m1.len;
          for (let p = pos; p < end; p++) insertAt(p);
          pos = end;
        }
      } else {
        tSym[tCount] = data[pos];
        tLen[tCount] = 0;
        tDist[tCount] = 0;
        tCount++;
        insertAt(pos);
        pos++;
      }
    }
    if (pos - blockStart >= BLOCK_INPUT || tCount >= MAX_TOKENS) flush(false);
  }
  flush(true);
  w.align();
  const raw = w.bytes();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// PNG writing and the main loop.
// ---------------------------------------------------------------------------

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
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

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function compressImage(img: Decoded, id: string): Uint8Array {
  const best = screen(img.rgba, img.width, img.height);
  const mine = deflateOwn(best.data);
  const z9 = deflateSync(best.data, { level: 9 });
  if (process.env.MAKEFUN_DEBUG) {
    console.error(
      `${id} ct=${best.form.colourType} bpp=${best.form.bpp} filter=${best.choice} raw=${best.data.length} mine=${mine.length} zlib9=${z9.length} screen=${best.bytes}`,
    );
  }
  const stream = mine.length <= z9.length ? mine : new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  return pngOfForm(img.width, img.height, best.form, stream);
}

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN_DIR).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  const out = compressImage(img, id);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), out);
}
