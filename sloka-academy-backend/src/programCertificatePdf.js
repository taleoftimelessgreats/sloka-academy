'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFDict, PDFOperator, PDFOperatorNames,
  pushGraphicsState, popGraphicsState, moveTo, lineTo, appendBezierCurve, closePath, clip, clipEvenOdd, endPath,
  setGraphicsState, setFillingRgbColor, fill, setCharacterSpacing,
} = require('pdf-lib');
const { printable, drawStamp } = require('./certificatePdf');
const { localDate } = require('./util');

/**
 * The certificates of an internship registration (programCertificates.js), drawn with pdf-lib in vector:
 *
 *   course      Course Completion Certificate: the Sloka look (a near-black panel with the red used as light, warm
 *               paper, tracked capitals, the letterhead's red accents), a red medallion.
 *   internship  Internship Completion Certificate (Short-Term Internship): the sample internship certificate on the
 *               website (public/certificates/sample-internship-certificate.webp) drawn again: gold frame, red and
 *               gold corners, the ribbon, the gold seal.
 *
 * Gradients are real PDF shadings, so the artwork stays sharp at any size and the files stay small. The images
 * (logo variants, the gold SA of the seal) are made from the logo by scripts/certificate-assets.js.
 */

const W = 841.89; // A4 landscape
const H = 595.28;

// Each path is written out in full so that Vercel's file tracing finds the images and ships them with the function.
const ASSET_PATHS = {
  logo: path.join(__dirname, '..', 'assets', 'certificate-logo.png'), // for dark backgrounds
  logoSolid: path.join(__dirname, '..', 'assets', 'certificate-logo-solid.png'),
  mark: path.join(__dirname, '..', 'assets', 'certificate-mark.png'),
  markLight: path.join(__dirname, '..', 'assets', 'certificate-mark-light.png'),
  sealMark: path.join(__dirname, '..', 'assets', 'certificate-seal-mark.png'),
};
const files = new Map();
const asset = (key) => {
  if (!files.has(key)) files.set(key, fs.readFileSync(ASSET_PATHS[key]));
  return files.get(key);
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "2026-03-08" -> "08 March 2026" (DD Month YYYY). */
function certificateDate(ymd) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
}

const KINDS = {
  course: {
    title: 'Course Completion Certificate',
    programme: 'Internship Course Program',
    // How the start date is worded (the brief): "commenced the Internship Course Program on 08 March 2026".
    commenced: 'commenced the Internship Course Program on',
  },
  internship: {
    title: 'Internship Completion Certificate',
    programme: 'Short-Term Internship',
    commenced: 'commenced the Short-Term Internship on',
  },
};

// ------------------------------------------------------------------ colours and painting

const toRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const hex = (h) => rgb(...toRgb(h));

/**
 * Vector painting on one page in top-left coordinates (points down from the top edge, as designs are measured),
 * with what pdf-lib does not draw by itself: gradients (axial and radial PDF shadings, any number of colour stops),
 * fills clipped to any path, and see-through fills.
 * A shape is a list of commands: ['M', x, y], ['L', x, y], ['C', x1, y1, x2, y2, x, y], ['Z'].
 */
function painter(doc, page) {
  const { context } = doc;
  const resources = page.node.normalizedEntries().Resources;
  let shadings = resources.lookupMaybe(PDFName.of('Shading'), PDFDict);
  if (!shadings) {
    shadings = context.obj({});
    resources.set(PDFName.of('Shading'), shadings);
  }
  let count = 0;
  const alphas = new Map();

  const ops = (shape) =>
    shape.map(([op, ...a]) => {
      if (op === 'M') return moveTo(a[0], H - a[1]);
      if (op === 'L') return lineTo(a[0], H - a[1]);
      if (op === 'C') return appendBezierCurve(a[0], H - a[1], a[2], H - a[3], a[4], H - a[5]);
      return closePath();
    });

  /** stops: [[t, '#rrggbb'], ...] from t = 0 to t = 1. */
  function colourFunction(stops) {
    const part = (a, b) => context.obj({ FunctionType: 2, Domain: [0, 1], C0: toRgb(a), C1: toRgb(b), N: 1 });
    if (stops.length === 2) return part(stops[0][1], stops[1][1]);
    const parts = [];
    for (let i = 0; i < stops.length - 1; i++) parts.push(part(stops[i][1], stops[i + 1][1]));
    return context.obj({ FunctionType: 3, Domain: [0, 1], Functions: parts, Bounds: stops.slice(1, -1).map((s) => s[0]), Encode: parts.flatMap(() => [0, 1]) });
  }

  function shading(dict) {
    const name = `CertSh${++count}`;
    shadings.set(PDFName.of(name), context.register(context.obj(dict)));
    return name;
  }

  // A graphics state that paints `opacity` of the colour (one per opacity).
  function alpha(opacity) {
    const key = Math.round(opacity * 1000) / 1000;
    if (!alphas.has(key)) alphas.set(key, page.node.newExtGState('CertGS', context.obj({ Type: 'ExtGState', ca: key, CA: key })));
    return alphas.get(key);
  }

  const run = (operators) => page.pushOperators(...operators);
  const begin = (opacity) => [pushGraphicsState(), ...(opacity != null && opacity < 1 ? [setGraphicsState(alpha(opacity))] : [])];
  const fillOp = (evenOdd) => (evenOdd ? PDFOperator.of(PDFOperatorNames.FillEvenOdd) : fill());

  return {
    /** A solid fill. */
    fill(shape, colour, { opacity, evenOdd = false } = {}) {
      run([...begin(opacity), setFillingRgbColor(...toRgb(colour)), ...ops(shape), fillOp(evenOdd), popGraphicsState()]);
    },
    /** A linear gradient from (x0,y0) to (x1,y1) inside the shape. */
    linear(shape, [x0, y0], [x1, y1], stops, { opacity, evenOdd = false } = {}) {
      const name = shading({ ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [x0, H - y0, x1, H - y1], Function: colourFunction(stops), Extend: [true, true] });
      run([...begin(opacity), ...ops(shape), evenOdd ? clipEvenOdd() : clip(), endPath(), PDFOperator.of(PDFOperatorNames.ShadingFill, [PDFName.of(name)]), popGraphicsState()]);
    },
    /** A radial gradient from radius r0 to r1 around (cx,cy) inside the shape. */
    radial(shape, [cx, cy], r0, r1, stops, { opacity, evenOdd = false } = {}) {
      const name = shading({ ShadingType: 3, ColorSpace: 'DeviceRGB', Coords: [cx, H - cy, r0, cx, H - cy, r1], Function: colourFunction(stops), Extend: [true, true] });
      run([...begin(opacity), ...ops(shape), evenOdd ? clipEvenOdd() : clip(), endPath(), PDFOperator.of(PDFOperatorNames.ShadingFill, [PDFName.of(name)]), popGraphicsState()]);
    },
  };
}

