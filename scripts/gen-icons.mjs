// Generates PWA app icons (PNG) with no external dependencies.
// Run: node scripts/gen-icons.mjs
// Produces icons/icon-192.png, icons/icon-512.png, icons/icon-maskable-512.png.
// Design: dark base (#080808) with a centred lime (#C8FF00) "M" wordmark block.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const BG = [0x08, 0x08, 0x08];
const FG = [0xc8, 0xff, 0x00];

// CRC32 (PNG chunk checksum).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

// Renders a glyph "M" by testing whether (x,y) falls on one of its strokes.
function isGlyph(x, y, size) {
  const m = size * 0.28;            // margin
  const w = size - 2 * m;           // glyph box width
  const left = m, right = size - m, top = m, bottom = size - m;
  const stroke = size * 0.11;
  // Left & right verticals
  if (y >= top && y <= bottom && (Math.abs(x - left) < stroke || Math.abs(x - right) < stroke)) return true;
  // Two diagonals meeting in the middle (the M's "V")
  const cx = size / 2;
  const t = (y - top) / (bottom - top);            // 0..1 down the glyph
  if (t >= 0 && t <= 0.62) {
    const lx = left + t * (cx - left) / 0.62;
    const rx = right - t * (right - cx) / 0.62;
    if (Math.abs(x - lx) < stroke || Math.abs(x - rx) < stroke) return true;
  }
  return false;
}

function makePng(size) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  let p = 0;
  for (let y = 0; y < size; y++) {
    raw[p++] = 0; // filter type 0 (None)
    for (let x = 0; x < size; x++) {
      const c = isGlyph(x, y, size) ? FG : BG;
      raw[p++] = c[0]; raw[p++] = c[1]; raw[p++] = c[2];
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // color type: truecolor RGB
  // 10,11,12 = compression/filter/interlace = 0
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

mkdirSync(join(ROOT, 'icons'), { recursive: true });
for (const size of [192, 512]) {
  writeFileSync(join(ROOT, 'icons', `icon-${size}.png`), makePng(size));
}
// Maskable variant is the same artwork (safe-zone margins already generous).
writeFileSync(join(ROOT, 'icons', 'icon-maskable-512.png'), makePng(512));
console.log('Wrote icons/icon-192.png, icons/icon-512.png, icons/icon-maskable-512.png');
