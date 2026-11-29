'use strict';
// PNG Squeeze v2 — smallest-lossless-PNG codec, written fresh.
// Reads /input/<id>/image.png (1280x720 RGBA), writes the smallest lossless
// PNG to /output/<id>/image.png. Node 22, stdlib only.
// Method: per-image colour-form choice (palette / grey / RGB / RGBA, with
// tRNS keys), per-row filter choice (0 / minsum, plus a brute-force 2-row
// lookahead on grey / grey-alpha / RGBA forms where minimum-sum is weak),
// then a custom DEFLATE encoder: length-limited Huffman (package-
// merge), lazy matching, and a DP optimal parser (zopfli-style) on
// minsum/brute-filtered channel data. A stock-zlib-9 fallback guards the
// round-trip self-check.
import { inflateSync, deflateSync } from 'node:zlib';
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// PNG Squeeze v2 — smallest-lossless-PNG codec, written fresh.
// Colour forms, palette orders, PNG filters (incl. per-row brute force).


function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); return; }
  if (type === 2) { for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0); return; }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
/** Filter a whole image; choose = 0..4, 'minsum', 'pairs', or an explicit per-row array. */
function filterImage(samples, width, height, bpp, choose) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const dst = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    let type;
    if (choose === 'minsum') {
      let best = Infinity; type = 0;
      for (let t = 0; t < 5; t++) { filterRow(t, cur, prev, bpp, trial[t]); const s = signedSum(trial[t]); if (s < best) { best = s; type = t; } }
      dst.set(trial[type]);
    } else if (choose === 'pairs') {
      // For each pair of adjacent rows, choose the filter pair minimising the
      // summed absolute residuals of both rows (a cheap 2-row lookahead).
      let best = Infinity; type = 0;
      const next = y + 1 < height ? samples.subarray((y + 1) * stride, (y + 2) * stride) : null;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        let s = signedSum(trial[t]);
        if (next) {
          let best2 = Infinity;
          for (let u = 0; u < 5; u++) { filterRow(u, next, cur, bpp, trial[u]); const s2 = signedSum(trial[u]); if (s2 < best2) best2 = s2; }
          s += best2;
        }
        if (s < best) { best = s; type = t; }
      }
      dst.set(trial[type]);
    } else if (Array.isArray(choose)) {
      type = choose[y];
      filterRow(type, cur, prev, bpp, dst);
    } else {
      type = choose;
      filterRow(type, cur, prev, bpp, dst);
    }
    raw[y * (stride + 1)] = type;
  }
  return raw;
}
/**
 * Brute-force per-row filter choice: for each row, try all 5 filters and keep the
 * one whose zlib-level-4 compression (with the previous 32KB of filtered data as
 * dictionary) is smallest. Returns a per-row filter array.
 */
function bruteFilters(samples, width, height, bpp) {
  const stride = width * bpp;
  const rows = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  const choose = new Uint8Array(height);
  const dict = Buffer.alloc(0);
  let ctx = Buffer.alloc(0); // previous 32KB of chosen filtered rows
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity, bt = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const comp = deflateSync(Buffer.from(trial[t]), { level: 4, dictionary: ctx });
      if (comp.length < best) { best = comp.length; bt = t; }
    }
    choose[y] = bt;
    rows[y * (stride + 1)] = bt;
    rows.set(trial[bt], y * (stride + 1) + 1);
    // Update context: keep the last 32768 bytes of chosen filtered rows.
    const rowBytes = rows.subarray(y * (stride + 1), (y + 1) * (stride + 1));
    ctx = Buffer.concat([ctx, Buffer.from(rowBytes)]);
    if (ctx.length > 32768) ctx = ctx.subarray(ctx.length - 32768);
  }
  return { choose, raw: rows };
}

/** Analyse one RGBA image. Returns stats + candidate forms. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const counts = new Map();
  let grey = true, opaque = true;
  const alphaVals = new Set();
  for (let d = 0; d < rgba.length; d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (r !== g || r !== b) grey = false;
    if (a !== 255) opaque = false;
    alphaVals.add(a);
    const w = (r << 24) | (g << 16) | (b << 8) | a;
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  // Transparent-key check: all non-opaque pixels share one RGBA value, and no
  // opaque pixel has that RGB value. Semi-transparent pixels (0 < a < 255)
  // disqualify the tRNS trick (tRNS can only mark fully transparent).
  let trnsKey = null;
  if (!opaque) {
    const nonOpaque = new Map();
    const opaqueRgb = new Set();
    let semi = false;
    for (let d = 0; d < rgba.length; d += 4) {
      const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
      if (a === 0) nonOpaque.set((r << 16) | (g << 8) | b, (nonOpaque.get((r << 16) | (g << 8) | b) || 0) + 1);
      else if (a === 255) opaqueRgb.add((r << 16) | (g << 8) | b);
      else semi = true;
    }
    if (!semi && nonOpaque.size === 1) {
      const [rgb] = [...nonOpaque.keys()];
      if (!opaqueRgb.has(rgb)) trnsKey = rgb;
    }
  }
  return { n, counts, grey, opaque, alphaVals: alphaVals.size, trnsKey };
}

/** Palette orderings. colors: array of 32-bit RGBA words. counts: Map word->freq. */
function paletteOrders(colors, counts) {
  const byCount = [...colors].sort((a, b) => (counts.get(b) - counts.get(a)) || (a - b));
  const lum = (w) => 0.299 * ((w >>> 24) & 0xff) + 0.587 * ((w >>> 16) & 0xff) + 0.114 * ((w >>> 8) & 0xff);
  const byLum = [...colors].sort((a, b) => lum(a) - lum(b) || (a - b));
  // Greedy nearest-neighbour path through colour space (start = most frequent).
  const dist2 = (a, b) => {
    const dr = ((a >>> 24) & 0xff) - ((b >>> 24) & 0xff);
    const dg = ((a >>> 16) & 0xff) - ((b >>> 16) & 0xff);
    const db = ((a >>> 8) & 0xff) - ((b >>> 8) & 0xff);
    const da = (a & 0xff) - (b & 0xff);
    return dr * dr + dg * dg + db * db + da * da;
  };
  function greedyStart(start) {
    const remaining = new Set(colors);
    const order = [];
    let cur = start;
    order.push(cur); remaining.delete(cur);
    while (remaining.size > 0) {
      let best = null, bestD = Infinity;
      for (const c of remaining) { const d = dist2(cur, c); if (d < bestD) { bestD = d; best = c; } }
      order.push(best); remaining.delete(best); cur = best;
    }
    return order;
  }
  const greedyHi = greedyStart(byCount[0]); // start from the most frequent colour
  return { byCount, byLum, greedyHi };
}