// Shapes, in top-left coordinates.
const rect = (x, y, w, h) => [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
const poly = (points) => [['M', ...points[0]], ...points.slice(1).map((p) => ['L', ...p]), ['Z']];
/** A frame (the band between two rectangles): fill it with evenOdd. */
const frame = (x, y, w, h, t) => [...rect(x, y, w, h), ...rect(x + t, y + t, w - 2 * t, h - 2 * t)];
const K = 0.5523; // circle by four Bezier curves
const circle = (cx, cy, r) => [
  ['M', cx + r, cy],
  ['C', cx + r, cy + K * r, cx + K * r, cy + r, cx, cy + r],
  ['C', cx - K * r, cy + r, cx - r, cy + K * r, cx - r, cy],
  ['C', cx - r, cy - K * r, cx - K * r, cy - r, cx, cy - r],
  ['C', cx + K * r, cy - r, cx + r, cy - K * r, cx + r, cy],
  ['Z'],
];
const ring = (cx, cy, r, t) => [...circle(cx, cy, r), ...circle(cx, cy, r - t)];
/** A closed outline through r(angle) around (cx, cy), sampled finely enough to look smooth. */
const radialOutline = (cx, cy, r, steps = 720) => {
  const pts = [];
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    pts.push([cx + r(a) * Math.cos(a), cy + r(a) * Math.sin(a)]);
  }
  return poly(pts);
};
const star = (cx, cy, outer, inner = outer * 0.42) => {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 ? inner : outer;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return poly(pts);
};

// Metallic gold, lit from the top left.
const GOLD = [[0, '#8c6420'], [0.22, '#e7c56b'], [0.45, '#b98a33'], [0.68, '#f4dc8e'], [0.86, '#c69a44'], [1, '#8a6120']];
const GOLD_LINE = [[0, '#b58a3a'], [0.3, '#e9cd7f'], [0.55, '#c2953f'], [0.8, '#efd690'], [1, '#a57a2c']];

// ------------------------------------------------------------------ text

function fitSize(text, font, max, min, maxWidth) {
  let size = max;
  while (size > min && font.widthOfTextAtSize(text, size) > maxWidth) size -= 0.25;
  return size;
}

/** Letter-spaced text as one piece of text (copies as words). tracking: a share of the size, at most 0.12. */
function spacedWidth(text, font, size, tracking) {
  return font.widthOfTextAtSize(text, size) + tracking * size * Math.max(0, [...text].length - 1);
}
function drawSpacedText(page, text, { x, y, size, font, color, tracking = 0, opacity }) {
  page.pushOperators(setCharacterSpacing(tracking * size));
  page.drawText(text, { x, y: H - y, size, font, color, opacity });
  page.pushOperators(setCharacterSpacing(0));
}
const centredSpaced = (page, text, cx, y, o) => drawSpacedText(page, text, { ...o, x: cx - spacedWidth(text, o.font, o.size, o.tracking || 0) / 2, y });

/**
 * One line of runs ([{ text, font, color?, pad? }]) centred on cx (or starting at x), at the baseline y (from the
 * top). Each run keeps its font; `pad` (a share of the size) adds space before a run, e.g. where the weight changes
 * after a space and the gap looks too tight.
 */
function drawRuns(page, runs, { cx, x, y, size, color }) {
  const gap = (r) => (r.pad || 0) * size;
  const width = runs.reduce((w, r) => w + gap(r) + r.font.widthOfTextAtSize(r.text, size), 0);
  let at = x ?? cx - width / 2;
  for (const r of runs) {
    at += gap(r);
    page.drawText(r.text, { x: at, y: H - y, size, font: r.font, color: r.color || color });
    at += r.font.widthOfTextAtSize(r.text, size);
  }
  return width;
}

