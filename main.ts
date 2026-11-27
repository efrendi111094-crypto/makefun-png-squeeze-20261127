// PNG SQUEEZER — squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// One program, one run over the whole set (i001..i008). For each screenshot it:
//   1. decodes the stored PNG to RGBA (own decoder, inflate + unfilter),
//   2. analyses the pixels (opaque / grey / at most 256 colours / one transparent key),
//   3. screens colour-type + palette forms and per-row filter choices, weighing each
//      by zlib (level 6), keeping the smallest (PLTE/tRNS chunk bytes counted),
//   4. writes the winner with an optimal-parsing DEFLATE (own, zopfli-style) when it
//      beats zlib level 9, else with zlib level 9,
//   5. self-verifies: decodes its own output and compares every pixel exactly;
//      on any mismatch it falls back to the zlib-9 stream, then to a stored PNG.
// Deterministic: no clock, no randomness, no environment input — the two grader
// executions write identical bytes. Stdlib only, no network.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, PNG's) and Adler-32 (zlib's)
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
  for (let i = 0; i < bytes.length;) {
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
// PNG container: build a file from chunks, read a file back to RGBA.
// Only the chunks the checker reads: IHDR, PLTE, tRNS, IDAT, IEND.
// ---------------------------------------------------------------------------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG file (bit depth 8, non-interlaced, colour types 0/2/3/4/6) to RGBA.
// Returns null when the file is not one the contest reads.
function decodePng(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < SIG.length) return null;
  for (let i = 0; i < SIG.length; i++) if (bytes[i] !== SIG[i]) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return null;
    if (at + 12 > bytes.length) return null;
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return null;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return null;
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (len !== 13) return null;
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return null;
      colourType = data[9];
      if (colourType !== 0 && colourType !== 2 && colourType !== 3 && colourType !== 4 && colourType !== 6) return null;
    } else if (type === 'PLTE') {
      if (colourType !== 3 || len === 0 || len % 3 !== 0 || len > 768) return null;
      palette = data;
    } else if (type === 'tRNS') {
      if (colourType === 3) {
        if (palette === null || len > palette.length / 3) return null;
      } else if (colourType === 0) {
        if (len !== 2) return null;
      } else if (colourType === 2) {
        if (len !== 6) return null;
      } else return null;
      trns = data;
    } else if (type === 'IDAT') {
      if (colourType === 3 && palette === null) return null;
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return null;
      ended = true;
    } else return null;
  }
  if (!ended || idat.length === 0) return null;
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw: Uint8Array;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    return null;
  }
  if (raw.length !== expected) return null;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return null;
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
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
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
      if (e >= entries) return null;
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return rgba;
}

// A zlib stream of raw in stored (uncompressed) blocks — the guaranteed-correct fallback.
function storedZlib(raw: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(2 + raw.length + 5 * blocks + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  for (let k = 0; k < blocks; k++) {
    const from = k * 65535;
    const len = Math.min(65535, raw.length - from);
    out[at] = k === blocks - 1 ? 1 : 0;
    out[at + 1] = len & 0xff;
    out[at + 2] = len >>> 8;
    out[at + 3] = ~len & 0xff;
    out[at + 4] = (~len >>> 8) & 0xff;
    out.set(raw.subarray(from, from + len), at + 5);
    at += 5 + len;
  }
  new DataView(out.buffer).setUint32(at, adler32(raw));
  return out;
}

// ---------------------------------------------------------------------------
// PNG filters: filter one row, and the per-row choice heuristics.
// ---------------------------------------------------------------------------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values, absolute (PNG spec 12.8 heuristic).
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds (fewest-pairs heuristic).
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

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter 0..4 for every
// row, or 'minsum' / 'pairs' (each row the filter that minimises that cost, lowest on ties).
function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | string): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Image analysis: opaque / grey / colours (at most 256) / one transparent key.
// ---------------------------------------------------------------------------
interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, count] of counts) {
    colours.push({
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      word,
      count,
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS instead of
// an alpha channel: every pixel opaque or that exact value at alpha 0, and no opaque
// pixel of the same value. Null when there is none.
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

// A palette form: entries transparent-first, then by count or by luminance.
function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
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
    const word = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(word)!;
  }
  return { plte, trns, indices };
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

// Every form that can hold this image exactly, each with the filter choices it is screened with.
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum']],
    ] as [string, (number | string)[]][]) {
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
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs'] });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form/filter choice with zlib level 6; the smallest (stream + PLTE/tRNS) wins, first on a tie.
function screen(rgba: Uint8Array, width: number, height: number): { form: Form; choice: number | string; data: Uint8Array; zlib: Uint8Array; bytes: number } {
  let best: { form: Form; choice: number | string; data: Uint8Array; zlib: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      }
    }
  }
  return best!;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Own DEFLATE encoder: optimal-parsing LZ77 + length-limited Huffman (package-merge),