/** Build the sample array (per-pixel values) for a form. Returns {samples, bpp, colourType, palette, trns}. */
function buildForm(rgba, form) {
  const n = rgba.length >>> 2;
  if (form.kind === 'palette') {
    const lut = new Map(form.order.map((c, i) => [c, i]));
    const samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      samples[i] = lut.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
    }
    const palette = new Uint8Array(form.order.length * 3);
    const trns = new Uint8Array(form.order.length);
    let hasTrns = false;
    for (let e = 0; e < form.order.length; e++) {
      const w = form.order[e];
      palette[e * 3] = (w >>> 24) & 0xff;
      palette[e * 3 + 1] = (w >>> 16) & 0xff;
      palette[e * 3 + 2] = (w >>> 8) & 0xff;
      trns[e] = w & 0xff;
      if ((w & 0xff) !== 255) hasTrns = true;
    }
    // Trim trailing opaque tRNS entries (decoder treats missing entries as opaque).
    let trnsLen = trns.length;
    while (trnsLen > 0 && trns[trnsLen - 1] === 255) trnsLen--;
    return { samples, bpp: 1, colourType: 3, palette, trns: hasTrns ? trns.subarray(0, Math.max(1, trnsLen)) : null };
  }
  if (form.kind === 'grey') {
    const samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
    let trns = null;
    if (form.trnsKey !== undefined && form.trnsKey !== null) {
      // Grey tRNS key is a single grey sample (the red channel of the key RGB).
      trns = new Uint8Array([0, (form.trnsKey >>> 16) & 0xff]);
    }
    return { samples, bpp: 1, colourType: 0, palette: null, trns };
  }
  if (form.kind === 'greyalpha') {
    const samples = new Uint8Array(n * 2);
    for (let i = 0, s = 0, d = 0; i < n; i++, d += 4) { samples[s++] = rgba[d]; samples[s++] = rgba[d + 3]; }
    return { samples, bpp: 2, colourType: 4, palette: null, trns: null };
  }
  if (form.kind === 'rgb') {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, d += 4) { samples[s++] = rgba[d]; samples[s++] = rgba[d + 1]; samples[s++] = rgba[d + 2]; }
    let trns = null;
    if (form.trnsKey !== undefined && form.trnsKey !== null) {
      const k = form.trnsKey;
      trns = new Uint8Array([0, (k >>> 16) & 0xff, 0, (k >>> 8) & 0xff, 0, k & 0xff]);
    }
    return { samples, bpp: 3, colourType: 2, palette: null, trns };
  }
  // rgba
  return { samples: new Uint8Array(rgba), bpp: 4, colourType: 6, palette: null, trns: null };
}

// ---- PNG assembly (my own CRC-32 / chunk writer) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
// PNG decoder (written fresh for png-squeeze v2; standard PNG decode: chunks,
// CRC check, zlib inflate, unfilter, expand to RGBA). Handles colour types
// 0/2/3/4/6, bit depth 8, non-interlaced, PLTE + tRNS.
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNK_TYPES = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) return { ok: false, why: 'not bytes' };
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return { ok: false, why: 'bad signature' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let idatDone = false, ended = false;
  while (at < bytes.length) {
    if (ended) return { ok: false, why: 'bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'chunk cut short' };
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return { ok: false, why: 'chunk length out of range' };
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return { ok: false, why: 'bad chunk type' };
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return { ok: false, why: 'CRC fail ' + type };
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNK_TYPES.includes(type)) return { ok: false, why: 'chunk ' + type };
    if (header === null && type !== 'IHDR') return { ok: false, why: 'first chunk not IHDR' };
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) return { ok: false, why: 'bad IHDR' };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) return { ok: false, why: 'zero size' };
      if (header.depth !== 8) return { ok: false, why: 'depth ' + header.depth };
      if (!Object.hasOwn(CHANNELS, header.colourType)) return { ok: false, why: 'colour type ' + header.colourType };
      if (header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) return { ok: false, why: 'unsupported IHDR flags' };
    } else if (type === 'PLTE') {
      if (palette !== null || header.colourType !== 3 || idat.length > 0) return { ok: false, why: 'bad PLTE' };
      if (len === 0 || len % 3 !== 0 || len > 768) return { ok: false, why: 'bad PLTE length' };
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) return { ok: false, why: 'bad tRNS' };
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) return { ok: false, why: 'bad tRNS palette' };
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return { ok: false, why: 'bad tRNS length' };
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return { ok: false, why: 'tRNS sample >255' };
      } else return { ok: false, why: 'tRNS with colour type ' + ct };
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return { ok: false, why: 'IDAT not in a row' };
      if (header.colourType === 3 && palette === null) return { ok: false, why: 'IDAT before PLTE' };
      idat.push(data);
    } else {
      if (len !== 0) return { ok: false, why: 'IEND not empty' };
      ended = true;
    }
  }
  if (!ended) return { ok: false, why: 'no IEND' };
  if (idat.length === 0) return { ok: false, why: 'no IDAT' };
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (e) {
    return { ok: false, why: 'inflate: ' + String(e && e.message).split('\n')[0] };
  }
  if (raw.length !== expected) return { ok: false, why: 'inflate length ' + raw.length + ' != ' + expected };
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return { ok: false, why: 'filter ' + ft };
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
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
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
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
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return { ok: false, why: 'palette index ' + e };
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}
// Custom DEFLATE (optimal-parse style, written fresh for png-squeeze v2).
// Bit writer (LSB-first), length-limited Huffman via package-merge, canonical codes.
// No dependencies; plain JavaScript in a .ts file (erasable syntax only).
'use strict';

