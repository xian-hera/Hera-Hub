// Purchasing › GMROI (2026-12-07, Hera — claude/GMROI_SPEC.md). Mounted at /api/gmroi.
//
//   GET  /meta       sync status, data range, departments, suppliers (po_suppliers + types),
//                    unassigned types, vendors (no longer used by the page), settings
//   GET  /summary    ?from&to&depts=g1,g2,unassigned&types=["hair"]&suppliers=["x"]&dc=all|only|exclude
//                    (vendors=["a"] still accepted)
//                    → total + departments (each with its suppliers)
//   GET  /skus       same + &dept=<key>&supplier=<name>&minInv=<dollars>
//   GET  /search     ?from&to&q=<barcode / SKU / name>  (2026-12-07) — one SKU's numbers
//   GET  /settings   PUT /settings { excludedGroupId, thresholds }
//   POST /sync       start a sync now (runs in the background)

const express = require('express');
const router = express.Router();
const G = require('../services/gmroi');

function parseFilters(q) {
  // vendors = JSON array (a vendor name may contain a comma)
  let vendors = [];
  try { const v = JSON.parse(String(q.vendors || '[]')); if (Array.isArray(v)) vendors = v.map(String); } catch (e) { vendors = []; }
  const dc = ['only', 'exclude'].includes(q.dc) ? q.dc : 'all';
  const depts = String(q.depts || '').split(',').map(s => s.trim()).filter(Boolean);
  // suppliers = JSON array (2026-12-07, Hera: Supplier filter instead of Vendor)
  let suppliers = [];
  try { const v = JSON.parse(String(q.suppliers || '[]')); if (Array.isArray(v)) suppliers = v.map(String); } catch (e) { suppliers = []; }
  // types = JSON array of product types (2026-12-07, Hera: Type filter)
  let types = [];
  try { const v = JSON.parse(String(q.types || '[]')); if (Array.isArray(v)) types = v.map(String); } catch (e) { types = []; }
  types = types.map(t => (t === G.NO_TYPE ? t : t.trim().toLowerCase()));
  suppliers = suppliers.map(s => s.trim().toLowerCase());
  return { vendors, types, suppliers, dc, depts };
}

// Period checks: valid dates, from ≤ to, inside the synced data.
async function parsePeriod(q) {
  const st = await G.getStatus();
  if (!st.dataTo) return { error: 'No data yet — the first sync has not finished.', status: 409 };
  const from = String(q.from || '');
  const to = String(q.to || '');
  if (!G.isIsoDate(from) || !G.isIsoDate(to)) return { error: 'Choose a start and an end date.', status: 400 };
  if (from > to) return { error: 'The start date is after the end date.', status: 400 };
  if (from < st.dataFrom) return { error: `Data starts on ${st.dataFrom}.`, status: 400 };
  if (to > st.dataTo) return { error: `Data is only available up to ${st.dataTo}.`, status: 400 };
  return { from, to };
}

router.get('/meta', async (req, res) => {
  try {
    const [status, ctx, vendors, suppliers] = await Promise.all([G.getStatus(), G.departmentContext(), G.vendors(), G.suppliers()]);
    const unassignedTypes = await G.unassignedTypes(ctx);
    res.json({
      status,
      groups: ctx.groups.map(g => ({ id: g.id, name: g.name, types: g.types || [] })),
      departments: ctx.departments.map(d => ({ key: d.key, id: d.id, name: d.name, types: d.types })),
      settings: ctx.settings,
      vendors,
      suppliers,
      unassignedTypes,
      noType: G.NO_TYPE,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/summary', async (req, res) => {
  try {
    const p = await parsePeriod(req.query);
    if (p.error) return res.status(p.status).json({ error: p.error });
    res.json(await G.summary(p.from, p.to, parseFilters(req.query)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/skus', async (req, res) => {
  try {
    const p = await parsePeriod(req.query);
    if (p.error) return res.status(p.status).json({ error: p.error });
    const dept = String(req.query.dept || '');
    const supplier = String(req.query.supplier || '');
    if (!dept || !supplier) return res.status(400).json({ error: 'dept and supplier are required.' });
    const minInv = Number(req.query.minInv) > 0 ? Number(req.query.minInv) : 0;
    res.json(await G.skus(p.from, p.to, dept, supplier, parseFilters(req.query), minInv));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/search', async (req, res) => {
  try {
    const p = await parsePeriod(req.query);
    if (p.error) return res.status(p.status).json({ error: p.error });
    res.json(await G.search(p.from, p.to, req.query.q));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/settings', async (req, res) => {
  try {
    const groups = await G.loadGroups();
    res.json({ settings: await G.getSettings(groups), groups: groups.map(g => ({ id: g.id, name: g.name, types: g.types || [] })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/settings', async (req, res) => {
  try {
    res.json({ settings: await G.saveSettings(req.body || {}) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/sync', async (req, res) => {
  const st = await G.getStatus();
  if (st.running) return res.json({ started: false, status: st });
  G.runSync('manual').catch(() => {});
  res.json({ started: true });
});

module.exports = router;
