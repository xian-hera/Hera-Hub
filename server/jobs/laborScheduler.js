// Operation › Labor Efficiency (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md):
// every day at 05:40 Toronto, recalculate the current period and the last two
// complete ones from Connecteam + Shopify, and back-fill older periods. Also
// 2 minutes after boot. Logic in server/services/laborEfficiency.js.
const cron = require('node-cron');
const { runScheduled } = require('../services/laborEfficiency');

const TIMEZONE = 'America/Toronto';
let task = null;

function startLaborScheduler() {
  if (task) { task.stop(); task = null; }
  task = cron.schedule('40 5 * * *', () => { runScheduled('05:40 run'); }, { timezone: TIMEZONE });
  setTimeout(() => { runScheduled('startup'); }, 120 * 1000);
  console.log('[labor] scheduler started (daily 05:40)');
}

module.exports = { startLaborScheduler };