// Length codes 257..285: [base length, extra bits]
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
// Distance codes 0..29: [base distance, extra bits]
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];

function lenCodeOf(len) {
  // length 3..258 -> code 257..285
  if (len === 258) return 28;
  for (let c = 0; c < 28; c++) {
    if (len < LEN_BASE[c + 1]) return c;
  }
  return 28;
}
function distCodeOf(dist) {
  for (let c = 0; c < 29; c++) {
    if (dist < DIST_BASE[c + 1]) return c;
  }
  return 29;
}

/** Bit writer: accumulates bits LSB-first into a growing byte array. */
export class BitWriter {
  constructor() { this.bytes = []; this.bitbuf = 0; this.bitcnt = 0; }
  writeBits(value, count) {
    this.bitbuf |= (value & ((count === 32 ? 0xffffffff : (1 << count) - 1))) << this.bitcnt;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  writeCode(code, len) { this.writeBits(code, len); }
  alignToByte() {
    if (this.bitcnt > 0) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
  get length() { return this.bytes.length + (this.bitcnt > 0 ? 1 : 0); }
  toUint8() {
    this.alignToByte();
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Length-limited Huffman code lengths by package-merge.
 * freqs: array of frequencies (zeros allowed). maxLen: e.g. 15 (7 for the code-length code).
 * Returns Uint8Array of lengths (0 = unused). Deterministic: ties broken by symbol index.
 * Special cases: 0 symbols -> all 0; 1 symbol -> length 1.
 */
function packageMergeLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  // Singletons sorted by (freq, symbol).
  const singles = syms.map((s) => ({ w: freqs[s], syms: [s] }));
  singles.sort((a, b) => (a.w - b.w) || (a.syms[0] - b.syms[0]));
  let prev = [];
  for (let level = 0; level < maxLen; level++) {
    // Merge prev (sorted by w) with singles (sorted by w), stable: singles first on ties.
    const merged = [];
    let i = 0, j = 0;
    while (i < singles.length && j < prev.length) {
      const a = singles[i], b = prev[j];
      if (a.w < b.w || (a.w === b.w && true)) { merged.push(a); i++; }
      else { merged.push(b); j++; }
    }
    while (i < singles.length) merged.push(singles[i++]);
    while (j < prev.length) merged.push(prev[j++]);
    // Package adjacent pairs; a leftover odd item is dropped.
    const next = [];
    for (let k = 0; k + 1 < merged.length; k += 2) {
      next.push({ w: merged[k].w + merged[k + 1].w, syms: merged[k].syms.concat(merged[k + 1].syms) });
    }
    prev = next;
    if (prev.length === 0) break;
  }
  for (const pkg of prev) for (const s of pkg.syms) lengths[s]++;
  // Any symbol that got length 0 but has freq > 0 (can happen when maxLen is small
  // relative to symbol count) gets length maxLen; then fix Kraft overflow by
  // lengthening the longest codes is unnecessary: package-merge guarantees Kraft <= 1
  // when it completes; guard anyway.
  for (const s of syms) if (lengths[s] === 0) lengths[s] = maxLen;
  return lengths;
}

/** Canonical Huffman codes from lengths: returns {codes, lengths} with codes as bit-reversed values ready to write LSB-first. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Uint16Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    codes[i] = reverseBits(nextCode[len]++, len);
  }
  return { codes, lengths, maxLen };
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

/** Fixed Huffman tables (RFC 1951) as canonical codes. */
function fixedTables() {
  const litLen = new Uint8Array(288);
  for (let i = 0; i < 144; i++) litLen[i] = 8;
  for (let i = 144; i < 256; i++) litLen[i] = 9;
  for (let i = 256; i < 280; i++) litLen[i] = 7;
  for (let i = 280; i < 288; i++) litLen[i] = 8;
  const distLen = new Uint8Array(30).fill(5);
  return { lit: canonicalCodes(litLen), dist: canonicalCodes(distLen) };
}

// ---- Dynamic-block header (code-length code + RLE of lengths) ----

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** RLE-encode the concatenated lit+dist code lengths into code-length symbols. Returns {syms, extras}. */
function rleLengths(lengths) {
  const syms = [];
  const extras = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    let run = 1;
    while (i + run < n && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        syms.push(18); extras.push(take - 11); left -= take;
      }
      if (left >= 3) { syms.push(17); extras.push(left - 3); left = 0; }
      while (left > 0) { syms.push(0); extras.push(0); left--; }
    } else {
      syms.push(v); extras.push(0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        syms.push(16); extras.push(take - 3); left -= take;
      }
      while (left > 0) { syms.push(v); extras.push(0); left--; }
    }
    i += run;
  }
  return { syms, extras };
}

/** Write a dynamic block's header (BTYPE + HLIT/HDIST/HCLEN + code-length code + RLE lengths) into w. */
function writeDynamicHeader(w, litLengths, distLengths) {
  // Trim trailing zero lengths (lit: at least 257 codes; dist: at least 1).
  let hlit = 257;
  for (let i = 257; i < 288; i++) if (litLengths[i] > 0) hlit = i + 1;
  let hdist = 1;
  for (let i = 1; i < 30; i++) if (distLengths[i] > 0) hdist = i + 1;
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) all.push(distLengths[i]);
  const { syms, extras } = rleLengths(all);
  // Code-length code frequencies.
  const clFreq = new Uint32Array(19);
  for (const s of syms) clFreq[s]++;
  let clLengths = packageMergeLengths(clFreq, 7);
  // The code-length code needs at least 2 nonzero lengths (a single-symbol code is
  // not a valid prefix code here); add a dummy length-1 symbol if needed.
  let nz = 0;
  for (let i = 0; i < 19; i++) if (clLengths[i] > 0) nz++;
  if (nz === 1) {
    for (let i = 0; i < 19; i++) if (clLengths[i] === 0) { clLengths[i] = 1; break; }
  }
  const cl = canonicalCodes(clLengths);
  let hclen = 4;
  for (let i = 4; i < 19; i++) if (clLengths[CL_ORDER[i]] > 0) hclen = i + 1;
  w.writeBits(2, 2); // BTYPE = 10 dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.writeBits(clLengths[CL_ORDER[i]], 3);
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    w.writeCode(cl.codes[s], clLengths[s]);
    if (s === 16) w.writeBits(extras[k], 2);
    else if (s === 17) w.writeBits(extras[k], 3);
    else if (s === 18) w.writeBits(extras[k], 7);
  }
}

