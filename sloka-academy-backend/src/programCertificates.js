'use strict';

const { renderProgramCertificatePdf, certificateDate, KINDS } = require('./programCertificatePdf');
const { verifyLink, printable } = require('./certificatePdf');
const { generateCertificateId } = require('./certIds');
const { isWinAnsi } = require('./validation');
const { localDate, HttpError } = require('./util');
const { isDuplicate } = require('./db');

/**
 * The certificates of an internship registration (an enrollment): the Course Completion Certificate (the Internship
 * Course Program) and the Internship Completion Certificate (its Short-Term Internship). Each registration can have
 * one of each, issued separately by staff once the student has completed that part.
 *
 * What a certificate prints is read from the records each time it is rendered (as for career guidance
 * certificates): the student's name from the student master, the course domain of the registration, and the start
 * date from the registration's offer letter (its commencement date), so it always matches the offer letter. While a
 * certificate is valid, the offer letter's start date cannot change (offerLetters.js refuses).
 *
 * IDs look like SLK-CC-2026-7K4M9Q2X (Course Completion) and SLK-IC-2026-7K4M9Q2X (Internship Completion): random,
 * not sequential, and verified on the website's Verify page like every other certificate.
 */

const KIND_IDS = Object.keys(KINDS);
const ID_CODES = { course: 'CC', internship: 'IC' };
const SIGNATORY_SLOTS = [1, 2];
// What the sample internship certificate prints under its two signatures.
const SIGNATORY_DEFAULTS = { 1: { name: '', designation: 'Director' }, 2: { name: '', designation: 'Authorized Signatory' } };
const SIGNATURE_MAX_BYTES = 1024 * 1024;

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const pad = (n) => String(n).padStart(2, '0');

/** "8 March 2026" (an offer letter's printed date) -> "2026-03-08", or null. */
function parsePrintedDate(text) {
  const m = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/.exec(String(text || '').trim());
  const month = m ? MONTHS.indexOf(m[2].toLowerCase()) : -1;
  return m && month >= 0 ? `${m[3]}-${pad(month + 1)}-${pad(Number(m[1]))}` : null;
}

/**
 * The start date an offer letter prints (YYYY-MM-DD), or null: the internship start date entered when it was
 * issued, or, for letters from before that was asked for, the date printed in its snapshot (the batch start date).
 */
function letterStartDate(letter) {
  if (!letter) return null;
  if (letter.internship_start_date) return letter.internship_start_date;
  try {
    return parsePrintedDate(JSON.parse(letter.content).values.internship_start_date);
  } catch {
    return null;
  }
}

/** What kind of image an upload is (its first bytes): 'png' | 'jpeg' | null. */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  return null;
}

const SELECT = `
  SELECT pc.*, e.student_id, e.course_id, e.fee_paise, e.paid_paise, e.bd_associate_id, st.name, st.email, st.student_code, c.name AS course_name,
    ib.name AS issued_by_name, rb.name AS revoked_by_name
  FROM program_certificates pc
  JOIN enrollments e ON e.id = pc.enrollment_id
  JOIN students st ON st.id = e.student_id
  JOIN courses c ON c.id = e.course_id
  LEFT JOIN users ib ON ib.id = pc.issued_by
  LEFT JOIN users rb ON rb.id = pc.revoked_by`;

