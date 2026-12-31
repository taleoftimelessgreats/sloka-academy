'use strict';

const { PDFDocument, StandardFonts } = require('pdf-lib');
const { printable, drawStamp } = require('./certificatePdf');
const { letterhead, letterheadAssets, pageNumbers, drawSpaced, A4, MARGIN_X, COLOURS } = require('./offerLetterPdf');

/**
 * The project brief a student receives: one A4 document on the Sloka letterhead, laid out as the offer letter and
 * the invoice are (src/offerLetterPdf.js), so the three look like one family.
 *
 * It prints what the student has to do (objective, scope, deliverables), the curriculum sessions the project is
 * drawn from, and how the work is submitted and marked. A brief given to a student also carries their name and
 * Student ID; the library copy staff download does not.
 */

const { INK, ACCENT, MUTED, HAIRLINE, PANEL } = COLOURS;
const [W, H] = A4;
const SIZE = 10; // body text
const LEAD = SIZE * 1.45;

/** Words of `text` wrapped to `maxWidth` at `size`. */
function wrap(text, font, size, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of printable(text).split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Render a project brief. brief: { projectId, title, domain, objective, scope: [], deliverables: [], sessions:
 * [{ n, topic }], note?, student?: { name, studentId }, issuedOn, submission: [], evaluation: [], preview? }.
 */
async function renderProjectBriefPdf(brief, config, { head }) {
  const doc = await PDFDocument.create();
  const assets = await letterheadAssets(doc);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const italic = await doc.embedFont(StandardFonts.HelveticaOblique);

  const contacts = {
    address: (head && head.address) || [],
    email: head && head.email,
    phone: head && head.phone,
    website: (head && head.website) || String(config.siteUrl || '').replace(/^https?:\/\//, '').replace(/\/$/, ''),
  };
  const meta = { ref: brief.projectId, date: brief.issuedOn };

  const pages = [];
  const left = MARGIN_X;
  const maxWidth = W - 2 * MARGIN_X;
  const top = H - 150; // below the letterhead block
  const bottom = 70; // above the footer rule
  let page = null;
  let y = 0;

  const newPage = async () => {
    page = await letterhead(doc, assets, contacts, meta);
    pages.push(page);
    y = top;
  };
  // Start a new page when `height` more points will not fit.
  const room = async (height) => {
    if (!page || y - height < bottom) await newPage();
  };
  const text = (s, { font = regular, size = SIZE, color = INK, x = left } = {}) => {
    page.drawText(printable(s), { x, y, size, font, color });
  };

  await newPage();

  // ---- title block
  drawSpaced(page, 'INTERNSHIP PROJECT BRIEF', { x: left, y, size: 8, font: bold, color: ACCENT, tracking: 0.085 });
  y -= 22;
  for (const line of wrap(brief.title, bold, 17, maxWidth)) {
    text(line, { font: bold, size: 17 });
    y -= 21;
  }
  y -= 2;
  page.drawRectangle({ x: left, y, width: 54, height: 2, color: ACCENT });
  y -= 18;

  // ---- details panel: what this is, and (for an assigned brief) who it is for
  const rows = [
    ['Project ID', brief.projectId],
    ['Course domain', brief.domain],
    ...(brief.student ? [['Student', brief.student.name], ...(brief.student.studentId ? [['Student ID', brief.student.studentId]] : [])] : []),
    ['Issued on', brief.issuedOn],
  ];
  const pad = 10;
  const labelW = 120;
  const rowH = LEAD;
  const panelH = rows.length * rowH + pad;
  await room(panelH + 10);
  page.drawRectangle({ x: left, y: y - panelH + rowH - 2, width: maxWidth, height: panelH, color: PANEL });
  page.drawRectangle({ x: left, y: y - panelH + rowH - 2, width: 2.2, height: panelH, color: ACCENT });
  for (const [label, value] of rows) {
    text(label, { size: SIZE * 0.92, color: MUTED, x: left + pad + 4 });
    text(value, { font: bold, x: left + pad + labelW });
    y -= rowH;
  }
  y -= 14;

  // ---- sections
  const heading = async (title) => {
    await room(LEAD * 3);
    y -= LEAD * 0.3;
    const w = drawSpaced(page, title.toUpperCase(), { x: left, y, size: SIZE * 0.82, font: bold, color: ACCENT, tracking: 0.085 });
    page.drawRectangle({ x: left + w + 8, y: y + SIZE * 0.26, width: Math.max(0, maxWidth - w - 8), height: 0.5, color: HAIRLINE });
    y -= LEAD * 1.1;
  };
  const paragraph = async (s, { font = regular, size = SIZE, color = INK } = {}) => {
    for (const line of wrap(s, font, size, maxWidth)) {
      await room(LEAD);
      text(line, { font, size, color });
      y -= size * 1.45;
    }
    y -= LEAD * 0.35;
  };
  /** A bullet list; the wrapped lines hang under the first, clear of the marker, and a bullet is not split. */
  const bullets = async (items, { numbered = false } = {}) => {
    for (const [i, item] of items.entries()) {
      const marker = numbered ? `${i + 1}.` : '\u2022';
      const indent = numbered ? 22 : 14;
      const lines = wrap(item, regular, SIZE, maxWidth - indent);
      const height = lines.length * LEAD;
      // Start a new page rather than break the bullet, unless it is too tall to fit on a page of its own.
      if (y - height < bottom && height <= top - bottom) await newPage();
      for (const [j, line] of lines.entries()) {
        await room(LEAD);
        if (j === 0) text(marker, { x: left + (numbered ? 2 : 4), color: numbered ? MUTED : ACCENT });
        text(line, { x: left + indent });
        y -= LEAD;
      }
      y -= LEAD * 0.15;
    }
    y -= LEAD * 0.3;
  };

  await heading('Objective');
  await paragraph(brief.objective);

  await heading('Scope of work');
  await bullets(brief.scope);

  await heading('Deliverables');
  await bullets(brief.deliverables);

  await heading('Curriculum this project draws on');
  if (brief.sessions.length) {
    await paragraph('Every requirement above is covered by these sessions of your course. Nothing outside them is needed.', { font: italic, size: SIZE * 0.92, color: MUTED });
    for (const s of brief.sessions) {
      const lines = wrap(`Session ${String(s.n).padStart(2, '0')}  ${s.topic}`, regular, SIZE * 0.92, maxWidth - 14);
      const height = lines.length * LEAD * 0.95;
      if (y - height < bottom && height <= top - bottom) await newPage();
      for (const [j, line] of lines.entries()) {
        await room(LEAD * 0.95);
        text(line, { x: left + (j === 0 ? 4 : 18), size: SIZE * 0.92, color: j === 0 ? INK : MUTED });
        y -= LEAD * 0.95;
      }
    }
    y -= LEAD * 0.4;
  } else if (brief.note) {
    await paragraph(brief.note, { font: italic, size: SIZE * 0.92, color: MUTED });
  }

  await heading('How to submit');
  await bullets(brief.submission, { numbered: true });

  await heading('How your work is assessed');
  await bullets(brief.evaluation);

  if (brief.preview) for (const p of pages) await drawStamp(doc, p, { preview: true });
  pageNumbers(pages, assets, brief.projectId);

  doc.setTitle(`${printable(brief.title)} - Project Brief`);
  doc.setAuthor('Sloka Academy');
  doc.setSubject(`${printable(brief.domain)} project brief (${printable(brief.projectId)})`);
  doc.setCreator('Sloka Academy');
  doc.setProducer('Sloka Academy');
  return Buffer.from(await doc.save());
}

module.exports = { renderProjectBriefPdf };