/** Bit length of the dynamic header (BTYPE + everything before the symbols). */
function dynamicHeaderBits(litLengths, distLengths) {
  const w = new BitWriter();
  writeDynamicHeader(w, litLengths, distLengths);
  return w.bytes.length * 8 + w.bitcnt;
}

/** Encode one dynamic block's header + symbols into w (caller writes BFINAL first). */
function writeDynamicBlock(w, litLengths, distLengths, ops) {
  writeDynamicHeader(w, litLengths, distLengths);
  const lit = canonicalCodes(litLengths);
  const dist = canonicalCodes(distLengths);
  writeOps(w, ops, lit, dist);
  return { lit, dist };
}

/** Write the ops of one block (ending with symbol 256) using the given tables. */
function writeOps(w, ops, lit, dist) {
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    w.writeCode(lit.codes[op.sym], lit.lengths[op.sym]);
    if (op.sym >= 257 && op.sym <= 285) {
      const c = op.sym - 257;
      if (LEN_EXTRA[c] > 0) w.writeBits(op.extra, LEN_EXTRA[c]);
      w.writeCode(dist.codes[op.dist], dist.lengths[op.dist]);
      if (DIST_EXTRA[op.dist] > 0) w.writeBits(op.distExtra, DIST_EXTRA[op.dist]);
    }
  }
  w.writeCode(lit.codes[256], lit.lengths[256]); // end of block
}

/** Bit cost of emitting ops with given length tables (header excluded). */
function opsBitCost(ops, litLengths, distLengths) {
  let bits = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    bits += litLengths[op.sym];
    if (op.sym >= 257 && op.sym <= 285) {
      const c = op.sym - 257;
      bits += LEN_EXTRA[c] + distLengths[op.dist] + DIST_EXTRA[op.dist];
    }
  }
  bits += litLengths[256];
  return bits;
}

/** Fixed-Huffman block: write BTYPE=01 + ops with the fixed tables. Returns bits used. */
function writeFixedBlock(w, ops) {
  const f = fixedTables();
  w.writeBits(1, 2); // BTYPE = 01
  writeOps(w, ops, f.lit, f.dist);
  return opsBitCost(ops, f.lit.lengths, f.dist.lengths);
}

// ---- LZ77 parser: hash chains + cost-based lazy matching ----

function matchCost(len, dist, lenCost, distCost) {
  const lc = lenCodeOf(len);
  const dc = distCodeOf(dist);
  return lenCost[lc] + LEN_EXTRA[lc] + distCost[dc] + DIST_EXTRA[dc];
}

/** Growable op list: sym (0-285), extra (length extra bits), dist (0-29, 255 = literal), distExtra. */
export class OpList {
  constructor(capacity) {
    this.cap = Math.max(1024, capacity | 0);
    this.sym = new Uint16Array(this.cap);
    this.extra = new Uint16Array(this.cap);
    this.dist = new Uint8Array(this.cap);
    this.distExtra = new Uint16Array(this.cap);
    this.n = 0;
  }
  _grow() {
    const nc = this.cap * 2;
    const ns = new Uint16Array(nc), ne = new Uint16Array(nc), nd = new Uint8Array(nc), nde = new Uint16Array(nc);
    ns.set(this.sym); ne.set(this.extra); nd.set(this.dist); nde.set(this.distExtra);
    this.sym = ns; this.extra = ne; this.dist = nd; this.distExtra = nde; this.cap = nc;
  }
  pushLiteral(b) {
    if (this.n >= this.cap) this._grow();
    this.sym[this.n] = b; this.extra[this.n] = 0; this.dist[this.n] = 255; this.distExtra[this.n] = 0; this.n++;
  }
  pushMatch(len, dist) {
    if (this.n >= this.cap) this._grow();
    const lc = lenCodeOf(len);
    const dc = distCodeOf(dist);
    this.sym[this.n] = 257 + lc;
    this.extra[this.n] = len - LEN_BASE[lc];
    this.dist[this.n] = dc;
    this.distExtra[this.n] = dist - DIST_BASE[dc];
    this.n++;
  }
  get length() { return this.n; }
  // View as the op objects writeOps expects (materialised lazily per block).
  sliceOps(from, to) {
    const out = [];
    for (let i = from; i < to; i++) {
      out.push({ sym: this.sym[i], extra: this.extra[i], dist: this.dist[i], distExtra: this.distExtra[i] });
    }
    return out;
  }
}

