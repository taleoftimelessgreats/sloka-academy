// The internship project library: five projects per course domain, each scoped to that domain's class list.
// Staff browse them here and download the brief as a PDF; assigning one to a student is on their registration.
// Rendered with DOM APIs / textContent only. Never use innerHTML with data.

import { api, errorText, go, h, mount, state, toast } from './core.js';

/** The brief of one project, as a card. `actions` adds the download links. */
export function projectCard(p, { open = false } = {}) {
  const list = (items) => h('ul', { class: 'project-list' }, items.map((t) => h('li', null, t)));
  const path = `/api/projects/${encodeURIComponent(p.id)}/brief`;
  return h(
    'details',
    { class: 'card project-card', open },
    h(
      'summary',
      null,
      h('span', { class: 'mono project-id' }, p.id),
      h('span', { class: 'project-title' }, p.title),
      h('span', { class: 'muted small project-objective' }, p.objective),
    ),
    h(
      'div',
      { class: 'project-body' },
      h('h4', null, 'Scope of work'),
      list(p.scope),
      h('h4', null, 'Deliverables'),
      list(p.deliverables),
      h('h4', null, 'Curriculum this project draws on'),
      p.sessions.length
        ? h('ul', { class: 'project-list sessions' }, p.sessions.map((s) => h('li', null, h('span', { class: 'muted' }, `Session ${String(s.n).padStart(2, '0')} `), s.topic)))
        : h('p', { class: 'notice' }, p.note || 'No class topics are recorded for this domain.'),
      h(
        'div',
        { class: 'row' },
        h('a', { class: 'btn btn-sm', href: path, download: '' }, 'Download brief'),
        h('a', { class: 'btn btn-sm', href: `${path}?inline=1`, target: '_blank', rel: 'noopener' }, 'Open'),
      ),
    ),
  );
}

export async function viewProjects(params, stale) {
  const { domains } = await api('GET', '/api/projects');
  if (stale()) return;
  const selected = params.get('domain') || '';
  const q = (params.get('q') || '').trim().toLowerCase();

  const search = h('input', { type: 'search', placeholder: 'Search projects by title or topic', value: params.get('q') || '', 'aria-label': 'Search projects' });
  const picker = h('select', { 'aria-label': 'Course domain' }, h('option', { value: '' }, `All domains (${domains.length})`), domains.map((d) => h('option', { value: d.domain, selected: d.domain === selected }, `${d.domain} (${d.projects.length})`)));
  const apply = () => {
    const sp = new URLSearchParams();
    if (picker.value) sp.set('domain', picker.value);
    if (search.value.trim()) sp.set('q', search.value.trim());
    go(`#/projects${sp.toString() ? `?${sp}` : ''}`);
  };
  picker.addEventListener('change', apply);
  const form = h('form', { class: 'filters filters-projects' }, search, picker, h('button', { class: 'btn', type: 'submit' }, 'Search'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    apply();
  });

  const matches = (p) =>
    !q || p.title.toLowerCase().includes(q) || p.objective.toLowerCase().includes(q) || p.sessions.some((s) => s.topic.toLowerCase().includes(q));
  const shown = domains
    .filter((d) => !selected || d.domain === selected)
    .map((d) => ({ ...d, projects: d.projects.filter(matches) }))
    .filter((d) => d.projects.length);
  const total = shown.reduce((n, d) => n + d.projects.length, 0);

  const sections = shown.map((d) =>
    h(
      'section',
      { class: 'project-domain' },
      h(
        'div',
        { class: 'card-head flush' },
        h('h2', null, d.domain, h('span', { class: 'sub' }, `${d.projects.length} project${d.projects.length === 1 ? '' : 's'} · scoped to ${d.sessionCount} class sessions`)),
      ),
      d.note ? h('p', { class: 'notice' }, d.note) : null,
      d.projects.map((p) => projectCard(p, { open: shown.length === 1 && d.projects.length === 1 })),
    ),
  );

  mount(
    'Projects',
    h('div', { class: 'page-head' }, h('h1', null, 'Internship projects')),
    h(
      'p',
      { class: 'muted lead' },
      'Five projects for each course domain, each one limited to the concepts that domain\u2019s classes covered. A student is assigned one from their registration once their classes are finished. Download a brief here to share it, or open a student\u2019s registration to assign it and email it to them.',
    ),
    form,
    h('p', { class: 'muted small' }, `${total} project${total === 1 ? '' : 's'} in ${shown.length} domain${shown.length === 1 ? '' : 's'}${q ? ` matching \u201C${q}\u201D` : ''}.`),
    sections.length ? h('div', { class: 'stack' }, sections) : h('p', { class: 'muted' }, 'No projects match that search.'),
  );
}

/**
 * The project panel on a registration: which project the student was given, and the controls to assign, change,
 * download and email it. `data` is the registration's `project` from the API.
 */
