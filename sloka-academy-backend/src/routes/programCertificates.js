'use strict';

const express = require('express');
const { KINDS } = require('../programCertificatePdf');
const { KIND_IDS, SIGNATORY_SLOTS, SIGNATURE_MAX_BYTES } = require('../programCertificates');
const { HttpError, validationError, hasErrors } = require('../util');

/**
 * Staff: what the completion certificates print besides the student's details (Settings → Completion
 * certificates): the two signatories and their signatures, and sample certificates to preview them. They belong to
 * the certificate designs, so they need Certificate designs → View / Edit. Issuing is on the registration
 * (routes/registrations.js).
 */
function programCertificatesRouter({ auth, programCertificates }) {
  const router = express.Router();
  const may = (action) => auth.requirePermission(`certTemplates.${action}`);
  // Images are sent as the raw body; their type is checked from their bytes.
  const upload = express.raw({ type: ['image/png', 'image/jpeg', 'application/octet-stream'], limit: SIGNATURE_MAX_BYTES + 1024 });
  const slotOf = (req) => {
    const slot = Number(req.params.slot);
    if (!SIGNATORY_SLOTS.includes(slot)) throw new HttpError(404, { error: 'not_found' });
    return slot;
  };

  router.get('/', may('view'), async (req, res) => {
    res.json({
      kinds: KIND_IDS.map((id) => ({ id, title: KINDS[id].title, programme: KINDS[id].programme })),
      signatories: await programCertificates.signatories(),
      emailEnabled: programCertificates.emailEnabled(),
    });
  });

  // { signatories: [{ name, designation }, { name, designation }] }, left then right. Logged.
  router.put('/signatories', may('edit'), async (req, res) => {
    const { values, errors } = programCertificates.validateSignatories(req.body);
    if (hasErrors(errors)) throw validationError(errors);
    res.json({ signatories: await programCertificates.setSignatories(values, req.user.id) });
  });

  router.get('/signatures/:slot', may('view'), async (req, res) => {
    const image = await programCertificates.signatureImage(slotOf(req));
    if (!image) throw new HttpError(404, { error: 'not_found' });
    res.setHeader('Content-Type', image.type === 'jpeg' ? 'image/jpeg' : 'image/png');
    res.send(image.bytes);
  });

  // The signature image itself (PNG or JPEG, up to 1 MB), as the request body.
  router.put('/signatures/:slot', may('edit'), upload, async (req, res) => {
    const slot = slotOf(req);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw validationError({ file: 'Choose a PNG or JPEG image of the signature.' });
    res.json({ signatories: await programCertificates.setSignature(slot, req.body, req.user.id) });
  });

  router.delete('/signatures/:slot', may('edit'), async (req, res) => {
    res.json({ signatories: await programCertificates.removeSignature(slotOf(req), req.user.id) });
  });

  // A sample certificate with the current signatories, stamped PREVIEW. { kind: 'course' | 'internship' }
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
