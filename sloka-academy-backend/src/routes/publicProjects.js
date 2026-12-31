'use strict';

const express = require('express');
const { RateLimiter } = require('../util');
const { createPublicCors } = require('../publicCors');

const NOT_FOUND_TEXT =
  'Project brief not found, or this download link is no longer valid. A new link is sent each time the brief is emailed, so check your most recent email from Sloka Academy, or ask the academy to send it again.';

/**
 * The student's own download link for their project brief, as emailed to them:
 *   GET /api/public/projects/:code/brief?token=...
 * The code names the assignment and the token authorises it; only the token's SHA-256 is stored. Each email
 * issues a fresh token, so older links stop working (as certificate download links do).
 */
function publicProjectsRouter({ config, projects }) {
  const router = express.Router();
  const { cors, preflight } = createPublicCors(config);
  const pdfLimiter = new RateLimiter(config.certPdfRateLimit);

  router.options('/projects/:code/brief', cors, preflight);

  router.get('/projects/:code/brief', cors, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ip = req.ip || 'unknown';
    if (pdfLimiter.isLimited(ip)) {
      res.setHeader('Retry-After', String(pdfLimiter.retryAfterSeconds(ip)));
      return res.status(429).type('text/plain').send('Too many requests. Please try again in a few minutes.');
    }
    pdfLimiter.hit(ip);
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const made = await projects.renderShared(req.params.code, token);
    if (!made) return res.status(404).type('text/plain').send(NOT_FOUND_TEXT);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${made.filename}"`);
    return res.send(made.pdf);
  });

  return router;
}

module.exports = { publicProjectsRouter, NOT_FOUND_TEXT };