export function projectSection(e, reload) {
  const info = e.project;
  const a = info.assignment;
  const canAssign = state.me && state.me.permissions.includes('projects.create');
  const base = `/api/registrations/${e.id}/project`;
  const emailOn = info.emailEnabled && Boolean(e.student.email);

  const body = [];
  if (!info.available.length) {
    body.push(h('p', { class: 'notice' }, `No projects are set up for ${info.domain}. The class list the projects are built from has no sessions for this domain.`));
  }

  if (a) {
    body.push(
      h(
        'p',
        { class: 'muted small' },
        `Assigned ${new Date(a.assignedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
        a.assignedBy ? ` by ${a.assignedBy.name}` : '',
        a.emailStatus === 'sent' ? ` · emailed to ${e.student.email}` : '',
      ),
    );
    if (!a.inCatalogue) body.push(h('p', { class: 'notice' }, `Project ${a.projectId} is no longer in the library. Assign a current project to this student.`));
    if (a.emailStatus === 'failed') body.push(h('p', { class: 'error-text' }, `Email failed: ${a.emailError}`));
    body.push(
      h(
        'p',
        { class: 'muted small' },
        a.hasDownloadLink
          ? 'The emailed brief carries a personal download link, so the student can open it again without asking. Emailing it again issues a new link and the previous one stops working.'
          : 'The student has no download link yet: it is created when the brief is emailed to them.',
      ),
    );
  }

  const buttons = [];
  if (a && a.inCatalogue) {
    buttons.push(h('a', { class: 'btn', href: `${base}/brief`, download: '' }, 'Download brief'));
    buttons.push(h('a', { class: 'btn', href: `${base}/brief?inline=1`, target: '_blank', rel: 'noopener' }, 'Open'));
    if (canAssign) {
      const send = h(
        'button',
        { class: 'btn', type: 'button', disabled: !emailOn, title: emailOn ? null : 'Email is not set up, or the student has no email address: download the brief and send it yourself.' },
        a.emailStatus === 'sent' ? 'Email again' : a.emailStatus === 'failed' ? 'Try emailing again' : 'Email to student',
      );
      send.addEventListener('click', async () => {
        send.disabled = true;
        try {
          const r = (await api('POST', `${base}/send`)).project.assignment;
          toast(r.emailStatus === 'sent' ? `Brief emailed to ${e.student.email}` : `Not sent: ${r.emailError}`, r.emailStatus !== 'sent');
          reload(e.id);
        } catch (err) {
          toast(errorText(err), true);
          send.disabled = false;
        }
      });
      buttons.push(send);
    }
  }

  // Assigning or changing: a picker of this domain's five projects.
  let assignForm = null;
  if (canAssign && info.available.length) {
    const select = h(
      'select',
      { name: 'projectId', 'aria-label': 'Project' },
      h('option', { value: '' }, a ? 'Change to…' : 'Choose a project…'),
      info.available.map((p) => h('option', { value: p.id, disabled: a && p.id === a.projectId }, `${p.id} · ${p.title}`)),
    );
    const email = h('input', { type: 'checkbox', checked: emailOn, disabled: !emailOn });
    const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, a ? 'Change project' : 'Assign project');
    assignForm = h(
      'form',
      { class: 'inline-form project-assign', novalidate: true },
      select,
      emailOn ? h('label', { class: 'check' }, email, ' Email the brief') : null,
      submit,
    );
    assignForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!select.value) {
        toast('Choose a project first.', true);
        return;
      }
      submit.disabled = true;
      try {
        const r = (await api('PUT', base, { projectId: select.value, email: email.checked })).project.assignment;
        toast(
          r.emailStatus === 'sent' ? `${r.projectId} assigned and emailed to ${e.student.email}`
            : r.emailStatus === 'failed' ? `${r.projectId} assigned, but the email failed: ${r.emailError}`
              : `${r.projectId} assigned`,
          r.emailStatus === 'failed',
        );
        reload(e.id);
      } catch (err) {
        toast(errorText(err), true);
        submit.disabled = false;
      }
    });
    if (a) {
      const remove = h('button', { class: 'btn btn-sm btn-ghost', type: 'button' }, 'Remove assignment');
      remove.addEventListener('click', async () => {
        if (!window.confirm(`Remove ${a.projectId} from ${e.student.name}? Any brief already emailed stays with them.`)) return;
        try {
          await api('DELETE', base);
          toast('Project assignment removed');
          reload(e.id);
        } catch (err) {
          toast(errorText(err), true);
        }
      });
      buttons.push(remove);
    }
  }

  const chosen = a && a.inCatalogue ? info.available.find((p) => p.id === a.projectId) : null;
  return h(
    'div',
    { class: 'subform' },
    h(
      'h3',
      null,
      'Internship project ',
      a ? h('span', { class: 'mono' }, a.projectId) : null,
      ' ',
      a ? h('span', { class: 'badge', 'data-status': 'issued' }, 'Assigned') : h('span', { class: 'muted' }, 'not assigned'),
    ),
    a ? h('p', { class: 'strong' }, a.title) : h('p', { class: 'muted small' }, `Assign one of the ${info.available.length} ${info.domain} projects once the student has finished their classes.`),
    body,
    buttons.length ? h('div', { class: 'row' }, buttons) : null,
    assignForm,
    chosen ? projectCard(chosen) : null,
  );
}
