'use strict';

const express = require('express');
const { HttpError } = require('../util');

/**
 * Staff: the internship project library (Projects in the portal). Five projects per course domain, each scoped to
 * that domain's class list. Assigning one to a student is on their registration (routes/registrations.js).
 */
function projectsRouter({ auth, projects }) {
  const router = express.Router();
  const may = (action) => auth.requirePermission(`projects.${action}`);

  // Every domain with its projects. ?domain=Data Science narrows it to one.
  router.get('/', may('view'), async (req, res) => {
    const domain = typeof req.query.domain === 'string' ? req.query.domain.trim() : '';
    if (domain) {
      const one = projects.forDomain(domain);
      if (!one) throw new HttpError(404, { error: 'not_found', message: `No projects for the course domain "${domain}".` });
      return res.json({ domains: [one] });
    }
    return res.json({ domains: projects.library(), emailEnabled: projects.emailEnabled() });
  });

  router.get('/:id', may('view'), async (req, res) => {
    const project = projects.find(req.params.id);
    if (!project) throw new HttpError(404, { error: 'not_found' });
    res.json({ project: projects.forDomain(project.domain).projects.find((p) => p.id === project.id) });
  });

  // The library copy of a brief: no student named on it. ?inline=1 to view it in the browser.
  router.get('/:id/brief', may('view'), async (req, res) => {
    const made = await projects.renderProject(req.params.id);
    if (!made) throw new HttpError(404, { error: 'not_found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${made.filename}"`);
    res.send(made.pdf);
  });

  return router;
}

module.exports = { projectsRouter };
