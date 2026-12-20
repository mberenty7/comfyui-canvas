// Contact sheets: many outputs tiled into one labelled image, so an agent (or a
// person) can compare variations in a single look. Tiles are numbered #1, #2…;
// the caller gets a legend mapping numbers to output ids.

const fs = require('fs');
const sharp = require('sharp');

// 5×7 bitmap font (one 5-bit row per entry). Built in so labels render the same
// everywhere — no dependency on system fonts.
const FONT = {
  0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14], 2: [14, 17, 1, 2, 4, 8, 31], 3: [31, 2, 4, 2, 1, 17, 14],
  4: [2, 6, 10, 18, 31, 2, 2], 5: [31, 16, 30, 1, 1, 17, 14], 6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8],
  8: [14, 17, 17, 14, 17, 17, 14], 9: [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17], B: [30, 17, 17, 30, 17, 17, 30], C: [14, 17, 16, 16, 16, 17, 14], D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16], G: [14, 17, 16, 23, 17, 17, 15], H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14], J: [7, 2, 2, 2, 2, 18, 12], K: [17, 18, 20, 24, 20, 18, 17], L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17], N: [17, 17, 25, 21, 19, 17, 17], O: [14, 17, 17, 17, 17, 17, 14], P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13], R: [30, 17, 17, 30, 20, 18, 17], S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], V: [17, 17, 17, 17, 17, 10, 4], W: [17, 17, 17, 21, 21, 21, 10], X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 17, 10, 4, 4, 4], Z: [31, 1, 2, 4, 8, 16, 31],
  ' ': [0, 0, 0, 0, 0, 0, 0], _: [0, 0, 0, 0, 0, 0, 31], '-': [0, 0, 0, 31, 0, 0, 0], ':': [0, 12, 12, 0, 12, 12, 0],
  '.': [0, 0, 0, 0, 0, 12, 12], '#': [10, 10, 31, 10, 31, 10, 10], '/': [1, 1, 2, 4, 8, 16, 16], '*': [0, 4, 21, 14, 21, 4, 0],
  '?': [14, 17, 1, 2, 4, 0, 4],
};

const SCALE = 2;
const CHAR_W = 6 * SCALE; // 5px glyph + 1px gap
const LABEL_H = 7 * SCALE + 8;

/** Render text into a raw RGBA buffer of the given width. */
function labelBuffer(text, width, color = [235, 235, 235]) {
  const buf = Buffer.alloc(width * LABEL_H * 4); // transparent
  const chars = String(text).toUpperCase().slice(0, Math.floor((width - 8) / CHAR_W));
  [...chars].forEach((ch, i) => {
    const rows = FONT[ch] || FONT['?'];
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (!(rows[r] & (16 >> c))) continue;
        for (let dy = 0; dy < SCALE; dy++) {
          for (let dx = 0; dx < SCALE; dx++) {
            const x = 4 + i * CHAR_W + c * SCALE + dx;
            const y = 4 + r * SCALE + dy;
            const o = (y * width + x) * 4;
            buf[o] = color[0];
            buf[o + 1] = color[1];
            buf[o + 2] = color[2];
            buf[o + 3] = 255;
          }
        }
      }
    }
  });
  return buf;
}

/**
 * items: [{ path, label, kind }] → { buffer, mimeType, width, height }
 * Mesh outputs show item.preview (a render) if given; otherwise, like unreadable
 * files, a placeholder tile.
 */
async function makeContactSheet(items, { tile = 256, cols, format = 'jpeg' } = {}) {
  tile = Math.max(64, Math.min(1024, Number(tile) || 256));
  const n = items.length;
  cols = Math.max(1, Math.min(n, Number(cols) || Math.ceil(Math.sqrt(n))));
  const rows = Math.ceil(n / cols);
  const gap = 8;
  const cellH = tile + LABEL_H;
  const width = cols * tile + (cols + 1) * gap;
  const height = rows * cellH + (rows + 1) * gap;

  const layers = [];
  for (const [i, item] of items.entries()) {
    const left = gap + (i % cols) * (tile + gap);
    const top = gap + Math.floor(i / cols) * (cellH + gap);
    let img = null;
    const src = item.kind === 'mesh' ? item.preview : item.path;
    if (src && fs.existsSync(src)) {
      try {
        img = await sharp(src).resize(tile, tile, { fit: 'contain', background: { r: 40, g: 40, b: 40, alpha: 1 } }).png().toBuffer();
      } catch {
        img = null;
      }
    }
    if (!img) {
      const note = labelBuffer(item.kind === 'mesh' ? '3D MESH' : 'NO PREVIEW', tile, [150, 150, 150]);
      img = await sharp({ create: { width: tile, height: tile, channels: 4, background: { r: 40, g: 40, b: 40, alpha: 1 } } })
        .composite([{ input: note, raw: { width: tile, height: LABEL_H, channels: 4 }, top: Math.floor(tile / 2 - LABEL_H / 2), left: 0 }])
        .png()
        .toBuffer();
    }
    layers.push({ input: img, left, top });
    layers.push({ input: labelBuffer(item.label, tile), raw: { width: tile, height: LABEL_H, channels: 4 }, left, top: top + tile });
  }

  let out = sharp({ create: { width, height, channels: 3, background: { r: 24, g: 24, b: 24 } } }).composite(layers);
  out = format === 'png' ? out.png() : out.jpeg({ quality: 85 });
  return { buffer: await out.toBuffer(), mimeType: format === 'png' ? 'image/png' : 'image/jpeg', width, height };
}

module.exports = { makeContactSheet };
