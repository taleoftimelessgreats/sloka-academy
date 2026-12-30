'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, addUser, login, client } = require('./helpers');
const { localDate } = require('../src/util');
const { certificateDate } = require('../src/programCertificatePdf');
const { parsePrintedDate, letterStartDate, sniffImage } = require('../src/programCertificates');
const { normalizeCertificateId } = require('../src/certIds');

const day = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return localDate(d);
};

/** The text of a PDF's first page, with runs of whitespace as one space. */
async function pdfText(bytes) {
  globalThis.pdfjsWorker ||= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const page = await (await task.promise).getPage(1);
  const out = (await page.getTextContent()).items.map((i) => i.str).join(' ').replace(/\s+/g, ' ');
  await task.destroy();
  return out;
}

const ID_RE = (code) => new RegExp(`^SLK-${code}-${new Date().getFullYear()}-[0-9A-HJKMNP-TV-Z]{8}$`);

describe('completion certificates: dates and IDs', () => {
  test('dates print as DD Month YYYY; an offer letter gives its start date, older letters the date they print', () => {
    assert.equal(certificateDate('2026-03-08'), '08 March 2026');
    assert.equal(certificateDate('2026-11-21'), '21 November 2026');
    assert.equal(certificateDate(''), '');
    assert.equal(parsePrintedDate('8 March 2026'), '2026-03-08');
    assert.equal(parsePrintedDate('Someday'), null);
    assert.equal(letterStartDate({ internship_start_date: '2026-04-01', content: '{}' }), '2026-04-01');
    // Letters from before the start date was asked for printed the batch start date; it is in their snapshot.
    assert.equal(letterStartDate({ internship_start_date: null, content: JSON.stringify({ values: { internship_start_date: '12 January 2026' } }) }), '2026-01-12');
    assert.equal(letterStartDate(null), null);
  });

  test('certificate IDs of both formats are normalised (case, look-alikes in the random part)', () => {
    assert.equal(normalizeCertificateId(' slk-cc-2026-7k4m9q2x '), 'SLK-CC-2026-7K4M9Q2X');
    assert.equal(normalizeCertificateId('SLK-IC-2026-OOIL9Q2X'), 'SLK-IC-2026-00119Q2X');
    assert.equal(normalizeCertificateId('slk-2026-7k4m9q2o'), 'SLK-2026-7K4M9Q20');
  });

  test('signature images are recognised from their bytes', () => {
    assert.equal(sniffImage(fs.readFileSync(path.join(__dirname, '..', 'assets', 'certificate-mark.png'))), 'png');
    assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])), 'jpeg');
    assert.equal(sniffImage(Buffer.from('%PDF-1.7 not an image')), null);
  });
});