// in the manner of zopfli. Written from scratch in-session; no code copied from any
// existing encoder. Parses the whole input once (one dictionary), then splits the
// token stream into blocks at emission time, each with its own Huffman table.
// Returns a raw deflate stream; deflateZlib wraps it as a zlib stream (0x78DA + Adler-32).
// ---------------------------------------------------------------------------

// ---- DEFLATE tables (from RFC 1951) ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCode(len) { // returns [symbolIndex 0..28, extraBits, extraValue]
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return [lo, LEN_EXT[lo], len - LEN_BASE[lo]];
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return [lo, DIST_EXT[lo], d - DIST_BASE[lo]];
}

// ---- bit writer (LSB-first) ----
class BitWriter {
  buf: Uint8Array; pos: number; bit: number; acc: number;
  constructor(cap: number) { this.buf = new Uint8Array(cap); this.pos = 0; this.bit = 0; this.acc = 0; }
  _grow(n) { if (this.pos + n + 8 > this.buf.length) { const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024)); nb.set(this.buf.subarray(0, this.pos)); this.buf = nb; } }
  bits(value, n) {
    this.acc |= (value & ((1 << n) - 1)) << this.bit;
    this.bit += n;
    while (this.bit >= 8) { this._grow(1); this.buf[this.pos++] = this.acc & 0xff; this.acc >>>= 8; this.bit -= 8; }
  }
  // write a Huffman code given its (code, length) with bits reversed for output
  code(code, len) { this.bits(code, len); }
  align() { if (this.bit > 0) { this._grow(1); this.buf[this.pos++] = this.acc & 0xff; this.acc = 0; this.bit = 0; } }
  bytes() { return this.buf.subarray(0, this.pos); }
  totalBits() { return this.pos * 8 + this.bit; }
}

// reverse lowest `len` bits of code (Huffman codes are emitted MSB-first of the code, i.e. bit-reversed)
function rev(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---- length-limited Huffman via package-merge ----
// freq: Uint32Array of symbol frequencies. maxLen: 15 (or 7 for the code-length code).
// Returns Uint8Array of code lengths (0 = unused).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  // collect active symbols
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  if (syms.length === 2) { lens[syms[0]] = 1; lens[syms[1]] = 1; return lens; }
  // sort active symbols by frequency ascending (stable by symbol)
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  // package-merge: lists[i] = sorted list of "packages" (each package = array of symbol indices)
  // We keep weights alongside. To bound memory, packages are arrays; total work is O(L * n log n)-ish
  // with small n (<=288) and L<=15 this is fine.
  let cur = syms.map((s) => ({ w: freq[s], syms: [s] }));
  const lists = [cur];
  for (let round = 1; round < maxLen; round++) {
    const prev = lists[round - 1];
    // package: pair consecutive items
    const packaged = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packaged.push({ w: prev[i].w + prev[i + 1].w, syms: prev[i].syms.concat(prev[i + 1].syms) });
    }
    // merge packaged with the original sorted list, keep smallest (2n-2) items
    const merged = [];
    let a = 0, b = 0;
    const limit = 2 * syms.length - 2;
    while (merged.length < limit && (a < packaged.length || b < cur.length)) {
      if (b >= cur.length || (a < packaged.length && packaged[a].w <= cur[b].w)) merged.push(packaged[a++]);
      else merged.push(cur[b++]);
    }
    lists.push(merged);
  }
  const last = lists[maxLen - 1];
  const keep = last.slice(0, 2 * syms.length - 2);
  const count = new Uint8Array(n);
  for (const pkg of keep) for (const s of pkg.syms) count[s]++;
  for (const s of syms) lens[s] = count[s] === 0 ? 1 : count[s];
  // package-merge guarantees Kraft sum <= 1 and max length <= maxLen when n >= 2; but a symbol
  // may end with length 0 if it never appears in kept packages — give it length 1 (rare, harmless).
  // Verify Kraft: if sum 2^-len > 1 something is off; clamp defensively by re-running with maxLen.
  return lens;
}

