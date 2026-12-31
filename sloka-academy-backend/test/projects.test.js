'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, addUser, login, client } = require('./helpers');
const { localDate } = require('../src/util');
const CURRICULUM = require('../src/data/curriculum.json');
const CATALOGUE = require('../src/data/projects.json');
const { library, find, ALL } = require('../src/projects');

const day = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return localDate(d);
};

async function pdfText(bytes) {
  globalThis.pdfjsWorker ||= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  const doc = await task.promise;
  let out = '';
  for (let p = 1; p <= doc.numPages; p++) {
    out += `${(await (await doc.getPage(p)).getTextContent()).items.map((i) => i.str).join(' ')} `;
  }
  await task.destroy();
  return out.replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------- the catalogue itself

describe('project catalogue', () => {
  const curriculumByDomain = new Map(CURRICULUM.map((d) => [d.domain, d]));

  test('every course domain in the class list has exactly five projects', () => {
    assert.equal(CATALOGUE.length, CURRICULUM.length);
    for (const d of CATALOGUE) {
      assert.ok(curriculumByDomain.has(d.domain), `${d.domain} is not in the class list`);
      assert.equal(d.projects.length, 5, `${d.domain} has ${d.projects.length} projects`);
    }
    assert.equal(ALL.length, CURRICULUM.length * 5);
  });

  test('every project is scoped to sessions its own domain actually taught', () => {
    for (const d of CATALOGUE) {
      const taught = new Set(curriculumByDomain.get(d.domain).sessions.map((s) => s.n));
      const named = curriculumByDomain.get(d.domain).sessions.filter((s) => !s.placeholder);
      for (const p of d.projects) {
        for (const n of p.sessions) {
          assert.ok(taught.has(n), `${d.domain} / "${p.title}" cites session ${n}, which that domain never taught`);
        }
        // A project may cite nothing only where the class list records no topics at all (SAP), and then the
        // domain has to say so in writing on the brief.
        if (!p.sessions.length) {
          assert.equal(named.length, 0, `${d.domain} / "${p.title}" cites no sessions although the domain has topics`);
          assert.ok(d.note, `${d.domain} cites no sessions and must carry a note explaining why`);
        }
      }
    }
  });

  test('project ids are unique, stable in shape, and every project is complete', () => {
    const ids = new Set();
    for (const p of ALL) {
      assert.match(p.id, /^[A-Z]+-[1-5]$/, `${p.id} is not a project id`);
      assert.ok(!ids.has(p.id), `duplicate project id ${p.id}`);
      ids.add(p.id);
      assert.ok(p.title && p.title.length > 8, `${p.id} needs a title`);
      assert.ok(p.objective && p.objective.endsWith('.'), `${p.id} needs an objective sentence`);
      assert.ok(p.scope.length >= 3, `${p.id} needs at least three scope points`);
      assert.ok(p.deliverables.length >= 3, `${p.id} needs at least three deliverables`);
    }
  });

  test('project titles are distinct within a domain, and the library reports the class counts', () => {
    const lib = library();
    for (const d of lib) {
      const titles = d.projects.map((p) => p.title);
      assert.equal(new Set(titles).size, titles.length, `${d.domain} repeats a project title`);
      assert.equal(d.sessionCount, curriculumByDomain.get(d.domain).sessions.length);
      // The library prints the topic of each cited session, so they must resolve.
      for (const p of d.projects) assert.equal(p.sessions.length, CATALOGUE.find((c) => c.domain === d.domain).projects.find((x) => x.title === p.title).sessions.length);
    }
    assert.equal(find('dsci-1').domain, 'Data Science', 'ids are matched without regard to case');
    assert.equal(find('NOPE-9'), null);
  });

  test('the class list covers the course master, and names the two domains it does not', () => {
    const domains = new Set(CURRICULUM.map((d) => d.domain));
    // The workbook has no classes for these two, so they can have no curriculum-scoped projects.
    for (const missing of ['Medical Coding', 'Pharmacovigilance']) assert.ok(!domains.has(missing));
    assert.equal(domains.size, 40);
  });
});

// ---------------------------------------------------------------- the API

describe('internship projects', () => {
  let ctx, apis, cookies, reg;

  before(async () => {
    ctx = await startApp({ studentEmail: true, config: { emailDailyLimit: 100 } });
    const people = {
      admin: { name: 'Anita Admin', role: 'admin' },
      owner: { name: 'Sam Super', role: 'super_admin' },
      bhavana: { name: 'Bhavana BD', role: 'bd_associate' },
      ravi: { name: 'Ravi BD', role: 'bd_associate' },
      accounts: { name: 'Arun Accounts', role: 'accounts' },
    };
    apis = {};
    cookies = {};
    for (const [key, p] of Object.entries(people)) await addUser(ctx.db, { ...p, email: `${key}@sloka.test`, password: `${key}-password-123` });
    for (const key of Object.keys(people)) {
      cookies[key] = (await login(ctx.base, `${key}@sloka.test`, `${key}-password-123`)).cookie;
      apis[key] = client(ctx.base, cookies[key]);
    }
    const courses = (await apis.bhavana.get('/api/courses')).data.courses;
    const made = await apis.bhavana.post('/api/registrations', {
      student: { name: 'Aadhya Sharma', phone: '98765 22222', email: 'Aadhya.P@Example.com', college: 'CVR College of Engineering' },
      enrollment: { courseId: courses.find((c) => c.name === 'Data Science').id, fee: '14,999', tokenAmount: 14999, paymentMode: 'upi', balanceDueDate: day(20) },
    });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    reg = made.data.registration;
  });
  after(() => ctx.close());

  test('the library lists every domain with its five projects and the sessions each draws on', async () => {
    const r = await apis.bhavana.get('/api/projects');
    assert.equal(r.status, 200);
    assert.equal(r.data.domains.length, 40);
    const ds = r.data.domains.find((d) => d.domain === 'Data Science');
    assert.equal(ds.projects.length, 5);
    assert.equal(ds.sessionCount, 26);
    const first = ds.projects[0];
    assert.equal(first.id, 'DSCI-1');
    assert.ok(first.sessions.length > 0 && first.sessions[0].topic, 'the session topics come from the class list');
    // One domain at a time, for the registration form.
    const one = await apis.bhavana.get('/api/projects?domain=Data%20Science');
    assert.equal(one.data.domains.length, 1);
    assert.equal((await apis.bhavana.get('/api/projects?domain=Medical%20Coding')).status, 404);
    assert.equal((await apis.bhavana.get('/api/projects/DSCI-3')).data.project.title, ds.projects[2].title);
    assert.equal((await apis.bhavana.get('/api/projects/NOPE-1')).status, 404);
  });

  test('a brief downloads from the library with no student named on it', async () => {
    const res = await fetch(`${ctx.base}/api/projects/DSCI-5/brief`, { headers: { Cookie: cookies.accounts } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="Sloka-Academy-Project-DSCI-5\.pdf"$/);
    const text = await pdfText(Buffer.from(await res.arrayBuffer()));
    const project = find('DSCI-5');
    assert.ok(text.includes('INTERNSHIP PROJECT BRIEF') && text.includes(project.title));
    assert.ok(text.includes('Data Science') && text.includes('DSCI-5'));
    for (const line of project.scope) assert.ok(text.includes(line.slice(0, 40)), line);
    assert.ok(text.includes('Session 19') && text.includes('Session 26'), 'the curriculum sessions are printed');
    assert.ok(!text.includes('Student ID'), 'a library copy names no student');
  });

  test('assigning a project to a registration, with the brief emailed to the student', async () => {
    let r = await apis.admin.get(`/api/registrations/${reg.id}/project`);
    assert.equal(r.data.project.assignment, null);
    assert.equal(r.data.project.domain, 'Data Science');
    assert.equal(r.data.project.available.length, 5, 'only the projects of this registration course domain are offered');

    const assigned = await apis.admin.put(`/api/registrations/${reg.id}/project`, { projectId: 'DSCI-2', email: true });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
    const a = assigned.data.project.assignment;
    assert.equal(a.projectId, 'DSCI-2');
    assert.equal(a.title, find('DSCI-2').title);
    assert.equal(a.assignedBy.name, 'Anita Admin');
    assert.equal(a.emailStatus, 'sent');

    const mail = ctx.outbox.find((m) => m.subject.includes('DSCI-2'));
    assert.equal(mail.to, 'aadhya.p@example.com');
    assert.match(mail.subject, /^Your Sloka Academy internship project: /);
    assert.ok(mail.text.includes('completing your classes in Data Science'));
    assert.equal(mail.attachments[0].filename, 'Sloka-Academy-Project-DSCI-2-SLK-STU-' + new Date().getFullYear() + '-00001.pdf');
    const text = await pdfText(mail.attachments[0].content);
    assert.ok(text.includes('Aadhya Sharma') && text.includes('SLK-STU-'), 'the student copy names the student');
    assert.equal(a.hasDownloadLink, true);
  });

  test('the emailed link downloads the brief; a wrong or stale token gets nothing', async () => {
    const link = (/https?:\/\/\S*\/api\/public\/projects\/\S+/.exec(ctx.outbox.find((m) => m.subject.includes('DSCI-2')).text) || [])[0];
    assert.ok(link, 'the email carries a personal download link');
    const path = link.slice(link.indexOf('/api/'));
    assert.match(path, /^\/api\/public\/projects\/SLK-PRJ-\d{4}-[0-9A-HJKMNP-TV-Z]{8}\/brief\?token=/);

    // No session cookie: this is the student opening it from their email.
    const res = await fetch(`${ctx.base}${path}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="Sloka-Academy-Project-DSCI-2-SLK-STU-/);
    assert.ok((await pdfText(Buffer.from(await res.arrayBuffer()))).includes('Aadhya Sharma'));

    // The code alone is not enough, and a wrong token is refused.
    const code = /projects\/([^/]+)\/brief/.exec(path)[1];
    assert.equal((await fetch(`${ctx.base}/api/public/projects/${code}/brief`)).status, 404);
    assert.equal((await fetch(`${ctx.base}/api/public/projects/${code}/brief?token=wrong-token`)).status, 404);
    assert.equal((await fetch(`${ctx.base}/api/public/projects/SLK-PRJ-2026-00000000/brief?token=x`)).status, 404);
    assert.match(await (await fetch(`${ctx.base}/api/public/projects/${code}/brief?token=x`)).text(), /no longer valid/);

    // Emailing again issues a new link; the previous one stops working.
    await apis.admin.post(`/api/registrations/${reg.id}/project/send`);
    const links = ctx.outbox.filter((m) => m.subject.includes('DSCI-2')).map((m) => (/https?:\/\/\S+/.exec(m.text) || [])[0]);
    const fresh = links.at(-1);
    assert.notEqual(fresh, link, 'each email carries its own link');
    assert.equal((await fetch(`${ctx.base}${fresh.slice(fresh.indexOf('/api/'))}`)).status, 200);
    assert.equal((await fetch(`${ctx.base}${path}`)).status, 404, 'the older link no longer works');
  });

  test("a project from another domain is refused, and an unknown id is not found", async () => {
    const wrong = await apis.admin.put(`/api/registrations/${reg.id}/project`, { projectId: 'VLSI-1' });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.data.error, 'wrong_domain');
    assert.match(wrong.data.message, /VLSI-1 is a VLSI project/);
    assert.equal((await apis.admin.put(`/api/registrations/${reg.id}/project`, { projectId: 'NOPE-1' })).status, 404);
    assert.equal((await apis.admin.put(`/api/registrations/${reg.id}/project`, {})).status, 400);
    // The refused attempts left the original assignment in place.
    assert.equal((await apis.admin.get(`/api/registrations/${reg.id}/project`)).data.project.assignment.projectId, 'DSCI-2');
  });

  test('changing the assignment clears the email status; the student copy follows the change', async () => {
    const before = (/https?:\/\/\S+/.exec(ctx.outbox.filter((m) => m.subject.includes('DSCI-2')).at(-1).text) || [])[0];
    const changed = await apis.owner.put(`/api/registrations/${reg.id}/project`, { projectId: 'DSCI-4' });
    assert.equal(changed.data.project.assignment.projectId, 'DSCI-4');
    assert.equal(changed.data.project.assignment.emailStatus, null, 'the new brief has not been sent yet');
    assert.equal(changed.data.project.assignment.hasDownloadLink, false, 'the old link dies with the old project');
    assert.equal((await fetch(`${ctx.base}${before.slice(before.indexOf('/api/'))}`)).status, 404);
    const res = await fetch(`${ctx.base}/api/registrations/${reg.id}/project/brief`, { headers: { Cookie: cookies.bhavana } });
    assert.equal(res.status, 200);
    const text = await pdfText(Buffer.from(await res.arrayBuffer()));
    assert.ok(text.includes(find('DSCI-4').title) && text.includes('Aadhya Sharma'));
    // Sending again, and a failure recorded with its reason.
    ctx.mail.fail = 'mailbox full';
    const failed = await apis.admin.post(`/api/registrations/${reg.id}/project/send`);
    ctx.mail.fail = null;
    assert.equal(failed.data.project.assignment.emailStatus, 'failed');
    assert.match(failed.data.project.assignment.emailError, /mailbox full/);
    assert.equal((await apis.admin.post(`/api/registrations/${reg.id}/project/send`)).data.project.assignment.emailStatus, 'sent');
  });

  test('who may browse, download and assign; the data scope still applies', async () => {
    assert.equal((await apis.accounts.get('/api/projects')).status, 200, 'Accounts may browse');
    assert.equal((await apis.bhavana.get(`/api/registrations/${reg.id}/project`)).status, 200, 'her own registration');
    assert.equal((await apis.ravi.get(`/api/registrations/${reg.id}/project`)).status, 404, 'outside his scope');
    assert.equal((await fetch(`${ctx.base}/api/registrations/${reg.id}/project/brief`, { headers: { Cookie: cookies.ravi } })).status, 404);
    assert.equal((await apis.bhavana.put(`/api/registrations/${reg.id}/project`, { projectId: 'DSCI-1' })).status, 403, 'BD may not assign');
    assert.equal((await apis.accounts.put(`/api/registrations/${reg.id}/project`, { projectId: 'DSCI-1' })).status, 403);
    assert.equal((await apis.bhavana.del(`/api/registrations/${reg.id}/project`)).status, 403);
    // The student profile carries the project for those who may see it.
    const profile = (await apis.bhavana.get(`/api/registrations/students/${reg.student.id}`)).data;
    assert.equal(profile.enrollments[0].project.assignment.projectId, 'DSCI-4');
  });

  test('removing an assignment, and the audit trail of the whole sequence', async () => {
    const cleared = await apis.owner.del(`/api/registrations/${reg.id}/project`);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.project.assignment, null);
    assert.equal((await fetch(`${ctx.base}/api/registrations/${reg.id}/project/brief`, { headers: { Cookie: cookies.admin } })).status, 404);
    const log = (await apis.owner.get('/api/audit?entity=project_assignment')).data.items;
    assert.deepEqual(log.map((a) => a.action).sort(), ['create', 'delete', 'update']);
    assert.ok(log.some((a) => /Assigned the project of Aadhya Sharma \(Data Science\) to DSCI-2/.test(a.summary)));
    assert.ok(log.some((a) => a.changes.some((c) => c.from === 'DSCI-2' && c.to === 'DSCI-4')));
  });

  test('deleting the registration removes its assignment', async () => {
    await apis.owner.put(`/api/registrations/${reg.id}/project`, { projectId: 'DSCI-1' });
    assert.equal((await apis.owner.del(`/api/registrations/${reg.id}`)).status, 204);
    assert.equal((await ctx.db.get('SELECT COUNT(*) AS n FROM project_assignments')).n, 0);
  });
});