describe('completion certificates', () => {
  let ctx, apis, ids, reg;
  const cookies = {};

  before(async () => {
    ctx = await startApp({ studentEmail: true, config: { emailDailyLimit: 100 } });
    const people = {
      admin: { name: 'Anita Admin', role: 'admin' },
      owner: { name: 'Sam Super', role: 'super_admin' },
      lead: { name: 'Lakshmi Lead', role: 'bd_manager' },
      bhavana: { name: 'Bhavana BD', role: 'bd_associate' },
      ravi: { name: 'Ravi BD', role: 'bd_associate' },
      accounts: { name: 'Arun Accounts', role: 'accounts' },
    };
    apis = {};
    ids = {};
    for (const [key, p] of Object.entries(people)) {
      ids[key] = (await addUser(ctx.db, { ...p, email: `${key}@sloka.test`, password: `${key}-password-123` })).id;
    }
    await ctx.db.run('UPDATE users SET reporting_manager_id = ? WHERE id = ?', [ids.lead, ids.bhavana]);
    for (const key of Object.keys(people)) {
      cookies[key] = (await login(ctx.base, `${key}@sloka.test`, `${key}-password-123`)).cookie;
      apis[key] = client(ctx.base, cookies[key]);
    }
    const courses = (await apis.bhavana.get('/api/courses')).data.courses;
    const made = await apis.bhavana.post('/api/registrations', {
      student: { name: 'Aadhya Sharma', phone: '98765 11111', email: 'Aadhya@Example.com', college: 'CVR College of Engineering' },
      enrollment: { courseId: courses.find((c) => c.name === 'Data Science').id, fee: '14,999', tokenAmount: 2000, paymentMode: 'upi', balanceDueDate: day(20) },
    });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    reg = made.data.registration;
  });
  after(() => ctx.close());

  const path_ = (kind, action = '') => `/api/registrations/${reg.id}/certificates/${kind}${action ? `/${action}` : ''}`;
  const pdf = async (who, kind, inline = false) => {
    const res = await fetch(`${ctx.base}${path_(kind, 'pdf')}${inline ? '?inline=1' : ''}`, { headers: { Cookie: cookies[who] } });
    return { res, bytes: res.ok ? Buffer.from(await res.arrayBuffer()) : null };
  };

  test('issued only once the offer letter exists, the fee is fully paid and the program has started', async () => {
    let r = await apis.admin.get(`/api/registrations/${reg.id}/certificates`);
    assert.equal(r.status, 200);
    assert.equal(r.data.certificates.blocked.error, 'balance_due', 'the fee first: the offer letter needs it too');
    assert.deepEqual(r.data.certificates.items, { course: null, internship: null });
    assert.equal((await apis.admin.post(path_('course', 'issue'))).data.error, 'balance_due');

    // Fully paid, without an offer letter: the start date comes from it.
    assert.equal((await apis.accounts.post(`/api/registrations/${reg.id}/payments`, { amount: 12999, paymentMode: 'upi' })).status, 201);
    assert.equal((await apis.admin.get(`/api/registrations/${reg.id}/certificates`)).data.certificates.blocked.error, 'offer_letter_required');
    assert.equal((await apis.admin.post(path_('course', 'issue'))).data.error, 'offer_letter_required');

    // The offer letter, starting tomorrow: not yet.
    assert.equal((await apis.bhavana.post(`/api/registrations/${reg.id}/offer-letter/generate`, { startDate: day(1) })).status, 200);
    r = await apis.admin.post(path_('course', 'issue'));
    assert.equal(r.status, 409);
    assert.equal(r.data.error, 'not_started');
    assert.match(r.data.message, new RegExp(certificateDate(day(1))));

    // The internship starts today.
    assert.equal((await apis.bhavana.post(`/api/registrations/${reg.id}/offer-letter/generate`, { startDate: day(0) })).status, 200);
    r = await apis.admin.post(path_('course', 'issue'));
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const c = r.data.certificate;
    assert.match(c.certificateId, ID_RE('CC'));
    assert.equal(c.kind, 'course');
    assert.equal(c.title, 'Course Completion Certificate');
    assert.equal(c.status, 'issued');
    assert.equal(c.name, 'Aadhya Sharma');
    assert.equal(c.domain, 'Data Science');
    assert.equal(c.startDate, day(0), 'the offer letter start date');
    assert.equal(c.issuedBy.name, 'Anita Admin');
    assert.equal(c.emailStatus, null, 'not emailed unless asked');
    assert.equal(c.events[0].type, 'issued');

    r = await apis.admin.post(path_('course', 'issue'));
    assert.equal(r.status, 409);
    assert.equal(r.data.error, 'already_issued');
  });

  test('the Course Completion Certificate prints the name, the domain, the offer letter start date and its ID', async () => {
    const { res, bytes } = await pdf('admin', 'course');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="Sloka-Academy-Course-Completion-Certificate-SLK-CC-\d{4}-\w{8}\.pdf"$/);
    const text = await pdfText(bytes);
    const c = (await apis.admin.get(`/api/registrations/${reg.id}/certificates`)).data.certificates.items.course;
    for (const v of ['Aadhya Sharma', 'Data Science', 'commenced the Internship Course Program on', certificateDate(day(0)), c.certificateId]) assert.ok(text.includes(v), v);
    assert.ok(!text.includes('PREVIEW') && !text.includes('REVOKED'));
  });

  test('BD and Accounts see and download certificates within their scope; only Admins issue', async () => {
    assert.equal((await pdf('bhavana', 'course')).res.status, 200, 'her own registration');
    assert.equal((await pdf('lead', 'course')).res.status, 200, 'her team');
    assert.equal((await pdf('accounts', 'course')).res.status, 200);
    assert.equal((await pdf('ravi', 'course')).res.status, 404, 'outside his scope');
    assert.equal((await apis.ravi.get(`/api/registrations/${reg.id}/certificates`)).status, 404);
    assert.equal((await apis.bhavana.post(path_('internship', 'issue'))).status, 403);
    assert.equal((await apis.lead.post(path_('internship', 'issue'))).status, 403);
    assert.equal((await apis.accounts.post(path_('internship', 'issue'))).status, 403);
    assert.equal((await apis.bhavana.post(path_('course', 'revoke'), { reason: 'Issued in error' })).status, 403);
    assert.equal((await apis.admin.post(`/api/registrations/${reg.id}/certificates/diploma/issue`)).status, 404, 'unknown kind');
    assert.equal((await pdf('admin', 'internship')).res.status, 404, 'not issued yet');
    // The student profile lists them for those who may see them.
    const profile = (await apis.bhavana.get(`/api/registrations/students/${reg.student.id}`)).data;
    assert.equal(profile.enrollments[0].certificates.items.course.kind, 'course');
    assert.equal(profile.enrollments[0].certificates.items.internship, null);
  });

  test('the Internship Completion Certificate, emailed to the student when issued', async () => {
    const r = await apis.owner.post(path_('internship', 'issue'), { email: true });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const c = r.data.certificate;
    assert.match(c.certificateId, ID_RE('IC'));
    assert.equal(c.title, 'Internship Completion Certificate');
    assert.equal(c.emailStatus, 'sent');
    assert.deepEqual(c.events.map((e) => e.type), ['sent', 'issued']);
    const mail = ctx.outbox.find((m) => m.subject.includes(c.certificateId));
    assert.equal(mail.to, 'aadhya@example.com');
    assert.equal(mail.subject, `Your Sloka Academy Internship Completion Certificate (${c.certificateId})`);
    assert.ok(mail.text.includes(`which you commenced on ${certificateDate(day(0))}`));
    assert.ok(mail.text.includes(`verify/?id=${c.certificateId}`));
    assert.equal(mail.attachments[0].filename, `Sloka-Academy-Internship-Completion-Certificate-${c.certificateId}.pdf`);
    const text = await pdfText(mail.attachments[0].content);
    for (const v of ['INTERNSHIP CERTIFICATE', 'Aadhya Sharma', '“Data Science”', 'having commenced the Short-Term Internship on', certificateDate(day(0)), c.certificateId]) {
      assert.ok(text.includes(v), v);
    }
    // A failed email is kept with the reason; sending again works.
    ctx.mail.fail = 'mailbox full';
    const failed = (await apis.admin.post(path_('internship', 'send'))).data.certificate;
    ctx.mail.fail = null;
    assert.equal(failed.emailStatus, 'failed');
    assert.match(failed.emailError, /mailbox full/);
    assert.equal((await apis.admin.post(path_('internship', 'send'))).data.certificate.emailStatus, 'sent');
    assert.equal((await apis.bhavana.post(path_('internship', 'send'))).status, 403);
  });

  test('the offer letter start date is kept while a certificate is valid', async () => {
    const changed = await apis.bhavana.post(`/api/registrations/${reg.id}/offer-letter/generate`, { startDate: day(2) });
    assert.equal(changed.status, 409);
    assert.equal(changed.data.error, 'certificates_issued');
    assert.match(changed.data.message, /Course Completion and Internship Completion Certificates were issued/);
    assert.equal((await apis.bhavana.post(`/api/registrations/${reg.id}/offer-letter/send`, { startDate: day(2) })).status, 409);
    // The same date is fine (e.g. to use a new template).
    assert.equal((await apis.bhavana.post(`/api/registrations/${reg.id}/offer-letter/generate`, { startDate: day(0) })).status, 200);
  });

  test('the Verify page: both kinds, case-insensitive, never contact details; the issued PDF', async () => {
    const { course, internship } = (await apis.admin.get(`/api/registrations/${reg.id}/certificates`)).data.certificates.items;
    const v = await (await fetch(`${ctx.base}/api/public/certificates/${course.certificateId.toLowerCase()}/verify`)).json();
    assert.deepEqual(v, {
      id: course.certificateId,
      status: 'valid',
      kind: 'course',
      title: 'Course Completion Certificate',
      programme: 'Internship Course Program',
      name: 'Aadhya Sharma',
      domain: 'Data Science',
      startDate: day(0),
      issuedAt: course.issuedAt,
    });
    assert.equal((await (await fetch(`${ctx.base}/api/public/certificates/${internship.certificateId}/verify`)).json()).programme, 'Short-Term Internship');
    assert.equal((await fetch(`${ctx.base}/api/public/certificates/SLK-CC-2026-00000000/verify`)).status, 404);
    const preview = await fetch(`${ctx.base}/api/public/certificates/${course.certificateId}/preview`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'application/pdf');
    assert.ok((await pdfText(Buffer.from(await preview.arrayBuffer()))).includes('Aadhya Sharma'));
  });

  test('revoke (with a reason) and reinstate: the Verify page says so; a reinstated certificate prints the letter date', async () => {
    assert.equal((await apis.admin.post(path_('course', 'revoke'), {})).status, 400, 'a reason is required');
    const revoked = (await apis.admin.post(path_('course', 'revoke'), { reason: 'Project not submitted' })).data.certificate;
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.revokedReason, 'Project not submitted');
    assert.equal(revoked.revokedBy.name, 'Anita Admin');
    const id = revoked.certificateId;
    assert.equal((await (await fetch(`${ctx.base}/api/public/certificates/${id}/verify`)).json()).status, 'revoked');
    const stamped = await fetch(`${ctx.base}/api/public/certificates/${id}/preview`);
    assert.ok((await pdfText(Buffer.from(await stamped.arrayBuffer()))).includes('REVOKED'));
    assert.equal((await apis.admin.post(path_('course', 'send'))).data.error, 'revoked');

    // With both revoked, the start date can change; a certificate reinstated before the new date is refused.
    assert.equal((await apis.admin.post(path_('internship', 'revoke'), { reason: 'Dates to be corrected' })).status, 200);
    assert.equal((await apis.bhavana.post(`/api/registrations/${reg.id}/offer-letter/generate`, { startDate: day(3) })).status, 200);
    const early = await apis.admin.post(path_('course', 'reinstate'));
    assert.equal(early.status, 409);
    assert.equal(early.data.error, 'not_started');
    assert.equal((await apis.bhavana.post(`/api/registrations/${reg.id}/offer-letter/generate`, { startDate: day(0) })).status, 200);
    const back = (await apis.admin.post(path_('course', 'reinstate'))).data.certificate;
    assert.equal(back.status, 'issued');
    assert.equal(back.revokedReason, null);
    assert.equal(back.certificateId, id, 'it keeps its ID');
    assert.equal(back.startDate, day(0));
    assert.deepEqual(back.events.slice(0, 2).map((e) => e.type), ['reinstated', 'revoked']);
    assert.equal((await (await fetch(`${ctx.base}/api/public/certificates/${id}/verify`)).json()).status, 'valid');
    // Issuing, revoking and reinstating are in the audit log.
    const log = (await apis.owner.get('/api/audit?entity=program_certificate')).data.items.map((a) => a.action);
    assert.deepEqual(log.slice().sort(), ['create', 'create', 'reinstate', 'revoke', 'revoke']);
  });

  test('Settings: the signatories and their signatures, printed on both certificates; previews', async () => {
    let s = (await apis.admin.get('/api/program-certificates')).data;
    assert.deepEqual(s.signatories.map((x) => [x.designation, x.name, x.signature]), [['Director', '', null], ['Authorized Signatory', '', null]]);
    assert.equal((await apis.bhavana.get('/api/program-certificates')).status, 403);
    assert.equal((await apis.bhavana.put('/api/program-certificates/signatories', { signatories: [] })).status, 403);

    const bad = await apis.admin.put('/api/program-certificates/signatories', { signatories: [{ name: 'Sanjay', designation: '' }, { name: '', designation: 'Authorized Signatory' }] });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields['signatories.0.designation']);
    const ok = await apis.admin.put('/api/program-certificates/signatories', { signatories: [{ name: 'Sanjay Kumar Surya', designation: 'Director' }, { name: '', designation: 'Authorized Signatory' }] });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.signatories[0].name, 'Sanjay Kumar Surya');

    // A signature image: PNG or JPEG only, read from its bytes.
    const cookie = cookies.admin;
    const put = (bytes, type = 'image/png') => fetch(`${ctx.base}/api/program-certificates/signatures/1`, { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': type }, body: bytes });
    const junk = await put(Buffer.from('%PDF-1.7 definitely not a picture'));
    assert.equal(junk.status, 400);
    assert.match((await junk.json()).fields.file, /PNG/);
    const png = fs.readFileSync(path.join(__dirname, '..', 'assets', 'certificate-mark.png'));
    const uploaded = await put(png);
    assert.equal(uploaded.status, 200);
    assert.equal((await uploaded.json()).signatories[0].signature.type, 'png');
    const back = await fetch(`${ctx.base}/api/program-certificates/signatures/1`, { headers: { Cookie: cookie } });
    assert.equal(back.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await back.arrayBuffer()).length, png.length);
    assert.equal((await fetch(`${ctx.base}/api/program-certificates/signatures/3`, { headers: { Cookie: cookie } })).status, 404);

    // Issued certificates print the signatories as they are now.
    for (const kind of ['course', 'internship']) {
      const text = await pdfText((await pdf('accounts', kind)).bytes);
      assert.ok(text.includes('Sanjay Kumar Surya') && text.includes('Director, Sloka Academy'), kind);
      assert.ok(text.includes('Authorized Signatory'), kind);
    }
    const preview = await fetch(`${ctx.base}/api/program-certificates/preview`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'course' }) });
    assert.equal(preview.status, 200);
    const previewText = await pdfText(Buffer.from(await preview.arrayBuffer()));
    assert.ok(previewText.includes('PREVIEW') && previewText.includes('SLK-CC-'));
    assert.equal((await apis.admin.post('/api/program-certificates/preview', { kind: 'diploma' })).status, 400);

    s = (await apis.admin.del('/api/program-certificates/signatures/1')).data;
    assert.equal(s.signatories[0].signature, null);
    const audit = (await apis.owner.get('/api/audit?entity=settings')).data.items.map((a) => a.summary);
    assert.ok(audit.some((t) => /signatories of the completion certificates/.test(t)));
    assert.ok(audit.some((t) => /Uploaded the signature of signatory 1/.test(t)));
  });

  test('deleting the registration removes its certificates', async () => {
    const { course } = (await apis.admin.get(`/api/registrations/${reg.id}/certificates`)).data.certificates.items;
    assert.equal((await apis.owner.del(`/api/registrations/${reg.id}`)).status, 204);
    assert.equal((await fetch(`${ctx.base}/api/public/certificates/${course.certificateId}/verify`)).status, 404);
    assert.equal((await ctx.db.get('SELECT COUNT(*) AS n FROM program_certificates')).n, 0);
  });
});