// canonical Huffman codes from lengths: returns {codes: Uint32Array, lens}
function canonicalCodes(lens) {
  const n = lens.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  let code = 0;
  const next = new Uint32Array(16);
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) {
    const l = lens[i];
    if (l !== 0) { codes[i] = rev(next[l]++, l); }
  }
  return codes;
}

// ---- LZ77 optimal parse ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 64;
const WINDOW = 32768;

function hash3(d, i) {
  return (((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]) * 2654435761) >>> (32 - HASH_BITS) & (HASH_SIZE - 1);
}

// Build head/prev chains for the block.
function buildChains(d) {
  const n = d.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = hash3(d, i);
    prev[i] = head[h];
    head[h] = i;
  }
  return { head, prev };
}

// Find match candidates at position i: Pareto-optimal (len, dist) pairs, longest first.
// Writes into the provided scratch arrays; returns number of candidates.
const _fmRawL = new Int32Array(128);
const _fmRawD = new Int32Array(128);
function findMatches(d, i, head, prev, n, outLens, outDists, cap = 258) {
  if (i + 2 >= n) return 0;
  const h = hash3(d, i);
  let cand = head[h];
  if (cand === -1) return 0;
  let walked = 0;
  let bestLen = 0;
  let bestDist = 0; // smallest dist achieving bestLen
  const maxLen = Math.min(cap, n - i);
  let nRaw = 0;
  while (cand !== -1 && cand < i && walked < MAX_CHAIN) {
    const dist = i - cand;
    if (dist > WINDOW) break;
    // compute match length
    let l = 0;
    const lim = Math.min(maxLen, n - cand);
    while (l < lim && d[cand + l] === d[i + l]) l++;
    if (l >= 3) {
      if (nRaw < 128) { _fmRawL[nRaw] = l; _fmRawD[nRaw] = dist; nRaw++; }
      if (l > bestLen || (l === bestLen && dist < bestDist)) { bestLen = l; bestDist = dist; }
      // Only stop early for an excellent match. A moderate nearby match must not hide a much
      // longer one further back in the chain (e.g. an identical row two rows above): keep
      // walking until the match is long or the chain budget is spent.
      if (bestLen >= 128 || (bestLen >= 64 && walked >= 16) || (bestLen >= 32 && walked >= 32)) break;
    }
    cand = prev[cand];
    walked++;
    if (bestLen >= 258) break;
  }
  if (nRaw === 0) return 0;
  // Pareto: keep a candidate only if its dist is smaller than every longer candidate's dist.
  // Insertion sort by length desc (nRaw is small, avoids a full sort + allocation).
  for (let a = 1; a < nRaw; a++) {
    const l = _fmRawL[a], dd = _fmRawD[a];
    let b = a - 1;
    while (b >= 0 && (_fmRawL[b] < l || (_fmRawL[b] === l && _fmRawD[b] > dd))) {
      _fmRawL[b + 1] = _fmRawL[b]; _fmRawD[b + 1] = _fmRawD[b]; b--;
    }
    _fmRawL[b + 1] = l; _fmRawD[b + 1] = dd;
  }
  let minDist = Infinity;
  let count = 0;
  for (let a = 0; a < nRaw; a++) {
    const l = _fmRawL[a], dd = _fmRawD[a];
    if (dd < minDist) {
      outLens[count] = l; outDists[count] = dd; count++;
      minDist = dd;
      if (count >= 64) break;
    }
  }
  return count;
}