class Matcher {
  constructor(data) {
    this.data = data;
    this.n = data.length;
    this.head = new Int32Array(1 << 15).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.inserted = 0;
  }
  hashAt(i) {
    const d = this.data;
    return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff;
  }
  insertUpTo(i) {
    while (this.inserted < i) {
      const p = this.inserted;
      if (p + 2 < this.n) {
        const h = this.hashAt(p);
        this.prev[p] = this.head[h];
        this.head[h] = p;
      }
      this.inserted++;
    }
  }
  longest(i, maxChain) {
    const d = this.data, n = this.n;
    if (i + 2 >= n) return { len: 0, dist: 0 };
    const h = this.hashAt(i);
    let cand = this.head[h];
    let bestLen = 2, bestDist = 0;
    let chain = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && chain < maxChain) {
      chain++;
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen < maxLen && d[cand + bestLen] !== d[i + bestLen]) { cand = this.prev[cand]; continue; }
      let len = 0;
      while (len < maxLen && d[cand + len] === d[i + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= maxLen) break;
      }
      cand = this.prev[cand];
    }
    return { len: bestLen >= 3 ? bestLen : 0, dist: bestDist };
  }
}

/**
 * Cost-based lazy parse of data.
 * litCost[256], lenCost[29] (indexed by length code), distCost[30] are bit costs.
 * mode: 'cost' = compare raw bit costs (flawed: ignores coverage);
 *       'length' = zlib rule: take the pending match unless the next match is longer;
 *       'greedy' = take the longest match at once, no lookahead.
 * Returns an OpList.
 */
function lazyParse(data, litCost, lenCost, distCost, maxChain, mode = 'length') {
  const n = data.length;
  const m = new Matcher(data);
  const ops = new OpList(Math.max(1024, n >>> 1));
  let i = 0;
  let pending = null; // {len, dist} match starting at i-1
  while (i < n) {
    m.insertUpTo(i);
    const cur = m.longest(i, maxChain);
    if (mode === 'greedy') {
      if (cur.len >= 3) { ops.pushMatch(cur.len, cur.dist); i += cur.len; }
      else { ops.pushLiteral(data[i]); i++; }
      continue;
    }
    if (pending) {
      let takePrev;
      if (mode === 'length') {
        // zlib rule: keep the pending match unless the next match is strictly longer.
        takePrev = cur.len <= pending.len;
      } else {
        const prevCost = matchCost(pending.len, pending.dist, lenCost, distCost);
        let deferCost;
        if (cur.len >= 3) deferCost = litCost[data[i - 1]] + matchCost(cur.len, cur.dist, lenCost, distCost);
        else deferCost = litCost[data[i - 1]] + (i < n ? litCost[data[i]] : 0);
        takePrev = pending.len >= 3 && prevCost <= deferCost;
      }
      if (takePrev) {
        ops.pushMatch(pending.len, pending.dist);
        i = i - 1 + pending.len;
        pending = null;
      } else {
        // Defer: emit the literal at i-1. Position i is now the next to handle:
        // if it has a match, defer that match; if not, it is a literal too
        // (it must be emitted now, or it is dropped entirely).
        ops.pushLiteral(data[i - 1]);
        if (cur.len >= 3) pending = cur;
        else { ops.pushLiteral(data[i]); pending = null; }
        i++;
      }
    } else if (cur.len >= 3) {
      pending = cur;
      i++;
    } else {
      ops.pushLiteral(data[i]);
      i++;
    }
  }
  if (pending) ops.pushMatch(pending.len, pending.dist);
  return ops;
}

/** Frequencies of an op range. */
function opFrequencies(ops, from, to) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = from; i < to; i++) {
    litFreq[ops.sym[i]]++;
    if (ops.dist[i] !== 255) distFreq[ops.dist[i]]++;
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

/** Ensure the Huffman alphabets are encodable: >=2 lit codes, >=1 dist code. */
function fixFrequencies(litFreq, distFreq) {
  let litNz = 0;
  for (let i = 0; i < 288; i++) if (litFreq[i] > 0) litNz++;
  if (litNz < 2) {
    // Add a dummy literal (symbol 0 if unused, else symbol 1).
    if (litFreq[0] === 0) litFreq[0] = 1;
    else litFreq[1] = 1;
  }
  let distNz = 0;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) distNz++;
  if (distNz === 0) distFreq[0] = 1;
}

/**
 * Encode ops[from,to) as one block (dynamic, fixed or stored) into w.
 * Costs are computed analytically first, then the winning form is written
 * directly into w (blocks are bit-packed, so no temp-writer byte copies).
 * data is the original input (for stored blocks); posOf maps op index -> input position.
 * Returns the bits used by this block (including its BFINAL bit).
 */