function createProgramCertificates({ db, config, settings, notifier, audit }) {
  const now = () => new Date().toISOString();
  const emailEnabled = () => Boolean(notifier && notifier.studentEmailEnabled);
  const conflict = (error, message) => new HttpError(409, { error, message });

  const offerLetter = (enrollmentId) => db.get('SELECT * FROM offer_letters WHERE enrollment_id = ?', [enrollmentId]);
  const row = (enrollmentId, kind) => db.get(`${SELECT} WHERE pc.enrollment_id = ? AND pc.kind = ?`, [enrollmentId, kind]);

  async function event(certId, type, detail, actorId) {
    await db.run('INSERT INTO program_certificate_events (certificate_id, type, detail, actor_id, created_at) VALUES (?, ?, ?, ?, ?)', [certId, type, detail, actorId, now()]);
  }

  async function events(certId) {
    return (
      await db.all(
        `SELECT e.*, u.name AS actor_name FROM program_certificate_events e LEFT JOIN users u ON u.id = e.actor_id
        WHERE e.certificate_id = ? ORDER BY e.created_at DESC, e.id DESC`,
        [certId],
      )
    ).map((e) => ({ type: e.type, detail: e.detail, actor: e.actor_id ? { id: e.actor_id, name: e.actor_name } : null, createdAt: e.created_at }));
  }

  /** A certificate as the portal shows it; startDate is what it prints (the offer letter's). */
  async function toApi(r, letter, { withEvents = true } = {}) {
    return {
      id: r.id,
      certificateId: r.certificate_id,
      kind: r.kind,
      title: KINDS[r.kind].title,
      programme: KINDS[r.kind].programme,
      status: r.status,
      name: r.name,
      domain: r.course_name,
      startDate: letterStartDate(letter),
      issuedAt: r.issued_at,
      issuedBy: r.issued_by ? { id: r.issued_by, name: r.issued_by_name ?? null } : null,
      revokedAt: r.revoked_at ?? null,
      revokedBy: r.revoked_by ? { id: r.revoked_by, name: r.revoked_by_name ?? null } : null,
      revokedReason: r.revoked_reason ?? null,
      emailStatus: r.email_status ?? null, // sent | failed | null (not emailed)
      emailError: r.email_error ?? null,
      sentAt: r.sent_at ?? null,
      verifyUrl: verifyLink(config.certVerifyUrl, r.certificate_id),
      events: withEvents ? await events(r.id) : undefined,
    };
  }

  /**
   * Why a certificate cannot be issued for this registration yet, or null. e: { fee_paise, paid_paise }.
   * The start date comes from the offer letter, so there must be one; the fee must be fully paid (as for the
   * letter); and the program must have started.
   */
  function blocker(e, letter, today = localDate()) {
    const start = letterStartDate(letter);
    // In the order staff deal with them: the fee, then the offer letter (issued once the fee is paid).
    if (e.paid_paise < e.fee_paise) {
      return { error: 'balance_due', message: `Certificates are issued once the fee is fully paid and the offer letter is issued. ₹${((e.fee_paise - e.paid_paise) / 100).toLocaleString('en-IN')} is still due.` };
    }
    if (!letter) return { error: 'offer_letter_required', message: 'Issue the offer letter first: the certificate prints the start date from it.' };
    if (!start) return { error: 'offer_letter_required', message: 'The offer letter has no internship start date. Regenerate it with the start date first.' };
    if (start > today) return { error: 'not_started', message: `The program starts on ${certificateDate(start)}: certificates can be issued once it has started.` };
    return null;
  }

  /**
   * Both certificates of a registration for its profile: { startDate, blocked: { error, message } | null (why
   * none can be issued yet), items: { course: certificate | null, internship: certificate | null }, emailEnabled }.
   */
  async function forEnrollment(enrollmentId) {
    const [e, letter, rows] = await Promise.all([
      db.get('SELECT id, fee_paise, paid_paise FROM enrollments WHERE id = ?', [enrollmentId]),
      offerLetter(enrollmentId),
      db.all(`${SELECT} WHERE pc.enrollment_id = ?`, [enrollmentId]),
    ]);
    if (!e) return null;
    const items = Object.fromEntries(KIND_IDS.map((k) => [k, null]));
    for (const r of rows) items[r.kind] = await toApi(r, letter);
    return { startDate: letterStartDate(letter), blocked: blocker(e, letter), items, emailEnabled: emailEnabled() };
  }

  async function get(enrollmentId, kind) {
    const r = await row(enrollmentId, kind);
    return r ? toApi(r, await offerLetter(enrollmentId)) : null;
  }

  /**
   * Issue the registration's certificate of this kind. Throws HttpError 409: offer_letter_required, balance_due,
   * not_started, already_issued. Resolves to the certificate.
   */
  async function issue(enrollmentId, kind, actorId) {
    const id = await db.transaction(async () => {
      const e = await db.get(
        `SELECT e.id, e.fee_paise, e.paid_paise, st.name, c.name AS course_name FROM enrollments e
        JOIN students st ON st.id = e.student_id JOIN courses c ON c.id = e.course_id WHERE e.id = ? FOR UPDATE`,
        [enrollmentId],
      );
      if (!e) return null;
      const letter = await offerLetter(enrollmentId);
      const blocked = blocker(e, letter);
      if (blocked) throw conflict(blocked.error, blocked.message);
      if (!isWinAnsi(e.name)) throw conflict('unprintable_name', "The student's name has characters the certificate fonts cannot print. Correct it on the student master record first.");
      const existing = await db.get('SELECT id FROM program_certificates WHERE enrollment_id = ? AND kind = ?', [enrollmentId, kind]);
      if (existing) throw conflict('already_issued', `The ${KINDS[kind].title} has already been issued for this registration.`);
      const t = now();
      const year = localDate().slice(0, 4);
      // Random IDs: retry on the (unlikely) clash with an existing one.
      for (let attempt = 0; ; attempt++) {
        const certificateId = generateCertificateId(`${config.certIdPrefix}-${ID_CODES[kind]}`, year);
        try {
          const r = await db.run(
            `INSERT INTO program_certificates (certificate_id, enrollment_id, kind, status, issued_by, issued_at, updated_at)
            VALUES (?, ?, ?, 'issued', ?, ?, ?)`,
            [certificateId, enrollmentId, kind, actorId, t, t],
          );
          const start = certificateDate(letterStartDate(letter));
          await event(r.insertId, 'issued', `Issued: ${e.name}, ${e.course_name}, commenced ${start}`, actorId);
          await audit.log({
            actorId, entity: 'program_certificate', entityId: certificateId, action: 'create',
            summary: `Issued the ${KINDS[kind].title} ${certificateId} to ${e.name} (${e.course_name}, commenced ${start})`,
          });
          return r.insertId;
        } catch (err) {
          if (isDuplicate(err, 'uq_program_certificates_code') && attempt < 4) continue;
          if (isDuplicate(err, 'uq_program_certificates_kind')) throw conflict('already_issued', `The ${KINDS[kind].title} has already been issued for this registration.`);
          throw err;
        }
      }
    });
    return id ? get(enrollmentId, kind) : null;
  }

  // ---- signatories: printed under the two signatures of both certificates

  async function signatories({ withImages = false } = {}) {
    const s = await settings.all();
    const images = await db.all(`SELECT slot, file_type, ${withImages ? 'data,' : ''} LENGTH(data) AS size, updated_at FROM certificate_signatures`);
    return SIGNATORY_SLOTS.map((slot) => {
      const img = images.find((i) => i.slot === slot);
      return {
        slot,
        name: s[`program_cert_signatory${slot}_name`] ?? SIGNATORY_DEFAULTS[slot].name,
        designation: s[`program_cert_signatory${slot}_designation`] ?? SIGNATORY_DEFAULTS[slot].designation,
        signature: img ? { type: img.file_type, size: img.size, updatedAt: img.updated_at } : null,
        image: withImages && img ? { type: img.file_type, bytes: Buffer.from(img.data) } : undefined,
      };
    });
  }

  /** Validate { signatories: [{ name, designation }, { name, designation }] }. Returns { values, errors }. */
  function validateSignatories(body) {
    const errors = {};
    const list = body && Array.isArray(body.signatories) ? body.signatories : null;
    if (!list || list.length !== 2) return { values: null, errors: { signatories: 'Send both signatories.' } };
    const values = list.map((raw, i) => {
      const out = {};
      for (const [key, max, required] of [['name', 80, false], ['designation', 60, true]]) {
        const v = raw && typeof raw[key] === 'string' ? raw[key].replace(/\s+/g, ' ').trim() : '';
        if (required && !v) errors[`signatories.${i}.${key}`] = 'Enter the designation, e.g. Director.';
        else if ([...v].length > max) errors[`signatories.${i}.${key}`] = `At most ${max} characters.`;
        else if (!isWinAnsi(v)) errors[`signatories.${i}.${key}`] = 'Use English letters and common punctuation (the certificate fonts cannot print other characters).';
        out[key] = v;
      }
      return out;
    });
    return { values, errors };
  }

  async function setSignatories(values, actorId) {
    const before = await signatories();
    const changes = {};
    values.forEach((v, i) => {
      changes[`program_cert_signatory${i + 1}_name`] = v.name;
      changes[`program_cert_signatory${i + 1}_designation`] = v.designation;
    });
    await db.transaction(async () => {
      await settings.setMany(changes, actorId);
      const diff = [];
      values.forEach((v, i) => {
        for (const key of ['name', 'designation']) {
          if ((before[i][key] || '') !== v[key]) diff.push({ field: `Signatory ${i + 1} ${key}`, from: before[i][key] || null, to: v[key] || null });
        }
      });
      if (diff.length) await audit.log({ actorId, entity: 'settings', entityId: 'program_certificates', action: 'update', summary: 'Changed the signatories of the completion certificates', changes: diff });
    });
    return signatories();
  }

  /** Store a signature image (PNG or JPEG, up to 1 MB) for a slot. Throws HttpError 400 for anything else. */
  async function setSignature(slot, bytes, actorId) {
    const type = sniffImage(bytes);
    if (!type) throw new HttpError(400, { error: 'validation', fields: { file: 'Upload the signature as a PNG (ideally with a transparent background) or JPEG image.' } });
    if (bytes.length > SIGNATURE_MAX_BYTES) throw new HttpError(400, { error: 'validation', fields: { file: 'The image is larger than 1 MB. Crop it to the signature and save it smaller.' } });
    // The image must be one pdf-lib can embed (some PNG variants cannot be).
    try {
      await renderProgramCertificatePdf(sample('internship'), config, { signatories: [{ designation: 'Test', image: { type, bytes } }] });
    } catch {
      throw new HttpError(400, { error: 'validation', fields: { file: 'This image could not be read. Save it again as PNG or JPEG.' } });
    }
    await db.transaction(async () => {
      await db.run(
        `INSERT INTO certificate_signatures (slot, file_type, data, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE file_type = VALUES(file_type), data = VALUES(data), updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)`,
        [slot, type, bytes, actorId, now()],
      );
      await audit.log({ actorId, entity: 'settings', entityId: 'program_certificates', action: 'update', summary: `Uploaded the signature of signatory ${slot} of the completion certificates` });
    });
    return signatories();
  }

  async function removeSignature(slot, actorId) {
    await db.transaction(async () => {
      const r = await db.run('DELETE FROM certificate_signatures WHERE slot = ?', [slot]);
      if (r.changes) await audit.log({ actorId, entity: 'settings', entityId: 'program_certificates', action: 'update', summary: `Removed the signature of signatory ${slot} of the completion certificates` });
    });
    return signatories();
  }

  async function signatureImage(slot) {
    const r = await db.get('SELECT file_type, data FROM certificate_signatures WHERE slot = ?', [slot]);
    return r ? { type: r.file_type, bytes: Buffer.from(r.data) } : null;
  }

  // ---- PDFs

  /** What a certificate row prints. */
  async function printed(r) {
    const letter = await offerLetter(r.enrollment_id);
    return {
      kind: r.kind,
      certificateId: r.certificate_id,
      name: r.name,
      domain: r.course_name,
      startDate: letterStartDate(letter),
      issuedAt: r.issued_at,
      revoked: r.status === 'revoked',
    };
  }

  /** The PDF of a certificate row: { pdf, certificateId, filename }. */
  async function renderRow(r) {
    const pdf = await renderProgramCertificatePdf(await printed(r), config, { signatories: await signatories({ withImages: true }) });
    const title = KINDS[r.kind].title.replace(/\s+/g, '-');
    return { pdf, certificateId: r.certificate_id, filename: `Sloka-Academy-${title}-${r.certificate_id}.pdf` };
  }

  async function render(enrollmentId, kind) {
    const r = await row(enrollmentId, kind);
    return r ? renderRow(r) : null;
  }

  const sample = (kind) => ({
    kind,
    certificateId: `${config.certIdPrefix}-${ID_CODES[kind]}-${new Date().getFullYear()}-XXXXXXXX`,
    name: 'Priya Sharma',
    domain: kind === 'course' ? 'Data Science' : 'Artificial Intelligence & Machine Learning',
    startDate: localDate(),
    issuedAt: now(),
    preview: true,
  });

  /** A sample certificate of this kind with the current signatories, stamped PREVIEW (Settings). */
  async function preview(kind) {
    return renderProgramCertificatePdf(sample(kind), config, { signatories: await signatories({ withImages: true }) });
  }

  // ---- email, revoke, reinstate

  /** Email the certificate to the student. Resolves to the certificate; its email status becomes sent or failed. */
  async function send(enrollmentId, kind, actorId) {
    const r = await row(enrollmentId, kind);
    if (!r) return null;
    if (r.status === 'revoked') throw conflict('revoked', 'Reinstate the certificate before sending it.');
    try {
      if (!emailEnabled()) throw new Error('Email is not configured on the server.');
      if (!r.email) throw new Error('The student has no email address.');
      const { pdf, filename } = await renderRow(r);
      const data = await printed(r);
      await notifier.sendProgramCertificate({
        to: r.email,
        name: r.name,
        title: KINDS[kind].title,
        programme: KINDS[kind].programme,
        domain: r.course_name,
        startDate: certificateDate(data.startDate),
        certificateId: r.certificate_id,
        verifyUrl: verifyLink(config.certVerifyUrl, r.certificate_id),
        pdf,
        filename,
      });
      await db.run("UPDATE program_certificates SET email_status = 'sent', email_error = NULL, sent_at = ?, updated_at = ? WHERE id = ?", [now(), now(), r.id]);
      await event(r.id, 'sent', `Emailed to ${r.email}`, actorId);
    } catch (err) {
      const reason = String(err.message || err).slice(0, 300);
      await db.run("UPDATE program_certificates SET email_status = 'failed', email_error = ?, updated_at = ? WHERE id = ?", [reason, now(), r.id]);
      await event(r.id, 'failed', reason, actorId);
    }
    return get(enrollmentId, kind);
  }

  function setStatus(enrollmentId, kind, status, reason, actorId) {
    return db.transaction(async () => {
      const r = await db.get('SELECT * FROM program_certificates WHERE enrollment_id = ? AND kind = ? FOR UPDATE', [enrollmentId, kind]);
      if (!r) return false;
      if (r.status === status) return true;
      if (status === 'issued') {
        // A reinstated certificate prints the offer letter's start date, which may have changed while it was revoked:
        // the letter must still have one, and the program must have started. (The fee was checked when it was issued.)
        const blocked = blocker({ fee_paise: 0, paid_paise: 0 }, await offerLetter(enrollmentId));
        if (blocked) throw conflict(blocked.error, blocked.message);
      }
      const t = now();
      await db.run(
        'UPDATE program_certificates SET status = ?, revoked_reason = ?, revoked_at = ?, revoked_by = ?, updated_at = ? WHERE id = ?',
        status === 'revoked' ? [status, reason, t, actorId, t, r.id] : [status, null, null, null, t, r.id],
      );
      await event(r.id, status === 'revoked' ? 'revoked' : 'reinstated', status === 'revoked' ? reason : null, actorId);
      const who = await db.get('SELECT st.name FROM enrollments e JOIN students st ON st.id = e.student_id WHERE e.id = ?', [enrollmentId]);
      await audit.log({
        actorId, entity: 'program_certificate', entityId: r.certificate_id, action: status === 'revoked' ? 'revoke' : 'reinstate',
        summary: `${status === 'revoked' ? 'Revoked' : 'Reinstated'} the ${KINDS[kind].title} ${r.certificate_id} of ${who.name}${status === 'revoked' ? `: ${reason}` : ''}`,
      });
      return true;
    });
  }

  const revoke = async (enrollmentId, kind, reason, actorId) => ((await setStatus(enrollmentId, kind, 'revoked', reason, actorId)) ? get(enrollmentId, kind) : null);
  const reinstate = async (enrollmentId, kind, actorId) => ((await setStatus(enrollmentId, kind, 'issued', null, actorId)) ? get(enrollmentId, kind) : null);

  // ---- the website's Verify page

  /** A certificate by its ID (normalised), for verification: the row, or undefined. */
  const findByCertificateId = (certificateId) => db.get(`${SELECT} WHERE pc.certificate_id = ?`, [certificateId]);

  /** What the Verify page shows. Never the student's email, phone or college. */
  async function publicView(r) {
    const data = await printed(r);
    return {
      id: r.certificate_id,
      status: r.status === 'revoked' ? 'revoked' : 'valid',
      kind: r.kind,
      title: KINDS[r.kind].title,
      programme: KINDS[r.kind].programme,
      name: r.name,
      domain: r.course_name,
      startDate: data.startDate,
      issuedAt: r.issued_at,
    };
  }

  return {
    forEnrollment,
    get,
    issue,
    render,
    renderRow,
    preview,
    send,
    revoke,
    reinstate,
    findByCertificateId,
    publicView,
    signatories,
    validateSignatories,
    setSignatories,
    setSignature,
    removeSignature,
    signatureImage,
    emailEnabled,
  };
}

module.exports = { createProgramCertificates, KIND_IDS, ID_CODES, SIGNATORY_SLOTS, SIGNATURE_MAX_BYTES, letterStartDate, parsePrintedDate, sniffImage };
