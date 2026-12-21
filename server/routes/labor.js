// Operation › Labor Efficiency (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
// Mounted at /api/labor.
//
//   GET  /settings                → { mtlAnchor, nonMtlAnchor, factor }
//   PUT  /settings { mtlAnchor, nonMtlAnchor, factor }
//   GET  /periods?area=MTL|NON_MTL&count=6 → the area's current period + earlier ones (newest first)
//   POST /recalc { start, area }  → calculate that period of that area now (Connecteam + Shopify)
//   (2026-12-21: two pay-period areas — MTL stores / the others — each with its own start date)
//   GET  /overview?count=6        → Operation page: both areas in one list (card i = i-th period back
//                                   of each area) + quarter { current (to date), previous }
//   GET  /store?location=…        → also carries quarter (that store only)
//   POST /run                     → start the scheduled run now (background)
//   GET  /store?location=MTL08    → the store's last two COMPLETE periods (Store page)
const express = require('express');
const router = express.Router();
const L = require('../services/laborEfficiency');

const fail = (res, e) => res.status(e.status || 500).json({ error: e.message });

router.get('/settings', async (req, res) => {
  try { res.json(await L.getSettings()); } catch (e) { fail(res, e); }
});

router.put('/settings', async (req, res) => {
  try { res.json(await L.saveSettings(req.body || {})); } catch (e) { fail(res, e); }
});

router.get('/periods', async (req, res) => {
  try {
    const count = Math.max(1, Math.min(60, parseInt(req.query.count, 10) || 6));
    const area = L.AREAS.includes(req.query.area) ? req.query.area : 'MTL';
    res.json(await L.listPeriods({ area, count }));
  } catch (e) { fail(res, e); }
});

router.get('/overview', async (req, res) => {
  try {
    const count = Math.max(1, Math.min(60, parseInt(req.query.count, 10) || 6));
    res.json(await L.listCombined({ count }));
  } catch (e) { fail(res, e); }
});

router.post('/recalc', async (req, res) => {
  try {
    const start = String((req.body || {}).start || '');
    if (!L.isIsoDate(start)) return res.status(400).json({ error: 'Missing period start.' });
    const area = L.AREAS.includes((req.body || {}).area) ? req.body.area : 'MTL';
    const anchorDate = L.anchorFor(await L.getSettings(), area);
    if (L.periodStartFor(start, anchorDate) !== start) return res.status(400).json({ error: 'That date is not the start of a period.' });
    if (start > L.todayToronto()) return res.status(400).json({ error: 'That period has not started yet.' });
    if (!process.env.CONNECTEAM_API_KEY) return res.status(500).json({ error: 'CONNECTEAM_API_KEY is not set on the server.' });
    await L.computePeriod(start, area);
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

router.post('/run', async (req, res) => {
  L.runScheduled('manual');
  res.json({ started: true });
});

router.get('/store', async (req, res) => {
  try {
    const location = String(req.query.location || '').trim();
    if (!location) return res.status(400).json({ error: 'Missing location' });
    const data = await L.listPeriods({ count: 2, location, completeOnly: true });
    res.json({ ...data, quarter: await L.quarterSummary(data.settings.factor, location) });
  } catch (e) { fail(res, e); }
});

module.exports = router;