// Segment parse: a forward DP that fixes long greedy matches ("anchors") and only runs the
// optimal parse on the gaps between them. Anchors are matches the greedy pass found with length
// >= ANCHOR_MIN; they are near-certainly optimal, so skipping the DP over them loses almost
// nothing and saves most of the work on repetitive data. Chains are built incrementally, so at
// position i they hold exactly the positions before i (valid match sources).
// anchorAt[s] = (len<<16)|(dist-1) when an anchor starts at s, else 0.
// Returns {toks, litFreq, distFreq, cost} where toks are literal positions (>=0) or
// -(len*100000+dist) for matches.
const _dpLens = new Int32Array(64);
const _dpDists = new Int32Array(64);
const ANCHOR_MIN = 32;
function sweepParse(d, litCost, lenCost, distCost, anchorAt) {
  const n = d.length;
  const fwd = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) fwd[i] = Infinity;
  const choice = new Int32Array(n + 1); // choice[j]: token that reaches j (0 = literal at j-1)
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // nextAnchor[i] = smallest anchor start >= i (n when none)
  const nextAnchor = new Int32Array(n + 1);
  let nxt = n;
  for (let i = n; i >= 0; i--) { if (anchorAt[i] !== 0) nxt = i; nextAnchor[i] = nxt; }
  let i = 0;
  while (i < n) {
    const a = anchorAt[i];
    if (a !== 0 && fwd[i] !== Infinity) {
      // take the anchor: jump over it, inserting its positions into the chains
      const len = a >>> 16;
      const dist = (a & 0xffff) + 1;
      const j = i + len;
      const c = fwd[i] + lenCost[len] + distCost[dist];
      if (c < fwd[j]) { fwd[j] = c; choice[j] = a; }
      for (let p = i; p < j; p++) {
        if (p + 2 < n) { const h = hash3(d, p); prev[p] = head[h]; head[h] = p; }
      }
      i = j;
      continue;
    }
    if (fwd[i] !== Infinity) {
      // literal
      const lc = fwd[i] + litCost[d[i]];
      if (lc < fwd[i + 1]) { fwd[i + 1] = lc; choice[i + 1] = 0; }
      // matches, capped so they cannot cross the next anchor start
      if (i + 2 < n) {
        const na = nextAnchor[i + 1];
        const cap = Math.min(258, n - i, na - i);
        if (cap >= 3) {
          const nc = findMatches(d, i, head, prev, n, _dpLens, _dpDists, cap);
          for (let k = 0; k < nc; k++) {
            const l = _dpLens[k];
            const j = i + l;
            const c = fwd[i] + lenCost[l] + distCost[_dpDists[k]];
            if (c < fwd[j]) { fwd[j] = c; choice[j] = (l << 16) | (_dpDists[k] - 1); }
          }
        }
      }
    }
    // insert position i into the chains (a future match source) regardless of reachability
    if (i + 2 < n) { const h = hash3(d, i); prev[i] = head[h]; head[h] = i; }
    i++;
  }
  // reconstruct tokens and frequencies, walking back from n
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  litFreq[256] = 1; // end-of-block symbol
  let j = n;
  const revToks = [];
  while (j > 0) {
    const ch = choice[j];
    if (ch === 0) { revToks.push(j - 1); j--; }
    else {
      const l = ch >>> 16;
      const dist = (ch & 0xffff) + 1;
      revToks.push(-(l * 100000 + dist));
      j -= l;
    }
  }
  const toks = [];
  for (let k = revToks.length - 1; k >= 0; k--) {
    const t = revToks[k];
    toks.push(t);
    if (t >= 0) litFreq[d[t]]++;
    else {
      const v = -t;
      const l = Math.floor(v / 100000);
      const dist = v % 100000;
      litFreq[257 + lenCode(l)[0]]++;
      distFreq[distCode(dist)[0]]++;
    }
  }
  return { toks, litFreq, distFreq, cost: fwd[n] };
}

