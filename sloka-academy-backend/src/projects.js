'use strict';

const CURRICULUM = require('./data/curriculum.json');
const CATALOGUE = require('./data/projects.json');
const { renderProjectBriefPdf } = require('./projectBriefPdf');
const { certificateDate } = require('./programCertificatePdf');
const { generateCertificateId, newDownloadToken, tokenMatches } = require('./certIds');
const { localDate, HttpError } = require('./util');

/** The student's download link for their brief: the code names the assignment, the token authorises it. */
const downloadPath = (shareCode, token) => `/api/public/projects/${encodeURIComponent(shareCode)}/brief?token=${encodeURIComponent(token)}`;

/**
 * Internship projects: five per course domain, each scoped to the concepts that domain's classes covered.
 *
 * The catalogue is repo data, not database rows: src/data/projects.json holds the projects and
 * src/data/curriculum.json the class list they are scoped against (built from the academy's class workbook by
 * scripts/import-curriculum.js). Each project's `sessions` are the curriculum sessions it draws on, and
 * test/projects.test.js fails if a project cites a session its domain never taught.
 *
 * A project is identified by `<domain code>-<position>`, e.g. DSCI-2. Positions come from the order in
 * projects.json, so projects are added at the end of a domain's list and never reordered: an id already given to
 * a student has to keep meaning the same project.
 *
 * What is stored in the database is only the assignment: which project a registration was given, by whom, and
 * whether the brief reached the student (table project_assignments).
 */

// Printed on every brief. Shared by all domains, so the expectations do not drift between them.
const SUBMISSION_STEPS = [
  'Work on the project after your classes are complete. Ask your mentor if any requirement is unclear.',
  'Put the deliverables in one folder or repository, with a README that says how to run or read your work.',
  'Record a short walkthrough of your working project, no longer than five minutes.',
  'Send the folder or repository link and the walkthrough to your mentor by the date agreed with the academy.',
  'Keep your own copy: the certificate of completion is issued once the project is accepted.',
];

const EVALUATION_CRITERIA = [
  'Completeness: every deliverable listed in this brief is present.',
  'Correctness: the work does what the objective asks, and you can show it running or demonstrate the result.',
  'Understanding: you can explain your choices and answer questions on the concepts behind them.',
  'Quality of presentation: the work is organised, documented and readable by someone seeing it for the first time.',
  'Original work: the submission is your own. Anything you took from elsewhere is credited.',
];

const curriculumFor = (domain) => CURRICULUM.find((d) => d.domain === domain) || null;

/** The id a project is known by, e.g. 'DSCI-2'. */
const projectId = (domainEntry, index) => `${domainEntry.code}-${index + 1}`;

/** Every project with its id and domain, flattened. */
const ALL = CATALOGUE.flatMap((d) =>
  d.projects.map((p, i) => ({
    ...p,
    id: projectId(d, i),
    domain: d.domain,
    domainNote: d.note || null,
  })),
);
const BY_ID = new Map(ALL.map((p) => [p.id, p]));

/** The project with this id, or null. Ids are matched without regard to letter case. */
const find = (id) => BY_ID.get(String(id || '').trim().toUpperCase()) || null;

/** The sessions a project draws on, with their topics: [{ n, topic }]. */
function sessionsOf(project) {
  const cur = curriculumFor(project.domain);
  if (!cur) return [];
  const byNumber = new Map(cur.sessions.map((s) => [s.n, s]));
  return project.sessions.map((n) => byNumber.get(n)).filter(Boolean).map((s) => ({ n: s.n, topic: s.topic }));
}

const toApi = (p) => ({
  id: p.id,
  domain: p.domain,
  title: p.title,
  objective: p.objective,
  scope: p.scope,
  deliverables: p.deliverables,
  sessions: sessionsOf(p),
  note: p.domainNote,
});

/** The library: every domain with its projects, and the size of the class list each was scoped against. */
function library() {
  return CATALOGUE.map((d) => {
    const cur = curriculumFor(d.domain);
    return {
      domain: d.domain,
      sessionCount: cur ? cur.sessions.length : 0,
      note: d.note || null,
      projects: d.projects.map((p, i) => toApi({ ...p, id: projectId(d, i), domain: d.domain, domainNote: d.note || null })),
    };
  });
}

/** The projects of one course domain (its name as the course master spells it), or null if it has none. */
function forDomain(domain) {
  const entry = CATALOGUE.find((d) => d.domain === domain);
  if (!entry) return null;
  return library().find((d) => d.domain === domain);
}

const SELECT = `
  SELECT a.*, e.student_id, st.name AS student_name, st.email AS student_email, st.student_code, c.name AS course_name,
    u.name AS assigned_by_name
  FROM project_assignments a
  JOIN enrollments e ON e.id = a.enrollment_id
  JOIN students st ON st.id = e.student_id
  JOIN courses c ON c.id = e.course_id
  LEFT JOIN users u ON u.id = a.assigned_by`;

