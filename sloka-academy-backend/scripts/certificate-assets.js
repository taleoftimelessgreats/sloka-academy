'use strict';

/**
 * Builds the images the program certificates draw (src/programCertificatePdf.js) from the Sloka logo
 * (assets/letterhead-logo.png). Run it again only if the logo changes:
 *
 *   node scripts/certificate-assets.js
 *
 * Needs @napi-rs/canvas, which pdfjs-dist installs as an optional dependency. The server never runs this script:
 * it only reads the PNGs it writes.
 *
 *   assets/certificate-logo-solid.png  the logo with a solid ink A (the letterhead logo's A is an outline)
 *   assets/certificate-mark.png        the SA mark alone, all in ink: a watermark, drawn faint
 *   assets/certificate-mark-light.png  the SA mark alone in warm white, for dark backgrounds
 *   assets/certificate-seal-mark.png   the SA mark in engraved gold, for the centre of the seal
 */

const fs = require('node:fs');
const path = require('node:path');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const ASSETS = path.join(__dirname, '..', 'assets');
const INK = [27, 27, 32];
// The SA mark is rows 10-446 of the 720 x 574 logo; the wordmark ("Sloka Academy") is below it.
const MARK_BOTTOM = 452;
// A point inside the body of the outlined A (between its outline strokes, outside its counter).
const A_SEEDS = [[560, 300]];

const imageData = (img) => {
  const c = createCanvas(img.width, img.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  return { canvas: c, ctx, data: ctx.getImageData(0, 0, img.width, img.height) };
};

/** Fill the transparent region around each seed (4-connected), stopping at opaque pixels. Returns the mask. */
function floodFill({ data, width, height }, seeds) {
  const filled = new Uint8Array(width * height);
  const stack = [];
  for (const [x, y] of seeds) {
    if (data[(y * width + x) * 4 + 3] < 128) stack.push(y * width + x);
  }
  while (stack.length) {
    const i = stack.pop();
    if (filled[i] || data[i * 4 + 3] >= 128) continue;
    filled[i] = 1;
    const x = i % width;
    const y = (i - x) / width;
    // The fill must stay inside the A: reaching the edge of the image means an outline has a gap.
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) throw new Error(`The fill leaked out of the A at ${x},${y}: pick other seeds.`);
    stack.push(i - 1, i + 1, i - width, i + width);
  }
  return filled;
}

async function main() {
  const logo = await loadImage(fs.readFileSync(path.join(ASSETS, 'letterhead-logo.png')));
  const { canvas, ctx, data } = imageData(logo);
  const { width, height } = data;
  const fill = floodFill(data, A_SEEDS);
  const px = data.data;

  // 1. The logo with a solid A: the A's body takes the ink of its outline. The outline's anti-aliased inner edge
  // (partly transparent ink next to the fill) becomes solid too, or a faint seam shows where outline and fill meet.
  const SEAM = 2;
  for (let i = 0; i < fill.length; i++) {
    if (!fill[i]) continue;
    px.set([...INK, 255], i * 4);
    const x = i % width;
    const y = (i - x) / width;
    for (let dy = -SEAM; dy <= SEAM; dy++) {
      for (let dx = -SEAM; dx <= SEAM; dx++) {
        const j = (y + dy) * width + (x + dx);
        if (fill[j] || px[j * 4 + 3] === 0 || px[j * 4 + 3] === 255 || px[j * 4] > 120) continue; // only ink, not the red S
        px.set([...INK, 255], j * 4);
      }
    }
  }
  ctx.putImageData(data, 0, 0);
  fs.writeFileSync(path.join(ASSETS, 'certificate-logo-solid.png'), canvas.toBuffer('image/png'));

  // The mark alone (S and A), as an alpha mask.
  const markH = MARK_BOTTOM;
  const alpha = new Uint8ClampedArray(width * markH);
  for (let y = 0; y < markH; y++) for (let x = 0; x < width; x++) alpha[y * width + x] = px[(y * width + x) * 4 + 3];

  // 2. The mark in one colour: ink (a watermark on paper) and warm white (on the dark panel).
  for (const [file, colour] of [['certificate-mark.png', INK], ['certificate-mark-light.png', [243, 240, 236]]]) {
    const mark = createCanvas(width, markH);
    const mctx = mark.getContext('2d');
    const md = mctx.createImageData(width, markH);
    for (let i = 0; i < alpha.length; i++) md.data.set([...colour, alpha[i]], i * 4);
    mctx.putImageData(md, 0, 0);
    fs.writeFileSync(path.join(ASSETS, file), mark.toBuffer('image/png'));
  }

  // 3. The mark in engraved gold: a brushed gold gradient, darkened towards its lower edges like a stamped relief.
  const gold = createCanvas(width, markH);
  const gctx = gold.getContext('2d');
  const grad = gctx.createLinearGradient(0, 0, width, markH);
  grad.addColorStop(0, '#5a3a0c');
  grad.addColorStop(0.35, '#8a5f1c');
  grad.addColorStop(0.55, '#6e4812');
  grad.addColorStop(1, '#4a2f08');
  gctx.fillStyle = grad;
  gctx.fillRect(0, 0, width, markH);
  // Fine horizontal brushing.
  for (let y = 0; y < markH; y += 3) {
    gctx.fillStyle = `rgba(255, 226, 150, ${0.05 + 0.05 * Math.sin(y * 0.7)})`;
    gctx.fillRect(0, y, width, 1);
  }
  const gd = gctx.getImageData(0, 0, width, markH);
  // Bevel: a pixel whose neighbour above-left is outside the mark catches the light; below-right, the shadow.
  const inside = (x, y) => x >= 0 && y >= 0 && x < width && y < markH && alpha[y * width + x] >= 128;
  const BEVEL = 7;
  for (let y = 0; y < markH; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      gd.data[i * 4 + 3] = alpha[i];
      if (alpha[i] < 128) continue;
      let light = 0;
      for (let k = 1; k <= BEVEL; k++) {
        if (!inside(x - k, y - k)) light += 1 / k;
        if (!inside(x + k, y + k)) light -= 1 / k;
      }
      const t = Math.max(-1, Math.min(1, light / 1.6));
      const [r, g, b] = [gd.data[i * 4], gd.data[i * 4 + 1], gd.data[i * 4 + 2]];
      const target = t > 0 ? [255, 226, 150] : [40, 24, 4];
      const a = Math.abs(t) * 0.75;
      gd.data.set([r + (target[0] - r) * a, g + (target[1] - g) * a, b + (target[2] - b) * a].map(Math.round), i * 4);
    }
  }
  gctx.putImageData(gd, 0, 0);
  fs.writeFileSync(path.join(ASSETS, 'certificate-seal-mark.png'), gold.toBuffer('image/png'));

  console.log(`Wrote certificate-logo-solid.png (${width}x${height}) and certificate-mark.png, certificate-mark-light.png, certificate-seal-mark.png (${width}x${markH}) to ${ASSETS}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