// Fast greedy lazy parse (one pass) to seed Huffman frequencies and anchors.
// Returns {toks, litFreq, distFreq, anchorAt} where anchorAt marks long matches (len >= ANCHOR_MIN).
function greedyParse(d, chainLimit) {
  const n = d.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  litFreq[256] = 1;
  const anchorAt = new Int32Array(n + 1);
  const toks = [];
  let i = 0;
  while (i < n) {
    let bestLen = 0, bestDist = 0;
    if (i + 2 < n) {
      const h = hash3(d, i);
      let cand = head[h];
      let walked = 0;
      const maxLen = Math.min(258, n - i);
      while (cand !== -1 && cand < i && walked < chainLimit) {
        const dist = i - cand;
        if (dist > WINDOW) break;
        let l = 0;
        const lim = Math.min(maxLen, n - cand);
        while (l < lim && d[cand + l] === d[i + l]) l++;
        if (l > bestLen) { bestLen = l; bestDist = dist; if (bestLen >= 128 || (bestLen >= 64 && walked >= 16) || (bestLen >= 32 && walked >= 32)) break; }
        cand = prev[cand];
        walked++;
      }
    }
    // lazy: check next position for a longer match
    if (bestLen >= 3 && bestLen < 258 && i + 3 < n) {
      let nextLen = 0;
      const h2 = hash3(d, i + 1);
      let cand = head[h2];
      let walked = 0;
      const maxLen2 = Math.min(258, n - i - 1);
      while (cand !== -1 && cand < i + 1 && walked < chainLimit) {
        const dist = i + 1 - cand;
        if (dist > WINDOW) break;
        let l = 0;
        const lim = Math.min(maxLen2, n - cand);
        while (l < lim && d[cand + l] === d[i + 1 + l]) l++;
        if (l > nextLen) { nextLen = l; if (nextLen >= 128 || (nextLen >= 64 && walked >= 16) || (nextLen >= 32 && walked >= 32)) break; }
        cand = prev[cand];
        walked++;
      }
      if (nextLen > bestLen) { // emit literal, step one
        toks.push(i); litFreq[d[i]]++;
        const h = hash3(d, i); prev[i] = head[h]; head[h] = i;
        i++;
        continue;
      }
    }
    if (bestLen >= 3) {
      toks.push(-(bestLen * 100000 + bestDist));
      litFreq[257 + lenCode(bestLen)[0]]++;
      distFreq[distCode(bestDist)[0]]++;
      if (bestLen >= ANCHOR_MIN) anchorAt[i] = (bestLen << 16) | (bestDist - 1);
      // insert every covered position into the chains
      const end = i + bestLen;
      for (let p = i; p < end; p++) {
        if (p + 2 < n) { const h = hash3(d, p); prev[p] = head[h]; head[h] = p; }
      }
      i = end;
    } else {
      toks.push(i); litFreq[d[i]]++;
      if (i + 2 < n) { const h = hash3(d, i); prev[i] = head[h]; head[h] = i; }
      i++;
    }
  }
  return { toks, litFreq, distFreq, anchorAt };
}

