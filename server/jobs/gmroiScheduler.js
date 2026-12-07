// Purchasing › GMROI (2026-12-07, Hera — claude/GMROI_SPEC.md): every day at
// 04:20 Toronto, read yesterday's sales + inventory from Shopify (and the
// variant attributes once a day). 90 s after boot it also catches up — the
// first run back-fills from 2026-02-28 and resumes after a restart.
// Logic in server/services/gmroi.js.
const cron = require('node-cron');
const { runSync } = require('../services/gmroi');

const TIMEZONE = 'America/Toronto';
let task = null;

function startGmroiScheduler() {
  if (task) { task.stop(); task = null; }
  task = cron.schedule('20 4 * * *', () => { runSync('04:20 run'); }, { timezone: TIMEZONE });
  setTimeout(() => { runSync('startup'); }, 90 * 1000);
  console.log('[gmroi] scheduler started (daily 04:20)');
}

module.exports = { startGmroiScheduler };