function createProjects({ db, config, settings, notifier, audit, offerLetters }) {
  const now = () => new Date().toISOString();
  const emailEnabled = () => Boolean(notifier && notifier.studentEmailEnabled);

  const row = (enrollmentId) => db.get(`${SELECT} WHERE a.enrollment_id = ?`, [enrollmentId]);

  /** The assignment as the portal shows it, with the project as it reads today. */
  function toAssignment(r) {
    if (!r) return null;
    const project = find(r.project_code);
    return {
      projectId: r.project_code,
      // A project removed from the catalogue since it was assigned: the title it was given with is kept.
      title: project ? project.title : r.title,
      domain: project ? project.domain : r.domain,
      inCatalogue: Boolean(project),
      assignedAt: r.assigned_at,
      assignedBy: r.assigned_by ? { id: r.assigned_by, name: r.assigned_by_name ?? null } : null,
      // Whether the student currently has a working download link. The link itself only ever goes in their
      // email: the token is stored hashed, so nobody here can read it back.
      hasDownloadLink: Boolean(r.share_code && r.download_token_hash),
      emailStatus: r.email_status ?? null,
      emailError: r.email_error ?? null,
      sentAt: r.sent_at ?? null,
    };
  }

  /**
   * What the portal shows on a registration: the assignment (if any), the projects available for its course
   * domain, and whether this domain has projects at all.
   */
  async function forEnrollment(enrollmentId) {
    const e = await db.get('SELECT e.id, c.name AS course_name FROM enrollments e JOIN courses c ON c.id = e.course_id WHERE e.id = ?', [enrollmentId]);
    if (!e) return null;
    const domain = forDomain(e.course_name);
    return {
      domain: e.course_name,
      available: domain ? domain.projects : [],
      note: domain ? domain.note : null,
      assignment: toAssignment(await row(enrollmentId)),
      emailEnabled: emailEnabled(),
    };
  }

  /** Assign a project to a registration (or change the one assigned). Throws HttpError 404/409. */
  async function assign(enrollmentId, id, actorId) {
    const project = find(id);
    if (!project) throw new HttpError(404, { error: 'not_found', message: 'No such project.' });
    const e = await db.get('SELECT e.id, st.name AS student_name, c.name AS course_name FROM enrollments e JOIN students st ON st.id = e.student_id JOIN courses c ON c.id = e.course_id WHERE e.id = ?', [enrollmentId]);
    if (!e) return null;
    // A project belongs to one course domain: it may only go to a student registered for that domain.
    if (project.domain !== e.course_name) {
      throw new HttpError(409, {
        error: 'wrong_domain',
        message: `${project.id} is a ${project.domain} project. This student is registered for ${e.course_name}, so only that domain's projects can be assigned.`,
      });
    }
    const t = now();
    await db.transaction(async () => {
      const before = await db.get('SELECT project_code, share_code FROM project_assignments WHERE enrollment_id = ? FOR UPDATE', [enrollmentId]);
      // The share code stays with the student for as long as they keep the same project; changing the project
      // drops the download token, so a link emailed for the old project stops working.
      const shareCode = (before && before.share_code) || generateCertificateId(`${config.certIdPrefix}-PRJ`, t.slice(0, 4));
      const changed = before && before.project_code !== project.id;
      await db.run(
        `INSERT INTO project_assignments (enrollment_id, project_code, domain, title, share_code, assigned_by, assigned_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE project_code = VALUES(project_code), domain = VALUES(domain), title = VALUES(title),
          assigned_by = VALUES(assigned_by), assigned_at = VALUES(assigned_at), updated_at = VALUES(updated_at),
          email_status = NULL, email_error = NULL, sent_at = NULL`,
        [enrollmentId, project.id, project.domain, project.title, shareCode, actorId, t, t],
      );
      // Done as its own statement: inside ON DUPLICATE KEY UPDATE the assignments run in order, so project_code
      // would already hold the new value and a comparison against it could never find the change.
      if (changed) await db.run('UPDATE project_assignments SET download_token_hash = NULL WHERE enrollment_id = ?', [enrollmentId]);
      await audit.log({
        actorId,
        entity: 'project_assignment',
        entityId: enrollmentId,
        action: before ? 'update' : 'create',
        summary: `${before ? 'Changed' : 'Assigned'} the project of ${e.student_name} (${e.course_name}) to ${project.id}: ${project.title}`,
        changes: before && before.project_code !== project.id ? [{ field: 'Project', from: before.project_code, to: project.id }] : [],
      });
    });
    return forEnrollment(enrollmentId);
  }

  /** Remove the assignment (the student keeps any brief already sent). */
  async function unassign(enrollmentId, actorId) {
    const existing = await row(enrollmentId);
    if (!existing) return null;
    await db.transaction(async () => {
      await db.run('DELETE FROM project_assignments WHERE enrollment_id = ?', [enrollmentId]);
      await audit.log({
        actorId, entity: 'project_assignment', entityId: enrollmentId, action: 'delete',
        summary: `Removed the project ${existing.project_code} from ${existing.student_name} (${existing.course_name})`,
      });
    });
    return forEnrollment(enrollmentId);
  }

  const letterheadInfo = async () => {
    const head = await offerLetters.letterheadInfo();
    return { ...head, address: head.address.split('\n').map((l) => l.trim()).filter(Boolean) };
  };

  /** Everything a brief prints, for a project on its own or for an assigned student. */
  function briefOf(project, { student = null, issuedOn = localDate() } = {}) {
    return {
      projectId: project.id,
      title: project.title,
      domain: project.domain,
      objective: project.objective,
      scope: project.scope,
      deliverables: project.deliverables,
      sessions: sessionsOf(project),
      note: project.domainNote,
      student,
      issuedOn: certificateDate(issuedOn),
      submission: SUBMISSION_STEPS,
      evaluation: EVALUATION_CRITERIA,
    };
  }

  const filename = (project, student) =>
    `Sloka-Academy-Project-${project.id}${student ? `-${String(student.studentId || student.name).replace(/[^A-Za-z0-9-]+/g, '-')}` : ''}.pdf`;

  /** The library copy of a brief (no student named): { pdf, filename }, or null. */
  async function renderProject(id, { preview = false } = {}) {
    const project = find(id);
    if (!project) return null;
    const pdf = await renderProjectBriefPdf({ ...briefOf(project), preview }, config, { head: await letterheadInfo() });
    return { pdf, filename: filename(project, null), project };
  }

  /** The assigned student's copy, with their name on it: { pdf, filename, project, student }, or null. */
  async function renderAssignment(enrollmentId) {
    const r = await row(enrollmentId);
    if (!r) return null;
    const project = find(r.project_code);
    if (!project) throw new HttpError(409, { error: 'not_in_catalogue', message: `Project ${r.project_code} is no longer in the catalogue. Assign a current project to this student.` });
    const student = { name: r.student_name, studentId: r.student_code };
    const pdf = await renderProjectBriefPdf(briefOf(project, { student, issuedOn: localDate(new Date(r.assigned_at)) }), config, { head: await letterheadInfo() });
    return { pdf, filename: filename(project, student), project, student: { ...student, email: r.student_email } };
  }

  /**
   * Email the brief to the student, with a personal download link so they can open it again later. Each send
   * issues a fresh link and the previous one stops working, as certificate emails do. Resolves to the
   * registration's project state.
   */
  async function send(enrollmentId, actorId) {
    const r = await row(enrollmentId);
    if (!r) return null;
    try {
      if (!emailEnabled()) throw new Error('Email is not configured on the server.');
      if (!r.student_email) throw new Error('The student has no email address.');
      const made = await renderAssignment(enrollmentId);
      const { token, hash } = newDownloadToken();
      await db.run('UPDATE project_assignments SET download_token_hash = ?, updated_at = ? WHERE enrollment_id = ?', [hash, now(), enrollmentId]);
      await notifier.sendProjectBrief({
        to: r.student_email,
        name: r.student_name,
        projectId: made.project.id,
        title: made.project.title,
        domain: made.project.domain,
        pdf: made.pdf,
        filename: made.filename,
        downloadUrl: `${config.publicApiUrl}${downloadPath(r.share_code, token)}`,
      });
      await db.run("UPDATE project_assignments SET email_status = 'sent', email_error = NULL, sent_at = ?, updated_at = ? WHERE enrollment_id = ?", [now(), now(), enrollmentId]);
    } catch (err) {
      const reason = String(err.message || err).slice(0, 300);
      await db.run("UPDATE project_assignments SET email_status = 'failed', email_error = ?, updated_at = ? WHERE enrollment_id = ?", [reason, now(), enrollmentId]);
    }
    return forEnrollment(enrollmentId);
  }

  /**
   * The brief behind a student's download link: { pdf, filename }, or null when the code is unknown or the
   * token does not match. The token is compared in constant time against its stored hash.
   */
  async function renderShared(shareCode, token) {
    const r = await db.get(`${SELECT} WHERE a.share_code = ?`, [String(shareCode || '').trim().toUpperCase()]);
    // Always run the comparison, so a wrong code and a wrong token take a similar time.
    if (!tokenMatches(token, r ? r.download_token_hash : null) || !r) return null;
    return renderAssignment(r.enrollment_id);
  }

  return {
    library,
    forDomain,
    find,
    renderShared,
    forEnrollment,
    assign,
    unassign,
    renderProject,
    renderAssignment,
    send,
    emailEnabled,
  };
}

module.exports = { createProjects, library, forDomain, find, sessionsOf, projectId, downloadPath, ALL, SUBMISSION_STEPS, EVALUATION_CRITERIA };