/** Words wrapped to maxWidth. */
function wrapText(text, font, size, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/** Text around a circle, centred on the top (or the bottom, reading left to right) of the circle. */
function drawOnCircle(page, text, { cx, cy, r, size, font, color, tracking = 0, bottom = false }) {
  const chars = [...text];
  const widths = chars.map((ch) => font.widthOfTextAtSize(ch, size));
  const gap = tracking * size;
  const total = widths.reduce((a, b) => a + b, 0) + gap * (chars.length - 1);
  // Angles clockwise from the top of the circle; pdf-lib rotates anticlockwise, in a y-up page.
  let along = -total / 2;
  chars.forEach((ch, i) => {
    const w = widths[i];
    const mid = along + w / 2;
    along += w + gap;
    if (ch === ' ') return;
    if (!bottom) {
      const a = mid / r;
      const px = cx + r * Math.sin(a);
      const py = H - cy + r * Math.cos(a);
      page.drawText(ch, { x: px - (w / 2) * Math.cos(a), y: py + (w / 2) * Math.sin(a), size, font, color, rotate: degrees((-a * 180) / Math.PI) });
    } else {
      // Along the bottom, read left to right: the letters stand on the inside of the circle.
      const a = mid / r;
      const px = cx + r * Math.sin(a);
      const py = H - cy - r * Math.cos(a);
      page.drawText(ch, { x: px - (w / 2) * Math.cos(a), y: py - (w / 2) * Math.sin(a), size, font, color, rotate: degrees((a * 180) / Math.PI) });
    }
  });
}

// ------------------------------------------------------------------ shared parts

// The e-signature mark: green as the "Genuine certificate" check on the website's Verify page; the signer in pen ink.
const VERIFIED_GREEN = '#1f8a5b';
const PEN_INK = '#1d2c5e';

/**
 * An electronic signature mark above a signature line (no handwritten image): a green check badge and
 * "ELECTRONICALLY SIGNED", the signer in an italic like a pen signature, and "Verified · <issue date>".
 * line: the y of the signature line (from the top); fonts: { label (bold sans), pen (italic serif), small (sans) }.
 */
function drawESignature(paint, page, fonts, { cx, line, signer, date, maxWidth, scale = 1 }) {
  const green = hex(VERIFIED_GREEN);
  // From the line up: "Verified · date", the signer (as large as fits), the badge and label.
  const verifiedY = line - 4 * scale;
  const penSize = fitSize(signer, fonts.pen, 15 * scale, 9, maxWidth);
  const penY = line - 14 * scale;
  page.drawText(signer, { x: cx - fonts.pen.widthOfTextAtSize(signer, penSize) / 2, y: H - penY, size: penSize, font: fonts.pen, color: hex(PEN_INK) });
  const label = 'ELECTRONICALLY SIGNED';
  const labelSize = 5.8 * scale;
  const tracking = 0.085; // under a tenth of the size, so the label copies as words
  const r = 4.1 * scale;
  const gap = 4 * scale;
  const labelW = spacedWidth(label, fonts.label, labelSize, tracking);
  const total = 2 * r + gap + labelW;
  const labelY = penY - penSize * 0.75 - 6 * scale;
  const bx = cx - total / 2 + r;
  const by = labelY - labelSize * 0.36;
  paint.fill(circle(bx, by, r), VERIFIED_GREEN);
  page.drawSvgPath(`M ${-r * 0.45} 0 L ${-r * 0.1} ${r * 0.38} L ${r * 0.5} ${-r * 0.36}`, {
    x: bx, y: H - by, borderColor: rgb(1, 1, 1), borderWidth: 1.05 * scale, borderLineCap: 1,
  });
  drawSpacedText(page, label, { x: bx + r + gap, y: labelY, size: labelSize, font: fonts.label, color: green, tracking });
  // Below the signer: verified, with the date it was signed (issued).
  const verified = `Verified · ${date}`;
  const vSize = 6.6 * scale;
  page.drawText(verified, { x: cx - fonts.small.widthOfTextAtSize(verified, vSize) / 2, y: H - verifiedY, size: vSize, font: fonts.small, color: hex('#6b6b73') });
}

/** Who an e-signature names: the signatory's name, or the academy when none is set. */
const signerOf = (sig) => printable((sig && sig.name) || '').trim() || 'Sloka Academy';

/**
 * The lines under the signature line (printed as text, as on the offer letter), the first in bold:
 * [name, designation, "Sloka Academy"], or without a name [designation, "Sloka Academy"].
 */
function signatoryLines(sig) {
  const name = printable((sig && sig.name) || '').trim();
  const designation = printable((sig && sig.designation) || '').trim() || 'Authorised Signatory';
  return name ? [name, designation, 'Sloka Academy'] : [designation, 'Sloka Academy'];
}

function finish(doc, data, kind) {
  doc.setTitle(`${kind.title} - ${printable(data.name)}`);
  doc.setAuthor('Sloka Academy');
  doc.setSubject(`${kind.title}: ${printable(data.domain)} (${printable(data.certificateId)})`);
  doc.setCreator('Sloka Academy');
  doc.setProducer('Sloka Academy');
  doc.setKeywords([printable(data.certificateId)]);
  doc.setCreationDate(new Date(data.issuedAt));
  doc.setModificationDate(new Date());
  return doc.save();
}

// ------------------------------------------------------------------ Internship Completion (the website's sample)

// Measured on the sample (2000 x 1414 px): P() turns its pixels into points.
const P = (px) => (px * W) / 2000;

/** The red and gold corner, top left; the bottom-right corner is the same turned half a turn. */
function drawCorner(paint, flip) {
  // A point of the corner design (measured top left) on the page.
  const at = ([x, y]) => (flip ? [W - x, H - y] : [x, y]);
  const shape = (pts) => poly(pts.map(at));
  const cx = P(20);
  const cy = P(16);
  const a = P(352); // along the top
  const b = P(282); // down the side
  // Along the hypotenuse (u, from its top end down to the side) and across it (n, towards the page's middle).
  const len = Math.hypot(a, b);
  const u = [-a / len, b / len];
  const n = [b / len, a / len];
  const along = (p, t, off = 0) => [p[0] + u[0] * t + n[0] * off, p[1] + u[1] * t + n[1] * off];
  const top = [cx + a, cy];
  const side = [cx, cy + b];

  // The thin gold diagonal beyond the red, running off the page.
  const lineOff = P(36);
  const lineT = P(3.2);
  paint.linear(
    shape([along(top, -len, lineOff), along(top, 2 * len, lineOff), along(top, 2 * len, lineOff + lineT), along(top, -len, lineOff + lineT)]),
    at([cx, cy]), at([cx + a, cy + b]), GOLD_LINE,
  );

  // The red: deep at the corner, brighter towards the edge, with a brighter band along the edge.
  paint.linear(shape([[cx, cy], top, side]), at([cx + a * 0.55, cy]), at([cx + a * 0.15, cy + b * 0.75]), [[0, '#3a0205'], [0.45, '#7c050c'], [1, '#a30a12']]);
  const bandIn = P(52);
  const b0 = along(top, len * 0.28);
  const b0i = along(top, len * 0.28, -bandIn);
  // Where the band's inner edge meets the side of the page.
  const b1i = along(side, (-b * bandIn) / a, -bandIn);
  paint.linear(shape([b0, side, b1i, b0i]), at(b0i), at(side), [[0, '#9e0a12'], [0.6, '#c3121b'], [1, '#d4161f']], { opacity: 0.85 });
  // A soft highlight across the deep red, as on the sample.
  paint.linear(shape([[cx + a * 0.52, cy], [cx + a * 0.8, cy], [cx + a * 0.3, cy + b * 0.42], [cx + a * 0.12, cy + b * 0.42]]), at([cx + a * 0.5, cy]), at([cx + a * 0.6, cy + b * 0.2]), [[0, '#d01820'], [1, '#8c0810']], { opacity: 0.35 });

  // The gold tab where the red meets the top edge.
  const tabW = P(44);
  const tabLen = len * 0.3;
  const g0 = top;
  const g1 = [top[0] + tabW, top[1]];
  const g2 = along(g1, tabLen);
  const g3 = along(top, tabLen);
  paint.linear(shape([g0, g1, g2, g3]), at(g3), at(g1), GOLD);

  // Fine gold edges along the two outer sides.
  const e = P(2.6);
  paint.linear(shape([[cx, cy], [cx + a + tabW, cy], [cx + a + tabW - e, cy + e], [cx + e, cy + e]]), at([cx, cy]), at([cx + a, cy]), GOLD_LINE);
  paint.linear(shape([[cx, cy], [cx + e, cy + e], [cx + e, cy + b], [cx, cy + b + e]]), at([cx, cy]), at([cx, cy + b]), GOLD_LINE);
}

/** The ribbon hanging from the top frame on the right, with the tagline. */
function drawRibbon(paint, page, fonts) {
  const left = P(1687);
  const right = P(1942);
  const top = P(28);
  const bottom = P(415);
  const notch = P(340);
  const cx = (left + right) / 2;
  paint.linear(poly([[left, top], [right, top], [right, bottom], [cx, notch], [left, bottom]]), [cx, top], [cx, bottom], [[0, '#4a0307'], [0.55, '#8b0a12'], [1, '#a50f17']]);
  // A gold line inside its sides and along the notch.
  const i = P(7);
  const t = P(3.2);
  const inner = (d) => [
    [left + d, top],
    [right - d, top],
    [right - d, bottom - d * 1.25],
    [cx, notch - d * 1.25],
    [left + d, bottom - d * 1.25],
  ];
  paint.linear([...poly(inner(i)), ...poly(inner(i + t))], [left, top], [right, bottom], GOLD_LINE, { evenOdd: true });
  // Tagline: white, letter-spaced capitals.
  const white = hex('#fbf7f2');
  [['KNOWLEDGE', 188], ['BUILDS', 225], ['OPPORTUNITIES', 261]].forEach(([word, y]) => {
    centredSpaced(page, word, cx, P(y), { size: 8.6, font: fonts.sans, color: white, tracking: 0.1 });
  });
  paint.linear(rect(P(1781), P(302), P(68), P(5)), [P(1781), 0], [P(1849), 0], GOLD);
}

/** The gold seal: scalloped rim, rings, stars, laurel wreath and the SA mark. */
function drawGoldSeal(paint, page, mark, { cx, cy, R }) {
  // A soft shadow under it.
  paint.fill(circle(cx + 1, cy + 1.8, R * 0.99), '#000000', { opacity: 0.05 });
  paint.fill(circle(cx + 0.5, cy + 0.9, R * 1.0), '#000000', { opacity: 0.04 });
  // Rim: rounded scallops with sharp valleys.
  const N = 40;
  const rim = radialOutline(cx, cy, (a) => R * 0.93 + R * 0.07 * Math.abs(Math.cos((N * a) / 2)), 1200);
  paint.linear(rim, [cx - R, cy - R], [cx + R, cy + R], GOLD);
  // Face.
  const face = R * 0.86;
  paint.linear(circle(cx, cy, face), [cx - face, cy - face * 1.1], [cx + face, cy + face], [[0, '#f6dd8c'], [0.35, '#d9ac4c'], [0.6, '#f0d07a'], [1, '#b0812c']]);
  paint.linear(ring(cx, cy, face, R * 0.025), [cx - face, cy - face], [cx + face, cy + face], [[0, '#7a5214'], [0.5, '#a87a2a'], [1, '#5e3e0c']], { evenOdd: true });
  paint.linear(ring(cx, cy, face * 0.92, R * 0.012), [cx - face, cy - face], [cx + face, cy + face], [[0, '#8a6020'], [1, '#6a4710']], { evenOdd: true });
  // Inner face: a gentle radial shine.
  paint.radial(circle(cx, cy, face * 0.9), [cx - face * 0.25, cy - face * 0.35], 0, face * 1.25, [[0, '#f8e3a0'], [0.55, '#dcb257'], [1, '#b8892f']]);

  // Laurel wreath: two branches rising from the bottom, the leaves in pairs, smaller towards the tips.
  const leafDark = '#6f4a10';
  const leafLight = '#9a6c22';
  const rw = face * 0.68;
  const from = 50; // degrees from the top: where the branches end, either side of the stars
  const to = 168; // where they start, near the bottom
  // A point of a branch (side -1 left, 1 right) on the page (y up), and its direction up the branch in degrees.
  const branch = (side, deg) => {
    const a = (side * deg * Math.PI) / 180;
    return { x: cx + rw * Math.sin(a), y: H - (cy - rw * Math.cos(a)), dir: (Math.atan2(side * Math.sin(a), -side * Math.cos(a)) * 180) / Math.PI };
  };
  for (const side of [-1, 1]) {
    const steps = 11;
    for (let s = 0; s <= steps; s++) {
      const node = branch(side, to - ((to - from) * s) / steps); // from the bottom up
      const scale = 1 - (s / steps) * 0.42;
      const leafLen = R * 0.15 * scale;
      const leafW = R * 0.052 * scale;
      for (const tilt of [34, -34]) {
        const ang = ((node.dir + tilt) * Math.PI) / 180;
        const off = leafLen * 0.55;
        page.drawEllipse({
          x: node.x + off * Math.cos(ang), y: node.y + off * Math.sin(ang), xScale: leafLen * 0.6, yScale: leafW,
          rotate: degrees(node.dir + tilt), color: hex(leafDark), borderColor: hex(leafLight), borderWidth: 0.35,
        });
      }
    }
    // The tip leaf.
    const tip = branch(side, from - 5);
    page.drawEllipse({ x: tip.x, y: tip.y, xScale: R * 0.06, yScale: R * 0.026, rotate: degrees(tip.dir), color: hex(leafDark) });
  }
  // The stems crossing at the bottom.
  for (const side of [-1, 1]) {
    const pts = [];
    for (let deg = from; deg <= 176; deg += 4) {
      const a = (side * deg * Math.PI) / 180;
      pts.push([cx + rw * Math.sin(a), cy - rw * Math.cos(a)]);
    }
    pts.push([cx - side * R * 0.09, cy + rw * 1.05]);
    const back = pts.slice().reverse().map(([x, y]) => [x + (x - cx) * -0.02, y + (y - cy) * -0.02]);
    paint.fill(poly([...pts, ...back]), leafDark);
  }
  // Three stars at the top.
  paint.fill(star(cx, cy - face * 0.64, R * 0.09), '#5e3e0c');
  paint.fill(star(cx - R * 0.2, cy - face * 0.58, R * 0.065), '#5e3e0c');
  paint.fill(star(cx + R * 0.2, cy - face * 0.58, R * 0.065), '#5e3e0c');
  // The SA mark.
  const mw = face * 1.0;
  const mh = (mark.height / mark.width) * mw;
  page.drawImage(mark, { x: cx - mw / 2, y: H - (cy + mh * 0.5), width: mw, height: mh });
}

async function renderInternship(doc, data, config, { signatory }) {
  const page = doc.addPage([W, H]);
  const paint = painter(doc, page);
  const serif = await doc.embedFont(StandardFonts.TimesRoman);
  const serifBold = await doc.embedFont(StandardFonts.TimesRomanBold);
  const serifItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const sans = await doc.embedFont(StandardFonts.Helvetica);
  const logo = await doc.embedPng(asset('logoSolid'));
  const mark = await doc.embedPng(asset('mark'));
  const sealMark = await doc.embedPng(asset('sealMark'));
  const INK = hex('#141416');
  const TEXT = hex('#26262b');
  const MUTED = hex('#6b6b73');

  // Paper and the faint SA behind the text.
  paint.fill(rect(0, 0, W, H), '#ffffff');
  const wmW = P(1080);
  const wmH = (mark.height / mark.width) * wmW;
  page.drawImage(mark, { x: (W - wmW) / 2, y: H - P(330) - wmH, width: wmW, height: wmH, opacity: 0.045 });

  // The double gold frame.
  paint.linear(frame(P(25), P(30), W - 2 * P(25), H - 2 * P(30), P(3.2)), [0, 0], [W, H], GOLD_LINE, { evenOdd: true });
  paint.linear(frame(P(37), P(42), W - 2 * P(37), H - 2 * P(42), P(2)), [0, 0], [W, H], GOLD_LINE, { evenOdd: true });

  drawCorner(paint, false);
  drawCorner(paint, true);
  drawRibbon(paint, page, { sans });

  // Logo and title.
  const logoW = P(282);
  page.drawImage(logo, { x: (W - logoW) / 2, y: H - P(66) - (logo.height / logo.width) * logoW, width: logoW, height: (logo.height / logo.width) * logoW });
  const titleText = 'INTERNSHIP CERTIFICATE';
  const titleSize = fitSize(titleText, serifBold, 40, 20, P(1156));
  page.drawText(titleText, { x: (W - serifBold.widthOfTextAtSize(titleText, titleSize)) / 2, y: H - P(393), size: titleSize, font: serifBold, color: INK });
  const certify = 'This is to certify that';
  page.drawText(certify, { x: (W - serifBold.widthOfTextAtSize(certify, 15.5)) / 2, y: H - P(465), size: 15.5, font: serifBold, color: TEXT });

  // The name, as large as fits, on a gold rule.
  const name = printable(data.name);
  const nameSize = fitSize(name, serifItalic, 50, 22, P(1240));
  const nameW = serifItalic.widthOfTextAtSize(name, nameSize);
  page.drawText(name, { x: (W - nameW) / 2, y: H - P(590), size: nameSize, font: serifItalic, color: INK });
  const ruleW = Math.min(P(1300), Math.max(P(862), nameW + P(80)));
  paint.linear(rect((W - ruleW) / 2, P(622), ruleW, P(2.6)), [(W - ruleW) / 2, 0], [(W + ruleW) / 2, 0], GOLD_LINE);

  // What was completed: the domain in quotes, then when it commenced (the offer letter's commencement date).
  const body = 13.4;
  const line1 = 'has successfully completed an internship at Sloka Academy in';
  page.drawText(line1, { x: (W - serif.widthOfTextAtSize(line1, body)) / 2, y: H - P(700), size: body, font: serif, color: TEXT });
  const domain = `“${printable(data.domain)}”`;
  const domainSize = fitSize(domain, serifBold, 22, 12, P(1300));
  page.drawText(domain, { x: (W - serifBold.widthOfTextAtSize(domain, domainSize)) / 2, y: H - P(772), size: domainSize, font: serifBold, color: INK });
  drawRuns(page, [{ text: `having ${KINDS.internship.commenced} `, font: serif }, { text: certificateDate(data.startDate), font: serifBold, color: INK, pad: 0.08 }, { text: '.', font: serif }], { cx: W / 2, y: P(830), size: body, color: TEXT });
  const para = [
    'During this internship, the student demonstrated a positive attitude,',
    'keen interest, and a commitment to learning and contributing to real-world projects.',
    'We wish them success in all their future endeavours.',
  ];
  para.forEach((t, i) => page.drawText(t, { x: (W - serif.widthOfTextAtSize(t, 12.9)) / 2, y: H - P(890 + i * 40), size: 12.9, font: serif, color: TEXT }));

  // Either side of the seal, on matching gold lines: the certificate's ID, issue date and where to verify it on the
  // left; the signatory on the right (an e-signature mark above the line, the name and designation below it).
  const issued = certificateDate(localDate(new Date(data.issuedAt)));
  const sansBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const line = P(1192);
  const goldLine = (cx) => paint.linear(rect(cx - P(190), line, P(380), P(2.6)), [cx - P(190), 0], [cx + P(190), 0], GOLD_LINE);
  const centred = (text, font, size, cx, y, color) => page.drawText(text, { x: cx - font.widthOfTextAtSize(text, size) / 2, y: H - y, size, font, color });
  const below = [P(1236), P(1277), P(1316)]; // baselines of the lines under a gold line

  const left = P(518);
  const id = printable(data.certificateId);
  const idLabel = 'CERTIFICATE ID';
  centredSpaced(page, idLabel, left, line - 31, { size: 5.8, font: sansBold, color: MUTED, tracking: 0.085 });
  centred(id, serifBold, fitSize(id, serifBold, 15, 9, P(360)), left, line - 12, INK);
  goldLine(left);
  centred(`Issued on ${issued}`, serifBold, 13.6, left, below[0], INK);
  const verifyAt = printable(`Verify at ${String(config.certVerifyUrl || '').replace(/^https?:\/\//, '').replace(/\/$/, '')}`);
  centred(verifyAt, serif, fitSize(verifyAt, serif, 13.2, 8, P(420)), left, below[1], TEXT);

  const right = P(1541);
  const sig = signatory;
  drawESignature(paint, page, { label: sansBold, pen: serifItalic, small: sans }, { cx: right, line, signer: signerOf(sig), date: issued, maxWidth: P(360) });
  goldLine(right);
  // Narrower than the line: the bottom-right corner's gold diagonal passes close by. The lines under the first share
  // one size.
  const [first, ...rest] = signatoryLines(sig);
  centred(first, serifBold, fitSize(first, serifBold, 13.6, 8, P(320)), right, below[0], INK);
  const restSize = Math.min(...rest.map((t) => fitSize(t, serif, 13.2, 8, P(320))));
  rest.forEach((text, i) => centred(text, serif, restSize, right, below[i + 1], TEXT));
  drawGoldSeal(paint, page, sealMark, { cx: P(1003), cy: P(1168), R: P(142) });

  await drawStamp(doc, page, data);
  return finish(doc, data, KINDS.internship);
}

// ------------------------------------------------------------------ Course Completion (the Sloka look)

/** The red medallion of the Course Completion Certificate. */
function drawMedallion(paint, page, { cx, cy, R, mark, fonts }) {
  paint.fill(circle(cx + 0.8, cy + 1.6, R), '#000000', { opacity: 0.12 });
  paint.linear(circle(cx, cy, R), [cx - R, cy - R], [cx + R, cy + R], [[0, '#ff3b42'], [0.45, '#e3141b'], [1, '#7a0a10']]);
  const warm = hex('#fbf7f2');
  paint.fill(ring(cx, cy, R * 0.9, R * 0.022), '#fbf7f2', { evenOdd: true, opacity: 0.9 });
  paint.fill(ring(cx, cy, R * 0.62, R * 0.018), '#fbf7f2', { evenOdd: true, opacity: 0.9 });
  const textR = R * 0.7;
  drawOnCircle(page, 'SLOKA ACADEMY', { cx, cy, r: textR, size: R * 0.12, font: fonts.bold, color: warm, tracking: 0.2 });
  drawOnCircle(page, 'COURSE COMPLETION', { cx, cy, r: textR + R * 0.095, size: R * 0.1, font: fonts.bold, color: warm, tracking: 0.14, bottom: true });
  for (const side of [-1, 1]) paint.fill(star(cx + side * R * 0.76, cy, R * 0.045), '#fbf7f2');
  const mw = R * 0.8;
  const mh = (mark.height / mark.width) * mw;
  page.drawImage(mark, { x: cx - mw / 2, y: H - cy - mh / 2, width: mw, height: mh });
}

async function renderCourse(doc, data, config, { signatory }) {
  const page = doc.addPage([W, H]);
  const paint = painter(doc, page);
  const sans = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const serifItalic = await doc.embedFont(StandardFonts.TimesRomanBoldItalic);
  const logo = await doc.embedPng(asset('logo')); // for dark backgrounds
  const mark = await doc.embedPng(asset('mark'));
  const lightMark = await doc.embedPng(asset('markLight'));
  const DARK = '#060608';
  const INK = hex('#111116');
  const TEXT = hex('#3a3a42');
  const MUTED = hex('#6f6a66');
  const RED = hex('#e3141b');
  const WARM = hex('#f3f0ec');
  const WARM_MUTED = hex('#a39d97');

  // Warm paper; the panel on the left, near black with the red used as light.
  paint.fill(rect(0, 0, W, H), '#fbf9f6');
  const panel = 252;
  paint.fill(rect(0, 0, panel, H), DARK);
  paint.radial(rect(0, 0, panel, H), [panel * 0.15, H * 1.04], 0, H * 0.8, [[0, '#6a0b11'], [0.4, '#260608'], [1, DARK]]);
  paint.radial(rect(0, 0, panel, H), [panel * 1.05, -20], 0, H * 0.5, [[0, '#2e070a'], [1, DARK]], { opacity: 0.7 });
  // Fine diagonal lines across the panel, barely there.
  for (let x = -H; x < panel; x += 9) paint.fill(poly([[x, H], [x + 0.35, H], [x + H + 0.35, 0], [x + H, 0]]), '#ffffff', { opacity: 0.018 });
  paint.fill(rect(panel, 0, 3.2, H), '#e3141b');

  // In the panel: the logo, the tagline, and the certificate's details at the foot.
  const logoW = 128;
  const logoH = (logo.height / logo.width) * logoW;
  page.drawImage(logo, { x: (panel - logoW) / 2, y: H - 58 - logoH, width: logoW, height: logoH });
  ['KNOWLEDGE', 'BUILDS', 'OPPORTUNITIES'].forEach((word, i) => centredSpaced(page, word, panel / 2, 58 + logoH + 40 + i * 15, { size: 8, font: bold, color: WARM_MUTED, tracking: 0.12 }));
  paint.fill(rect(panel / 2 - 14, 58 + logoH + 40 + 2 * 15 + 14, 28, 1.6), '#e3141b');

  const details = [
    ['CERTIFICATE ID', printable(data.certificateId)],
    ['ISSUED ON', certificateDate(localDate(new Date(data.issuedAt)))],
    ['VERIFY AT', printable(String(config.certVerifyUrl || '').replace(/^https?:\/\//, '').replace(/\/$/, ''))],
  ];
  let dy = H - 150;
  const dx = 40;
  for (const [label, value] of details) {
    drawSpacedText(page, label, { x: dx, y: dy, size: 6.4, font: bold, color: WARM_MUTED, tracking: 0.14 });
    const vs = fitSize(value, bold, 9.6, 6, panel - dx * 2);
    page.drawText(value, { x: dx, y: H - (dy + 14), size: vs, font: bold, color: WARM });
    dy += 36;
  }

  // The certificate itself, on the paper.
  const left = panel + 58;
  const right = W - 56;
  const width = right - left;
  // A faint SA, large, behind the right of the text and cut by the edge of the page.
  const wmW = 430;
  const wmH = (mark.height / mark.width) * wmW;
  page.drawImage(mark, { x: W - wmW * 0.62, y: (H - wmH) / 2 + 40, width: wmW, height: wmH, opacity: 0.022 });
  // A hairline frame inside the paper, with red corners.
  paint.fill(frame(panel + 18, 18, W - panel - 36, H - 36, 0.6), '#d9d6d2', { evenOdd: true });
  for (const [x, y, sx, sy] of [[panel + 18, 18, 1, 1], [W - 18, 18, -1, 1], [panel + 18, H - 18, 1, -1], [W - 18, H - 18, -1, -1]]) {
    paint.fill(poly([[x, y], [x + sx * 34, y], [x + sx * 34, y + sy * 2], [x + sx * 2, y + sy * 2], [x + sx * 2, y + sy * 34], [x, y + sy * 34]]), '#e3141b');
  }

  let y = 98;
  drawSpacedText(page, 'COURSE COMPLETION', { x: left, y, size: 9, font: bold, color: RED, tracking: 0.2 });
  y += 52;
  drawSpacedText(page, 'CERTIFICATE', { x: left - 2, y, size: 46, font: bold, color: INK, tracking: 0.06 });
  y += 26;
  const ofW = spacedWidth('OF COMPLETION', sans, 15, 0.3);
  drawSpacedText(page, 'OF COMPLETION', { x: left, y, size: 15, font: sans, color: TEXT, tracking: 0.3 });
  paint.fill(rect(left + ofW + 14, y - 5.4, Math.max(0, width - ofW - 14), 0.8), '#e3141b');

  y += 54;
  page.drawText('This is to certify that', { x: left, y: H - y, size: 12, font: sans, color: TEXT });
  const name = printable(data.name);
  const nameSize = fitSize(name, serifItalic, 44, 20, width);
  y += 52;
  page.drawText(name, { x: left, y: H - y, size: nameSize, font: serifItalic, color: INK });
  y += 16;
  paint.fill(rect(left, y, width, 0.8), '#cfcac4');
  paint.fill(rect(left, y - 0.6, 56, 2), '#e3141b');

  y += 36;
  drawRuns(page, [{ text: `${KINDS.course.commenced} `, font: sans }, { text: certificateDate(data.startDate), font: bold, color: INK, pad: 0.05 }], { x: left, y, size: 12.5, color: TEXT });
  y += 21;
  page.drawText('and has successfully completed the course in', { x: left, y: H - y, size: 12.5, font: sans, color: TEXT });
  const domain = printable(data.domain);
  const domainSize = fitSize(domain, bold, 23, 12, width);
  y += 36;
  page.drawText(domain, { x: left, y: H - y, size: domainSize, font: bold, color: INK });
  y += 26;
  page.drawText("Awarded for completing the program's structured learning and practical project work.", { x: left, y: H - y, size: 10, font: sans, color: MUTED });

  // The medallion on the left; the signatory on the right (an e-signature mark above the line, the name and
  // designation below it).
  const sigY = H - 96;
  const sigW = 190;
  const pen = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const issued = certificateDate(localDate(new Date(data.issuedAt)));
  const cx = right - sigW / 2;
  drawESignature(paint, page, { label: bold, pen, small: sans }, { cx, line: sigY, signer: signerOf(signatory), date: issued, maxWidth: sigW });
  paint.fill(rect(cx - sigW / 2, sigY, sigW, 0.8), '#1b1b20');
  signatoryLines(signatory).forEach((text, i) => {
    const font = i === 0 ? bold : sans;
    const size = fitSize(text, font, i === 0 ? 10 : 8.8, 6, sigW + 30);
    page.drawText(text, { x: cx - font.widthOfTextAtSize(text, size) / 2, y: H - (sigY + 15 + i * 13), size, font, color: i === 0 ? INK : MUTED });
  });
  drawMedallion(paint, page, { cx: left + 46, cy: sigY - 6, R: 46, mark: lightMark, fonts: { bold } });

  await drawStamp(doc, page, data);
  return finish(doc, data, KINDS.course);
}

/**
 * Render a program certificate. data: { kind ('course' | 'internship'), certificateId, name, domain, startDate
 * (YYYY-MM-DD: the offer letter's commencement date), issuedAt, revoked?, preview? }.
 * signatory: { name?, designation }, the one signatory (an e-signature mark, then the name and designation as text).
 * A revoked certificate is stamped REVOKED; a preview is stamped PREVIEW.
 */
async function renderProgramCertificatePdf(data, config, { signatory = null } = {}) {
  if (!KINDS[data.kind]) throw new Error(`Unknown certificate kind: ${data.kind}`);
  const doc = await PDFDocument.create();
  const bytes = data.kind === 'course' ? await renderCourse(doc, data, config, { signatory }) : await renderInternship(doc, data, config, { signatory });
  return Buffer.from(bytes);
}

module.exports = { renderProgramCertificatePdf, certificateDate, KINDS };