function encodeBlock(w, isFinal, ops, from, to, data, posOf) {
  const { litFreq, distFreq } = opFrequencies(ops, from, to);
  fixFrequencies(litFreq, distFreq);
  const litLengths = packageMergeLengths(litFreq, 15);
  const distLengths = packageMergeLengths(distFreq, 15);
  const opSlice = ops.sliceOps(from, to);
  const dynBits = 1 + dynamicHeaderBits(litLengths, distLengths) + opsBitCost(opSlice, litLengths, distLengths);
  const fixed = fixedTables();
  const fixBits = 1 + 2 + opsBitCost(opSlice, fixed.lit.lengths, fixed.dist.lengths);
  // Stored candidate: raw bytes of the input range. A stored DEFLATE block holds at
  // most 65535 bytes, so long ranges need several stored blocks, each with its own
  // BFINAL/BTYPE header (BFINAL=1 only on the last one when this block is final).
  const startPos = posOf[from];
  const endPos = to < ops.length ? posOf[to] : data.length;
  const rawLen = endPos - startPos;
  const bitPos = w.bytes.length * 8 + w.bitcnt;
  const pad0 = (8 - ((bitPos + 3) % 8)) % 8;
  const nChunks = Math.max(1, Math.ceil(rawLen / 65535));
  const storedBits = rawLen * 8 + nChunks * 35 + pad0 + (nChunks - 1) * 5;
  if (dynBits <= fixBits && dynBits <= storedBits) {
    w.writeBits(isFinal ? 1 : 0, 1);
    writeDynamicBlock(w, litLengths, distLengths, opSlice);
    return dynBits;
  }
  if (fixBits <= storedBits) {
    w.writeBits(isFinal ? 1 : 0, 1);
    writeFixedBlock(w, opSlice);
    return fixBits;
  }
  // Stored: one stored block per 64K chunk, each BFINAL + BTYPE=00, aligned to byte,
  // then LEN/NLEN + data.
  let at = startPos;
  let remaining = rawLen;
  do {
    const chunk = Math.min(65535, remaining);
    const lastChunk = remaining - chunk === 0;
    w.writeBits(lastChunk && isFinal ? 1 : 0, 1);
    w.writeBits(0, 2);
    w.alignToByte();
    w.writeBits(chunk & 0xff, 8);
    w.writeBits((chunk >>> 8) & 0xff, 8);
    w.writeBits((~chunk) & 0xff, 8);
    w.writeBits(((~chunk) >>> 8) & 0xff, 8);
    for (let k = 0; k < chunk; k++) w.writeBits(data[at + k], 8);
    at += chunk; remaining -= chunk;
  } while (remaining > 0);
  return storedBits;
}

/** Adler-32 of bytes. */
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Deflate `data` (Uint8Array) with lazy parsing + iterative Huffman refinement + block splitting.
 * opts: { maxChain=128, rounds=3, blockCounts=[1,2,4,8], mode='length' }
 * Returns { zlib: Uint8Array, rawBits, ops }.
 */
function deflate(data, opts = {}) {
  const maxChain = opts.maxChain ?? 128;
  const mode = opts.mode ?? 'length';
  // In 'length' mode the parse ignores costs, so extra rounds are identical.
  // In 'dp' mode each round re-parses with refined costs (zopfli-style iteration).
  const rounds = opts.rounds ?? (mode === 'length' ? 1 : mode === 'dp' ? 3 : 3);
  const blockCounts = opts.blockCounts ?? [1, 2, 4, 8];
  // Initial costs from the fixed tables.
  const fixed = fixedTables();
  const litCost = Array.from(fixed.lit.lengths);
  const lenCost = new Array(29);
  for (let c = 0; c < 29; c++) lenCost[c] = fixed.lit.lengths[257 + c];
  const distCost = new Array(30).fill(5);
  let best = null;
  let curLitCost = litCost, curLenCost = lenCost, curDistCost = distCost;
  // In 'dp' mode, seed the cost model with a fast lazy parse first: its symbol
  // frequencies give Huffman lengths far closer to optimal than the fixed tables,
  // so a single DP round with them is nearly as good as two DP rounds.
  if (mode === 'dp') {
    const seedOps = lazyParse(data, curLitCost, curLenCost, curDistCost, maxChain, 'length');
    const { litFreq, distFreq } = opFrequencies(seedOps, 0, seedOps.length);
    fixFrequencies(litFreq, distFreq);
    const ll = packageMergeLengths(litFreq, 15);
    const dl = packageMergeLengths(distFreq, 15);
    curLitCost = Array.from(ll);
    curLenCost = new Array(29);
    for (let c = 0; c < 29; c++) curLenCost[c] = ll[257 + c];
    curDistCost = Array.from(dl);
  }
  for (let round = 0; round < rounds; round++) {
    const ops = mode === 'dp'
      ? dpParse(data, curLitCost, curLenCost, curDistCost, maxChain)
      : lazyParse(data, curLitCost, curLenCost, curDistCost, maxChain, mode);
    // Input position of each op (for block splitting / stored blocks).
    const posOf = new Uint32Array(ops.length + 1);
    let pos = 0;
    for (let i = 0; i < ops.length; i++) {
      posOf[i] = pos;
      if (ops.dist[i] === 255) pos += 1;
      else pos += LEN_BASE[ops.sym[i] - 257] + ops.extra[i];
    }
    posOf[ops.length] = pos;
    // Try each block count; encode fully and keep the smallest.
    for (const bc of blockCounts) {
      const w = new BitWriter();
      // Split points by input position (first op with pos >= even input split).
      const splits = [0];
      for (let b = 1; b < bc; b++) {
        const target = Math.floor((data.length * b) / bc);
        let lo = 0, hi = ops.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (posOf[mid] < target) lo = mid + 1; else hi = mid; }
        splits.push(Math.max(splits[splits.length - 1], lo));
      }
      splits.push(ops.length);
      // Non-empty blocks only; the last non-empty one carries BFINAL=1.
      const blocks = [];
      for (let b = 0; b < bc; b++) if (splits[b] < splits[b + 1]) blocks.push([splits[b], splits[b + 1]]);
      if (blocks.length === 0) blocks.push([0, ops.length]);
      let bits = 0;
      for (let b = 0; b < blocks.length; b++) {
        bits += encodeBlock(w, b === blocks.length - 1, ops, blocks[b][0], blocks[b][1], data, posOf);
      }
      const bytes = w.toUint8();
      if (best === null || bytes.length < best.bytes.length) best = { bytes, ops, rounds: round + 1 };
    }
    // Recompute costs from this round's parse for the next round.
    const { litFreq, distFreq } = opFrequencies(ops, 0, ops.length);
    fixFrequencies(litFreq, distFreq);
    const ll = packageMergeLengths(litFreq, 15);
    const dl = packageMergeLengths(distFreq, 15);
    curLitCost = Array.from(ll);
    curLenCost = new Array(29);
    for (let c = 0; c < 29; c++) curLenCost[c] = ll[257 + c];
    curDistCost = Array.from(dl);
  }
  // Wrap in zlib: 0x78 0xDA + deflate stream + adler32.
  const raw = best.bytes;
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[2 + raw.length] = (ad >>> 24) & 0xff;
  out[2 + raw.length + 1] = (ad >>> 16) & 0xff;
  out[2 + raw.length + 2] = (ad >>> 8) & 0xff;
  out[2 + raw.length + 3] = ad & 0xff;
  return { zlib: out, deflateBytes: raw.length, ops: best.ops };
}

