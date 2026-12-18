// Operation › Labor Efficiency (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
// Mounted at /api/labor.
//
//   GET  /settings                → { anchorDate, factor }
//   PUT  /settings { anchorDate, factor }
//   GET  /periods?count=6         → current period + earlier ones (newest first), every store
//   POST /recalc { start }        → calculate that period now (Connecteam + Shopify), then return it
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
    res.json(await L.listPeriods({ count }));
  } catch (e) { fail(res, e); }
});

router.post('/recalc', async (req, res) => {
  try {
    const start = String((req.body || {}).start || '');
    if (!L.isIsoDate(start)) return res.status(400).json({ error: 'Missing period start.' });
    const { anchorDate } = await L.getSettings();
    if (L.periodStartFor(start, anchorDate) !== start) return res.status(400).json({ error: 'That date is not the start of a period.' });
    if (start > L.todayToronto()) return res.status(400).json({ error: 'That period has not started yet.' });
    if (!process.env.CONNECTEAM_API_KEY) return res.status(500).json({ error: 'CONNECTEAM_API_KEY is not set on the server.' });
    await L.computePeriod(start);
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
    res.json(await L.listPeriods({ count: 2, location, completeOnly: true }));
  } catch (e) { fail(res, e); }
});

module.exports = router;