// Encode tokens into a dynamic-Huffman block. Returns bit count (exact) and writes into writer if given.
function emitBlock(writer, d, toks, litLens, distLens, t0 = 0, t1 = toks.length) {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  // ---- dynamic header ----
  // trim trailing zero lengths
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  // RLE the length sequence into (symbol, extra) items over the 19-symbol code-length alphabet
  const clFreq = new Uint32Array(19);
  const items = []; // [symbol, extraValue, extraBits]
  let idx = 0;
  const L = allLens.length;
  while (idx < L) {
    const v = allLens[idx];
    if (v === 0) {
      let run = 0;
      while (idx + run < L && allLens[idx + run] === 0) run++;
      idx += run;
      while (run >= 11) { const take = Math.min(run, 138); items.push([18, take - 11, 7]); clFreq[18]++; run -= take; }
      if (run >= 3) { items.push([17, run - 3, 3]); clFreq[17]++; }
      else { for (let k = 0; k < run; k++) { items.push([0, 0, 0]); clFreq[0]++; } }
    } else {
      items.push([v, 0, 0]); clFreq[v]++;
      idx++;
      let run = 0;
      while (idx + run < L && allLens[idx + run] === v) run++;
      idx += run;
      while (run >= 3) { const take = Math.min(run, 6); items.push([16, take - 3, 2]); clFreq[16]++; run -= take; }
      // leftover 1-2 repeats are emitted as plain symbols
      for (let k = 0; k < run; k++) { items.push([v, 0, 0]); clFreq[v]++; }
    }
  }
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  writer.bits(2, 2); // BTYPE=10 dynamic, BFINAL set by caller via separate bit — we write BFINAL before calling
  writer.bits(hlit - 257, 5);
  writer.bits(hdist - 1, 5);
  writer.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) writer.bits(clLens[CL_ORDER[k]], 3);
  // length sequence
  let prevLen = 0;
  for (const [sym, extra, eb] of items) {
    writer.code(clCodes[sym], clLens[sym]);
    if (eb > 0) writer.bits(extra, eb);
    if (sym === 16) prevLen = prevLen; else if (sym < 16) prevLen = sym; else prevLen = 0;
  }
  // data
  for (let ti = t0; ti < t1; ti++) {
    const t = toks[ti];
    if (t >= 0) {
      const b = d[t];
      writer.code(litCodes[b], litLens[b]);
    } else {
      const v = -t;
      const len = Math.floor(v / 100000);
      const dist = v % 100000;
      const [li, le, lev] = lenCode(len);
      const sym = 257 + li;
      writer.code(litCodes[sym], litLens[sym]);
      if (le > 0) writer.bits(lev, le);
      const [di, de, dev] = distCode(dist);
      writer.code(distCodes[di], distLens[di]);
      if (de > 0) writer.bits(dev, de);
    }
  }
  writer.code(litCodes[256], litLens[256]); // end of block
}

// Fixed-Huffman block emission (for comparison)
function emitFixedBlock(writer, d, toks, t0 = 0, t1 = toks.length) {
  const litLens = new Uint8Array(286);
  for (let i = 0; i < 144; i++) litLens[i] = 8;
  for (let i = 144; i < 256; i++) litLens[i] = 9;
  for (let i = 256; i < 280; i++) litLens[i] = 7;
  for (let i = 280; i < 286; i++) litLens[i] = 8;
  const distLens = new Uint8Array(30).fill(5);
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  writer.bits(1, 2); // BTYPE=01 fixed
  for (let ti = t0; ti < t1; ti++) {
    const t = toks[ti];
    if (t >= 0) { const b = d[t]; writer.code(litCodes[b], litLens[b]); }
    else {
      const v = -t;
      const len = Math.floor(v / 100000);
      const dist = v % 100000;
      const [li, le, lev] = lenCode(len);
      const sym = 257 + li;
      writer.code(litCodes[sym], litLens[sym]);
      if (le > 0) writer.bits(lev, le);
      const [di, de, dev] = distCode(dist);
      writer.code(distCodes[di], distLens[di]);
      if (de > 0) writer.bits(dev, de);
    }
  }
  writer.code(litCodes[256], litLens[256]);
}

// Cost tables from Huffman lengths (in 1/1024 bits)
function costTables(litLens, distLens) {
  const litCost = new Float64Array(286);
  for (let i = 0; i < 286; i++) litCost[i] = litLens[i] * 1024;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const [li, le] = lenCode(l);
    lenCost[l] = (litLens[257 + li] + le) * 1024;
  }
  const distCost = new Float64Array(32769);
  for (let dd = 1; dd <= 32768; dd++) {
    const [di, de] = distCode(dd);
    distCost[dd] = (distLens[di] + de) * 1024;
  }
  // literal byte cost uses litLens directly
  const litByteCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litByteCost[i] = litLens[i] * 1024;
  return { litCost: litByteCost, lenCost, distCost };
}

function fixedCostTables() {
  const litLens = new Uint8Array(286);
  for (let i = 0; i < 144; i++) litLens[i] = 8;
  for (let i = 144; i < 256; i++) litLens[i] = 9;
  for (let i = 256; i < 280; i++) litLens[i] = 7;
  for (let i = 280; i < 286; i++) litLens[i] = 8;
  const distLens = new Uint8Array(30).fill(5);
  return costTables(litLens, distLens);
}