// ---- DP optimal parsing (zopfli-style): min-cost path over literal/match choices ----

/**
 * Optimal-parse DP over `data` with the given bit costs.
 * litCost[256], lenCost[29], distCost[30]. maxChain bounds the hash-chain walk.
 * Returns an OpList (backtracked from the min-cost path).
 * The match candidates at each position are Pareto-filtered: a (len, dist) pair is
 * kept only when no longer match has an equal-or-cheaper bit cost, so each
 * position relaxes only a handful of lengths.
 */
function dpParse(data, litCost, lenCost, distCost, maxChain) {
  const n = data.length;
  const m = new Matcher(data);
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1).fill(-1);
  const opLen = new Int32Array(n + 1); // 1 = literal, else match length
  const opDist = new Int32Array(n + 1); // 0 = literal, else distance
  cost[0] = 0;
  const ops = new OpList(Math.max(1024, n >>> 1));
  // Reusable candidate buffer.
  const candLen = new Int32Array(512);
  const candDist = new Int32Array(512);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (!isFinite(ci)) continue;
    // Literal.
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc; prevPos[i + 1] = i; opLen[i + 1] = 1; opDist[i + 1] = 0;
    }
    if (i + 2 >= n) continue;
    m.insertUpTo(i);
    const h = m.hashAt(i);
    let cand = m.head[h];
    let bestLen = 2;
    let ncand = 0;
    let chain = 0;
    const maxLen = Math.min(258, n - i);
    const d = m.data;
    while (cand >= 0 && chain < maxChain) {
      chain++;
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen < maxLen && d[cand + bestLen] !== d[i + bestLen]) { cand = m.prev[cand]; continue; }
      let len = 0;
      while (len < maxLen && d[cand + len] === d[i + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        if (ncand < 512) { candLen[ncand] = len; candDist[ncand] = dist; ncand++; }
        if (len >= maxLen) break;
        // A long match is good enough: stop hunting for a marginally longer one.
        if (len >= 64) break;
      } else if (len >= 3 && ncand < 512) {
        // Keep shorter matches too (they may have a cheaper distance).
        candLen[ncand] = len; candDist[ncand] = dist; ncand++;
      }
      cand = m.prev[cand];
    }
    if (ncand === 0) continue;
    // Pareto filter: sort by length descending (insertion sort, ncand is small),
    // keep a pair only when its bit cost is strictly below every longer pair's.
    // First, for equal lengths keep the cheapest distance only.
    // Sort descending by len.
    for (let a = 1; a < ncand; a++) {
      const l = candLen[a], dd = candDist[a];
      let b = a - 1;
      while (b >= 0 && candLen[b] < l) { candLen[b + 1] = candLen[b]; candDist[b + 1] = candDist[b]; b--; }
      candLen[b + 1] = l; candDist[b + 1] = dd;
    }
    let minCostLonger = Infinity;
    for (let k = 0; k < ncand; k++) {
      const len = candLen[k], dist = candDist[k];
      // Skip duplicate lengths (a longer-or-equal entry with a cheaper-or-equal
      // distance already seen keeps the best one for this length).
      if (k > 0 && candLen[k - 1] === len) continue;
      const c = matchCost(len, dist, lenCost, distCost);
      if (c >= minCostLonger) continue; // dominated by a longer match
      if (c < minCostLonger) minCostLonger = c;
      const nc = ci + c;
      const j = i + len;
      if (nc < cost[j]) {
        cost[j] = nc; prevPos[j] = i; opLen[j] = len; opDist[j] = dist;
      }
    }
  }
  // Backtrack from n.
  const seq = [];
  let j = n;
  while (j > 0) {
    const p = prevPos[j];
    if (p < 0) throw new Error('dpParse: unreachable position ' + j);
    seq.push([p, opLen[j], opDist[j]]);
    j = p;
  }
  seq.reverse();
  for (const [p, len, dist] of seq) {
    if (len === 1) ops.pushLiteral(data[p]);
    else ops.pushMatch(len, dist);
  }
  return ops;
}

// ---- Driver: read /input/<id>/image.png, write smallest lossless PNG to /output/<id>/image.png ----
function zlibSize(raw, level = 6) {
  return deflateSync(raw, { level }).length;
}

