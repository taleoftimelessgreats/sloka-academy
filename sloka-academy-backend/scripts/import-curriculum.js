'use strict';

/**
 * Builds src/data/curriculum.json from the "Classes" workbook (one column per course domain, one row per session):
 *
 *   node scripts/import-curriculum.js "path/to/Classes.xlsx"
 *
 * The server never runs this; it only reads the JSON. Run it again when the workbook changes, then check the
 * output and run `npm test` (test/projects.test.js checks every project against the curriculum).
 *
 * The workbook is read with Node's own zip/XML handling (an .xlsx is a zip of XML), so there is no dependency.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT = path.join(__dirname, '..', 'src', 'data', 'curriculum.json');

// The sheet's column headings, mapped to the course master's names (src/db.js COURSE_SEED). A heading that is not
// here is reported, so a new column is never silently dropped.
const DOMAIN_NAMES = {
  '.NET': '.NET',
  AgenticAi: 'Agentic AI',
  'AI\\ML': 'AI/ML',
  AutoCAD: 'AutoCAD',
  AWS: 'AWS',
  Bioinformatics: 'Bioinformatics',
  Blockchain: 'Blockchain',
  'Business Analytics': 'Business Analytics',
  ClinicalSAS: 'Clinical SAS',
  CyberSecurity: 'Cyber Security',
  'Data Analytics': 'Data Analytics',
  'Data Engineering': 'Data Engineering',
  'Data Science': 'Data Science',
  'Data Structures': 'Data Structures',
  DevOps: 'DevOps',
  'Digital Marketing': 'Digital Marketing',
  'Embedded Systems': 'Embedded Systems',
  Enterpreneurship: 'Entrepreneurship',
  Finance: 'Finance',
  'Full Stack': 'Full Stack',
  'Genetic Engineering': 'Genetic Engineering',
  'Generative AI&LLMs': 'Generative AI & LLM',
  HR: 'HR',
  'Hybrid Electric Vehicles': 'Hybrid Electric Vehicles',
  IOT: 'Internet of Things (IoT)',
  'Investment Banking': 'Investment Banking',
  'Java Full Stack': 'Java Full Stack',
  'Java Programming': 'Java Programming',
  'Nano Science&NanoTechnology': 'Nano Science & Nanotechnology',
  'Python Full Stack': 'Python Full Stack Development',
  'Python Programming': 'Python Programming',
  'Quntum Computiing': 'Quantum Computing',
  Robotics: 'Robotics',
  Saleforce: 'Salesforce',
  SAP: 'SAP',
  'Selenium Testing': 'Selenium Testing with Java',
  'Service Now': 'ServiceNow',
  'Supplychain Management': 'Supply Chain Management',
  'UI\\UX': 'UI/UX Design',
  VLSI: 'VLSI',
};

// The workbook has two HR columns: one with the real topics, one with "HUMAN RESOURCE" in every row. Only the
// first is used; the second is skipped by its column letter.
const SKIP_COLUMNS = ['AU'];

/** A topic that names no concept: the session is kept (the numbering is the sheet's) but marked. */
const PLACEHOLDER = [
  /^human resource$/i,
  /^sap fico$/i,
  /^cyber ?security$/i,
  /^class ?\d+$/i,
  /^ds_store/i,
  /^undetermined/i,
  /^[a-z]+_?ai_?class$/i,
];

// Misspellings in the workbook, corrected because the topics are printed on the students' project briefs. Each is
// a whole word, matched without regard to case.
const TYPO_FIXES = [
  ['typesof', 'types of'],
  ['applictaion', 'application'],
  ['dmerits', 'demerits'],
  ['charecteristics', 'characteristics'],
  ['requirement', 'requirements'],
  ['Clearing Data', 'Cleaning Data'],
  ['joints', 'joins'],
  ['Subsequences', 'Subqueries'],
  ['MangoDB', 'MongoDB'],
  ['Experiance', 'Experience'],
  ['Compnay', 'Company'],
  ['Avalibilty', 'Availability'],
  ['Measurment', 'Measurement'],
  ['electromachanical', 'electromechanical'],
  ['ntroduction', 'Introduction'],
  ['Mastring', 'Mastering'],
];