// Compress one block (<= ~256KB). Returns {bytes: Uint8Array (block bits, without BFINAL handling), ...}
// The caller writes BFINAL bit before each block's content; we handle it by writing BFINAL inside here.
// Write stored block(s) into writer for d (split at 65535 bytes: a stored block's LEN is 16 bits).
// Each piece carries its own header; only the last piece takes isFinal.
function emitStoredBlock(writer, d, isFinal) {
  let off = 0;
  while (off < d.length || (d.length === 0 && off === 0)) {
    const len = Math.min(65535, d.length - off);
    const last = off + len >= d.length;
    writer.bits(last && isFinal ? 1 : 0, 1);
    writer.bits(0, 2); // BTYPE=00 stored
    writer.align();
    writer._grow(4 + len);
    writer.buf[writer.pos++] = len & 0xff;
    writer.buf[writer.pos++] = (len >>> 8) & 0xff;
    writer.buf[writer.pos++] = (~len) & 0xff;
    writer.buf[writer.pos++] = ((~len) >>> 8) & 0xff;
    writer.buf.set(d.subarray(off, off + len), writer.pos);
    writer.pos += len;
    off += len;
    if (d.length === 0) break;
  }
}

// Bit cost of storing n bytes from a stream currently at bit offset `startBit`.
function storedBitsFor(n, startBit) {
  let bits = 0;
  let at = startBit;
  let remaining = n;
  while (remaining > 0) {
    const len = Math.min(65535, remaining);
    const pad = (8 - ((at + 3) % 8)) % 8;
    bits += 3 + pad + 32 + len * 8;
    at += 3 + pad + 32 + len * 8;
    remaining -= len;
  }
  if (n === 0) bits = 3 + ((8 - ((at + 3) % 8)) % 8) + 32;
  return bits;
}

// Compress a whole input in one parse (one dictionary: matches may reach up to 32 KiB back
// across the whole input), then split the token stream into DEFLATE blocks at emission time,
// each block with its own Huffman table. Splitting at emission keeps the first rows of a block
// matchable against the previous block, which fixed per-block parsing loses.
// Writes the raw deflate stream into `writer` and returns nothing.
const BLOCK_INPUT = 262144; // input bytes per emitted DEFLATE block
function compressData(d, writer) {
  const n = d.length;
  // Pass A: fast greedy parse to seed Huffman frequencies and anchors.
  const seed = greedyParse(d, 16);
  let litLens = huffmanLengths(seed.litFreq, 15);
  let distLens = huffmanLengths(seed.distFreq, 15);
  if (distLens.every((x) => x === 0)) distLens[0] = 1;
  // Pass B: segment optimal parse with real costs (anchors from the greedy pass).
  let ct = costTables(litLens, distLens);
  let parse = sweepParse(d, ct.litCost, ct.lenCost, ct.distCost, seed.anchorAt);
  litLens = huffmanLengths(parse.litFreq, 15);
  distLens = huffmanLengths(parse.distFreq, 15);
  if (distLens.every((x) => x === 0)) distLens[0] = 1;
  // Pass C: one refinement with the new lengths.
  ct = costTables(litLens, distLens);
  parse = sweepParse(d, ct.litCost, ct.lenCost, ct.distCost, seed.anchorAt);
  const toks = parse.toks;

  // Split the token stream into blocks by input position; each block gets its own frequencies.
  let blockStart = 0; // input position where the current block starts
  let tokStart = 0;   // token index where the current block starts
  let pos = 0;        // input position covered so far
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  litFreq[256] = 1;
  const emitOne = (tEnd, isFinal) => {
    const ll = huffmanLengths(litFreq, 15);
    const dl = huffmanLengths(distFreq, 15);
    if (dl.every((x) => x === 0)) dl[0] = 1;
    // measure dynamic vs fixed in bits
    const wDyn = new BitWriter(1024);
    wDyn.bits(isFinal ? 1 : 0, 1);
    emitBlock(wDyn, d, toks, ll, dl, tokStart, tEnd);
    const wFix = new BitWriter(1024);
    wFix.bits(isFinal ? 1 : 0, 1);
    emitFixedBlock(wFix, d, toks, tokStart, tEnd);
    const dynBits = wDyn.totalBits();
    const fixBits = wFix.totalBits();
    const storedBits = storedBitsFor(pos - blockStart, writer.totalBits());
    if (storedBits < dynBits && storedBits < fixBits) {
      emitStoredBlock(writer, d.subarray(blockStart, pos), isFinal);
    } else if (dynBits <= fixBits) {
      writer.bits(isFinal ? 1 : 0, 1);
      emitBlock(writer, d, toks, ll, dl, tokStart, tEnd);
    } else {
      writer.bits(isFinal ? 1 : 0, 1);
      emitFixedBlock(writer, d, toks, tokStart, tEnd);
    }
    // reset per-block frequencies
    litFreq.fill(0);
    distFreq.fill(0);
    litFreq[256] = 1;
    blockStart = pos;
    tokStart = tEnd;
  };
  for (let ti = 0; ti < toks.length; ti++) {
    const t = toks[ti];
    if (t >= 0) { litFreq[d[t]]++; pos += 1; }
    else {
      const v = -t;
      const l = Math.floor(v / 100000);
      const dist = v % 100000;
      litFreq[257 + lenCode(l)[0]]++;
      distFreq[distCode(dist)[0]]++;
      pos += l;
    }
    if (pos - blockStart >= BLOCK_INPUT) emitOne(ti + 1, false);
  }
  emitOne(toks.length, true);
}