function compressImage(rgba, width, height) {
  const a = analyse(rgba);
  const colors = [...a.counts.keys()];
  const orders = a.counts.size <= 256 ? paletteOrders(colors, a.counts) : null;
  // Candidate colour forms (same set the prototype screened).
  const forms = [];
  if (orders) {
    forms.push({ name: 'pal-count', form: { kind: 'palette', order: orders.byCount } });
    forms.push({ name: 'pal-lum', form: { kind: 'palette', order: orders.byLum } });
    forms.push({ name: 'pal-greedy', form: { kind: 'palette', order: orders.greedyHi } });
  }
  if (a.grey) {
    forms.push({ name: 'grey', form: { kind: 'grey', trnsKey: null } });
    if (a.trnsKey !== null) forms.push({ name: 'grey-trns', form: { kind: 'grey', trnsKey: a.trnsKey } });
  }
  if (a.opaque) {
    if (!a.grey) forms.push({ name: 'rgb', form: { kind: 'rgb', trnsKey: null } });
    if (a.trnsKey !== null && !a.grey) forms.push({ name: 'rgb-trns', form: { kind: 'rgb', trnsKey: a.trnsKey } });
  } else {
    if (a.grey) forms.push({ name: 'greyalpha', form: { kind: 'greyalpha' } });
    forms.push({ name: 'rgba', form: { kind: 'rgba' } });
  }
  // Screen forms by minsum filter + zlib 6. Keep the best form's minsum-filtered
  // bytes so the filter screen below can reuse them (avoids recomputing).
  let bestForm = null;
  for (const f of forms) {
    const built = buildForm(rgba, f.form);
    const raw = filterImage(built.samples, width, height, built.bpp, 'minsum');
    const bytes = zlibSize(raw);
    if (!bestForm || bytes < bestForm.bytes) bestForm = { form: f, built, bytes, minsumRaw: raw };
  }
  const { built } = bestForm;
  // Filter screen. The brute-force 2-row lookahead filter is worth its ~2 s
  // CPU only where minimum-sum is a weak predictor: grey, grey-alpha and
  // RGBA forms (it saves ~9.6 KB on a grey image, ~4 KB on an alpha one).
  // For RGB and palette forms minimum-sum is close to brute force, so only
  // filter 0 and minimum-sum are tried there. This keeps the whole set
  // inside the 60 s wall (a run past the wall earns nothing) while keeping
  // almost all of the brute-force gain.
  const useBrute = built.colourType === 0 || built.colourType === 4 || built.colourType === 6;
  const fscored = [];
  for (const fc of useBrute ? [0, 'minsum', 'brute'] : [0, 'minsum']) {
    let raw;
    if (fc === 'brute') raw = bruteFilters(built.samples, width, height, built.bpp).raw;
    else if (fc === 'minsum') raw = bestForm.minsumRaw;
    else raw = filterImage(built.samples, width, height, built.bpp, fc);
    fscored.push({ filter: fc, raw, bytes: zlibSize(raw) });
  }
  fscored.sort((x, y) => x.bytes - y.bytes);
  const cand = fscored[0];
  const isChannel = built.colourType !== 3;
  // Encode: lazy is the reliable baseline. The DP optimal parser is tried as
  // well only when the winning filter is not 0 and the form is a channel form:
  // on filter-0 data DP was measured worse than lazy, while on minsum/brute
  // channel data it wins (up to ~7% over zlib 9). Pick the smaller by bytes.
  let enc = deflate(cand.raw, { blockCounts: [1, 2, 4, 8], maxChain: 4096, mode: 'length', rounds: 1 });
  let codec = 'lazy';
  if (isChannel && cand.filter !== 0) {
    const dpEnc = deflate(cand.raw, { blockCounts: [1, 2, 4], maxChain: 128, mode: 'dp', rounds: 1 });
    if (dpEnc.zlib.length < enc.zlib.length) { enc = dpEnc; codec = 'dp'; }
  }
  const chunks = [['IHDR', ihdrOf(width, height, built.colourType)]];
  if (built.palette) chunks.push(['PLTE', built.palette]);
  if (built.trns) chunks.push(['tRNS', built.trns]);
  chunks.push(['IDAT', enc.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let png = pngOf(chunks);
  // Self-check: round-trip must reproduce the input RGBA exactly. If the
  // custom encoder ever fails on unseen data, fall back to stock zlib 9 on
  // the same filtered bytes (proven correct) rather than emitting a bad file.
  const dec = decodePng(png);
  if (!dec.ok || Buffer.compare(Buffer.from(dec.rgba), Buffer.from(rgba)) !== 0) {
    const z9 = deflateSync(cand.raw, { level: 9 });
    const chunks2 = [['IHDR', ihdrOf(width, height, built.colourType)]];
    if (built.palette) chunks2.push(['PLTE', built.palette]);
    if (built.trns) chunks2.push(['tRNS', built.trns]);
    chunks2.push(['IDAT', z9]);
    chunks2.push(['IEND', new Uint8Array(0)]);
    png = pngOf(chunks2);
    codec = 'zlib9-fallback';
    const dec2 = decodePng(png);
    if (!dec2.ok || Buffer.compare(Buffer.from(dec2.rgba), Buffer.from(rgba)) !== 0) {
      throw new Error('round-trip self-check failed after zlib fallback');
    }
  }
  return { png, form: bestForm.form.name, filter: cand.filter, codec };
}

function main() {
  const outDir = process.env.MAKEFUN_OUTPUT_DIR;
  if (!outDir) throw new Error('MAKEFUN_OUTPUT_DIR is not set');
  const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const ids = readdirSync(inDir).filter((n) => {
    try { return statSync(join(inDir, n)).isDirectory(); } catch { return false; }
  }).sort();
  if (ids.length === 0) throw new Error('no input directories in ' + inDir);
  for (const id of ids) {
    const inPath = join(inDir, id, 'image.png');
    const bytes = new Uint8Array(readFileSync(inPath));
    const img = decodePng(bytes);
    if (!img.ok) throw new Error(id + ': cannot decode input: ' + img.why);
    const { png, form, filter, codec } = compressImage(img.rgba, img.width, img.height);
    const outPath = join(outDir, id);
    mkdirSync(outPath, { recursive: true });
    writeFileSync(join(outPath, 'image.png'), png);
    console.log(id, img.width + 'x' + img.height, 'form', form, 'filter', filter, codec, 'bytes', png.length);
  }
}

main();
