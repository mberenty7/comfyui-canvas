const express = require('express');
const { err, ok } = require('../utils/apiResponse');
const { getMaterials, VIEWS } = require('../services/materials');

/** Procedural materials: the list with sliders, and quick previews for the Material node. */
module.exports = function createMaterialsRouter({ rootDir, configRef }) {
  const router = express.Router();
  const materials = getMaterials(rootDir, configRef);
  const fail = (res, e) => err(res, e.code || 'MATERIAL_FAILED', e.message, e.status || 500, e.details);

  router.get('/api/materials', async (req, res) => {
    try {
      ok(res, await materials.list());
    } catch (e) {
      fail(res, e);
    }
  });

  /** { material, values?, seed?, view?, quality? } → JPEG */
  router.post('/api/materials/preview', async (req, res) => {
    try {
      const { material, values, seed, view, quality } = req.body || {};
      const image = await materials.preview({
        material: String(material || ''),
        values: values || {},
        seed: Math.max(0, parseInt(seed, 10) || 0),
        view: VIEWS.includes(view) ? view : 'lit',
        quality: quality === 1 ? 1 : 2,
      });
      res.type('image/jpeg').set('Cache-Control', 'no-store').send(image);
    } catch (e) {
      fail(res, e);
    }
  });
  return router;
};