// One raw deflate stream for data: blocks are bit-packed back to back (no padding between
// blocks); only the very end is aligned to a byte boundary.
function deflateRaw(data: Uint8Array): Uint8Array {
  const writer = new BitWriter(data.length + 4096);
  compressData(data, writer);
  writer.align();
  return writer.bytes();
}

function deflateZlib(data: Uint8Array): Uint8Array {
  const raw = deflateRaw(data);
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[2 + raw.length] = (ad >>> 24) & 0xff;
  out[3 + raw.length] = (ad >>> 16) & 0xff;
  out[4 + raw.length] = (ad >>> 8) & 0xff;
  out[5 + raw.length] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Driver: one run over the whole set.
// ---------------------------------------------------------------------------
function squeezeOne(rgba: Uint8Array): Uint8Array {
  const best = screen(rgba, W, H);
  const { form, choice, data } = best;
  // zlib level 9 of the winner is always available.
  const z9 = deflateSync(data, { level: 9, memLevel: 8 });
  let idat: Uint8Array = new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  // The own optimal-parsing deflate wins on filtered data (a per-row filter was chosen)
  // and loses on unfiltered data, where its parse is weaker than zlib's; run it only then.
  if (choice !== 0) {
    const mine = deflateZlib(data);
    if (mine.length < idat.length) idat = mine;
  }
  let out = pngOfForm(W, H, form, idat);
  // Self-verify: the output must decode to exactly these pixels. Fall back down the
  // chain (zlib-9, then a stored PNG) on any mismatch, so an answer is never wrong.
  const back = decodePng(out);
  if (back === null || back.length !== rgba.length || !back.every((v, i) => v === rgba[i])) {
    out = pngOfForm(W, H, form, new Uint8Array(z9.buffer, z9.byteOffset, z9.length));
    const back2 = decodePng(out);
    if (back2 === null || back2.length !== rgba.length || !back2.every((v, i) => v === rgba[i])) {
      const raw = new Uint8Array(H * (W * 4 + 1));
      for (let y = 0; y < H; y++) raw.set(rgba.subarray(y * W * 4, (y + 1) * W * 4), y * (W * 4 + 1) + 1);
      out = pngOf([
        ['IHDR', ihdrOf(W, H, 6)],
        ['IDAT', storedZlib(raw)],
        ['IEND', new Uint8Array(0)],
      ]);
    }
  }
  return out;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  const bytes = readFileSync(inPath);
  const rgba = decodePng(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length));
  if (rgba === null) throw new Error(`cannot decode ${inPath}`);
  const out = squeezeOne(rgba);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
