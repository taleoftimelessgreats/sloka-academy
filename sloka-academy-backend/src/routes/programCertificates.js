'use strict';

const express = require('express');
const { KINDS } = require('../programCertificatePdf');
const { KIND_IDS } = require('../programCertificates');
const { validationError, hasErrors } = require('../util');

/**
 * Staff: what the completion certificates print besides the student's details (Settings → Completion
 * certificates): the signatory (an e-signature mark, the name and designation) and sample certificates to preview
 * it. They belong to the certificate designs, so they need Certificate designs → View / Edit. Issuing is on the
 * registration (routes/registrations.js).
 */
function programCertificatesRouter({ auth, programCertificates }) {
  const router = express.Router();
  const may = (action) => auth.requirePermission(`certTemplates.${action}`);

  router.get('/', may('view'), async (req, res) => {
    res.json({
      kinds: KIND_IDS.map((id) => ({ id, title: KINDS[id].title, programme: KINDS[id].programme })),
      signatory: await programCertificates.signatory(),
      emailEnabled: programCertificates.emailEnabled(),
    });
  });

  // { name, designation }: the one signatory of both certificates. Logged.
  router.put('/signatory', may('edit'), async (req, res) => {
    const { values, errors } = programCertificates.validateSignatory(req.body);
    if (hasErrors(errors)) throw validationError(errors);
    res.json({ signatory: await programCertificates.setSignatory(values, req.user.id) });
  });

  // A sample certificate with the current signatory, stamped PREVIEW. { kind: 'course' | 'internship' }
  router.post('/preview', may('view'), async (req, res) => {
    const kind = req.body && req.body.kind;
    if (!KIND_IDS.includes(kind)) throw validationError({ kind: 'Choose course or internship.' });
    const pdf = await programCertificates.preview(kind);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${kind}-certificate-preview.pdf"`);
    res.send(pdf);
  });

  return router;
}

module.exports = { programCertificatesRouter };