/** Tidy a topic: video file names, stray extensions, double spaces, trailing stops. */
function cleanTopic(raw) {
  let t = String(raw).replace(/\s+/g, ' ').trim();
  t = t.replace(/\.(mp4|docx?|pdf)\b/gi, ''); // "...Readings.mp4"
  t = t.replace(/\((?:\d{3,4}p)\)/gi, ''); // "(1080p)"
  t = t.replace(/^Copy of\s*/i, '').replace(/^\d+-\s*/, '');
  // Whole topics written as file names: "funding_and_financing", "Agentic_AI_Class"
  if (/^[^\s]*_[^\s]*$/.test(t.replace(/\s*\(.*\)\s*/g, '').trim()) || t.split(' ').length <= 2) {
    if (t.includes('_')) t = t.replace(/_/g, ' ');
  }
  t = t.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/\s*&\s*/g, ' & ').replace(/\s*,\s*/g, ', ').replace(/\s+/g, ' ').trim();
  t = t.replace(/[.\s]+$/, '').trim();
  if (t && t === t.toUpperCase() && /[A-Z]{4}/.test(t)) {
    // Headings typed in capitals read better in sentence case, keeping short acronyms.
    t = t
      .toLowerCase()
      .replace(/\b([a-z])/g, (m, c, i) => (i === 0 ? c.toUpperCase() : c))
      .replace(/\b(autocad|aec|ps|seo|esps|ui|ux|iot|sql|api)\b/gi, (m) => m.toUpperCase());
    t = t.charAt(0).toUpperCase() + t.slice(1);
  }
  for (const [wrong, right] of TYPO_FIXES) {
    t = t.replace(new RegExp(`\\b${wrong}\\b`, 'gi'), (m) => (m[0] === m[0].toUpperCase() ? right.charAt(0).toUpperCase() + right.slice(1) : right));
  }
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// ---- the smallest .xlsx reader that serves: the shared strings and one sheet's cells

function readZip(file) {
  const buf = fs.readFileSync(file);
  const entries = new Map();
  // Walk the central directory from the end-of-central-directory record.
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('Not a .xlsx file (no zip directory).');
  let at = buf.readUInt32LE(eocd + 16);
  const count = buf.readUInt16LE(eocd + 10);
  for (let i = 0; i < count; i++) {
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    const offset = buf.readUInt32LE(at + 42);
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const localExtra = buf.readUInt16LE(offset + 28);
    const localName = buf.readUInt16LE(offset + 26);
    const start = offset + 30 + localName + localExtra;
    const raw = buf.subarray(start, start + size);
    entries.set(name, method === 0 ? raw : zlib.inflateRawSync(raw));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

const decode = (s) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

function sharedStrings(xml) {
  if (!xml) return [];
  return [...xml.toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decode(t[1])).join(''),
  );
}

/**
 * { 'B2': 'C# Fundamentals', ... } for one sheet. An empty cell is written `<c r="D1" s="2"/>`, so the match must
 * end at `/>` as well as at `</c>`: otherwise it runs on and takes the next cell's value.
 */
function sheetCells(xml, strings) {
  const cells = {};
  for (const m of xml.toString('utf8').matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const [, ref, attrs, body] = m;
    const v = body && /<v>([\s\S]*?)<\/v>/.exec(body);
    if (!v) continue;
    cells[ref] = / t="s"/.test(attrs) ? strings[Number(v[1])] : decode(v[1]);
  }
  return cells;
}

function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node scripts/import-curriculum.js "path/to/Classes.xlsx"');
  const zip = readZip(file);
  const strings = sharedStrings(zip.get('xl/sharedStrings.xml'));
  const cells = sheetCells(zip.get('xl/worksheets/sheet1.xml'), strings);

  const headers = Object.keys(cells)
    .filter((ref) => /^[A-Z]+1$/.test(ref))
    .map((ref) => ({ column: ref.slice(0, -1), header: String(cells[ref]).replace(/\s+/g, ' ').trim() }))
    .filter((c) => c.column !== 'A' && !SKIP_COLUMNS.includes(c.column))
    .sort((a, b) => a.column.length - b.column.length || a.column.localeCompare(b.column));

  const unknown = headers.filter((h) => !DOMAIN_NAMES[h.header]);
  if (unknown.length) throw new Error(`Columns with no course domain in DOMAIN_NAMES: ${unknown.map((u) => `${u.column} "${u.header}"`).join(', ')}`);

  const out = headers.map(({ column, header }) => {
    const sessions = [];
    for (let row = 2; row <= 101; row++) {
      const raw = cells[`${column}${row}`];
      if (!raw || !String(raw).trim()) continue;
      const topic = cleanTopic(raw);
      if (!topic) continue;
      const n = Number((/\d+/.exec(cells[`A${row}`] || '') || [row - 1])[0]);
      sessions.push({ n, topic, ...(PLACEHOLDER.some((re) => re.test(topic)) ? { placeholder: true } : {}) });
    }
    return { domain: DOMAIN_NAMES[header], sheetColumn: column, sheetHeader: header, sessions };
  });
  out.sort((a, b) => a.domain.localeCompare(b.domain));

  fs.writeFileSync(OUT, `${JSON.stringify(out, null, 1)}\n`);
  const totals = out.reduce((n, d) => n + d.sessions.length, 0);
  const vague = out.filter((d) => d.sessions.every((s) => s.placeholder)).map((d) => d.domain);
  console.log(`Wrote ${OUT}: ${out.length} domains, ${totals} sessions.`);
  console.log(`Sessions with no topic named: ${out.reduce((n, d) => n + d.sessions.filter((s) => s.placeholder).length, 0)}`);
  if (vague.length) console.log(`Domains whose sessions name no topics: ${vague.join(', ')}`);
}

main();
