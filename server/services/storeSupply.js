// Store Supply — deadlines / cycles (2026-11-09, Hera — claude/STORE_SUPPLY_SPEC.md).
//
// Settings (app_settings 'store_supply'):
//   { current: 'YYYY-MM-DD', next: 'YYYY-MM-DD', mode: 'manual' | 'auto',
//     weeks: 1–9, useStock: true }
// The deadline day itself still counts: a deadline of the 4th closes when the
// 5th starts (Toronto time). rollCycle() closes every deadline that has
// passed, in order:
//   • (until 2026-12-03 drafts were submitted here, auto_submitted; now the
//     store submits by hand and unsubmitted items stay for the next cycle);
//   • Next becomes Current; the new Next = Current + N weeks (Auto) or the
//     same gap as the cycle that just closed (Manual; WH can change it).
// It runs before every Store Supply API answer and every 10 minutes.
const { pool } = require('../database/init');
const { moveLegacyDrafts } = require('../database/storeSupplySchema');

const TZ = 'America/Toronto';
const KEY = 'store_supply';
const DEFAULTS = { current: null, next: null, mode: 'manual', weeks: 2, useStock: true };

function torontoToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
const isoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`));
const toUtc = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)); };
const fromUtc = (dt) => dt.toISOString().slice(0, 10);
const addDays = (iso, n) => fromUtc(new Date(toUtc(iso).getTime() + n * 86400000));
const daysBetween = (a, b) => Math.round((toUtc(b) - toUtc(a)) / 86400000);
const isWeekend = (iso) => { const d = toUtc(iso).getUTCDay(); return d === 0 || d === 6; };
// Saturday / Sunday → the Monday after.
const toWeekday = (iso) => (toUtc(iso).getUTCDay() === 6 ? addDays(iso, 2) : toUtc(iso).getUTCDay() === 0 ? addDays(iso, 1) : iso);
const clampWeeks = (n) => Math.min(9, Math.max(1, parseInt(n, 10) || 2));

async function getSettings(db = pool) {
  const r = await db.query('SELECT value FROM app_settings WHERE key = $1', [KEY]);
  return { ...DEFAULTS, ...(r.rows[0] ? r.rows[0].value : {}) };
}
async function saveSettings(db, s) {
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [KEY, JSON.stringify(s)]
  );
}

// Close everything that has passed. Safe to call any time (advisory lock).
async function rollCycle() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('store_supply_cycle'))");
    const s = await getSettings(client);
    if (!s.current) { await client.query('COMMIT'); return s; }
    const today = torontoToday();
    let changed = false;
    let guard = 0;
    while (s.current < today && guard < 200) {
      guard += 1;
      const closing = s.current;
      // Until 2026-12-03 the store's draft was submitted here (auto_submitted).
      // Now the store submits by hand and what it has not submitted stays in
      // its Request area for the next cycle (supply_store_drafts) — a
      // leftover 'draft' request (from before the change) is moved there.
      await moveLegacyDrafts(client);
      await client.query(
        `INSERT INTO supply_deadlines (deadline, closed_at) VALUES ($1::date, NOW())
         ON CONFLICT (deadline) DO UPDATE SET closed_at = COALESCE(supply_deadlines.closed_at, NOW())`,
        [closing]
      );
      const gap = s.next && s.next > closing ? daysBetween(closing, s.next) : clampWeeks(s.weeks) * 7;
      const newCurrent = s.next && s.next > closing ? s.next : toWeekday(addDays(closing, gap));
      const step = s.mode === 'auto' ? clampWeeks(s.weeks) * 7 : gap;
      s.current = newCurrent;
      s.next = toWeekday(addDays(newCurrent, step));
      await client.query('INSERT INTO supply_deadlines (deadline) VALUES ($1::date) ON CONFLICT DO NOTHING', [s.current]);
      changed = true;
    }
    if (changed) await saveSettings(client, s);
    await client.query('COMMIT');
    return s;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Validate a Next date against Current: later than Current, not a weekend.
function nextError(current, next) {
  if (!isoDate(next)) return 'Choose a date.';
  if (current && next <= current) return 'The Next Deadline must be after the Current Deadline.';
  if (isWeekend(next)) return 'The Next Deadline can’t be on a weekend.';
  return null;
}

// Item status rule (2026-11-10, Hera): archived stays archived (WH's
// choice); otherwise Out of Stock exactly when Hera Stock is on and the
// inventory is 0 or less, else Available. Call after anything that changes
// inventory_qty / hera_stock / status (ids = items to re-check; none = all).
async function refreshItemStatus(db, ids) {
  const where = Array.isArray(ids) ? 'WHERE id = ANY($1)' : '';
  await db.query(
    `UPDATE supply_items SET status = CASE
        WHEN status = 'archived' THEN 'archived'
        WHEN hera_stock AND inventory_qty <= 0 THEN 'out_of_stock'
        ELSE 'available' END
      ${where}`,
    Array.isArray(ids) ? [ids] : []
  );
}

// ── Store Supply tasks on the WH Schedule (step 3, 2026-11-10) ─────────────
// One wh_tasks row (kind 'supply', HQ → the store) per approved request of a
// finished batch that has something to deliver (an all-zero request is just
// done). Idempotent: called when shopping finishes and whenever the Schedule
// / Store Dashboard loads, so batches finished before step 3 get theirs too.
// Locations whose Store Supply never becomes a Schedule task (2026-12-14,
// Hera): EDM01 and CAL01 — far stores, not on the truck route. Their
// requests are still reviewed, approved and bought as usual.
const NO_SUPPLY_TASK_LOCATIONS = ['EDM01', 'CAL01'];

async function ensureSupplyTasks(db = pool) {
  const r = await db.query(
    `INSERT INTO wh_tasks (kind, supply_request_id, to_location, from_location)
     SELECT 'supply', r.id, r.location, 'HQ'
       FROM supply_requests r JOIN supply_deadlines d ON d.deadline = r.deadline
      WHERE d.finished_at IS NOT NULL AND r.status = 'approved'
        AND NOT (r.location = ANY($1::text[]))
        AND EXISTS (SELECT 1 FROM supply_request_lines l WHERE l.request_id = r.id AND COALESCE(l.approved_qty, l.qty) > 0)
        AND NOT EXISTS (SELECT 1 FROM wh_tasks w WHERE w.kind = 'supply' AND w.supply_request_id = r.id)
     ON CONFLICT DO NOTHING`,
    [NO_SUPPLY_TASK_LOCATIONS]
  );
  return r.rowCount;
}

// The items of Store Supply tasks: { [taskId]: [{ itemId, name, packSize, qty }] }
// (qty = the approved qty; lines approved at 0 are left out).
async function supplyTaskLines(db, taskIds) {
  const out = {};
  if (!taskIds.length) return out;
  const r = await db.query(
    `SELECT w.id AS task_id, l.item_id, l.item_name, l.pack_size, COALESCE(l.approved_qty, l.qty) AS qty
       FROM wh_tasks w JOIN supply_request_lines l ON l.request_id = w.supply_request_id
       LEFT JOIN supply_items i ON i.id = l.item_id LEFT JOIN supply_groups g ON g.id = i.group_id
      WHERE w.id = ANY($1) AND w.kind = 'supply' AND COALESCE(l.approved_qty, l.qty) > 0
      ORDER BY g.sort_order NULLS LAST, i.sort_order NULLS LAST, l.sort_order, l.id`,
    [taskIds]
  );
  r.rows.forEach(x => {
    (out[x.task_id] = out[x.task_id] || []).push({ itemId: x.item_id, name: x.item_name, packSize: x.pack_size || '', qty: x.qty });
  });
  return out;
}

// Inventory for Store Supply tasks that left HQ (Go!, or tracked back to a
// past day): take = true → inventory −= qty (not below 0) once per task;
// take = false (taken off a past day again) → the qty goes back.
// Non-supply ids are ignored. Items deleted since are skipped.
async function applySupplyInventory(db, taskIds, take) {
  if (!taskIds.length) return 0;
  const tasks = (await db.query(
    `UPDATE wh_tasks SET supply_deducted_at = ${take ? 'NOW()' : 'NULL'}
      WHERE id = ANY($1) AND kind = 'supply' AND supply_deducted_at IS ${take ? 'NULL' : 'NOT NULL'}
      RETURNING id`,
    [taskIds]
  )).rows.map(x => x.id);
  if (!tasks.length) return 0;
  const lines = await supplyTaskLines(db, tasks);
  const sums = new Map();
  Object.values(lines).flat().forEach(l => { if (l.itemId != null) sums.set(l.itemId, (sums.get(l.itemId) || 0) + l.qty); });
  for (const [itemId, q] of sums) {
    await db.query(
      `UPDATE supply_items SET inventory_qty = ${take ? 'GREATEST(0, inventory_qty - $2)' : 'inventory_qty + $2'}, updated_at = NOW() WHERE id = $1`,
      [itemId, q]
    );
  }
  await refreshItemStatus(db, [...sums.keys()]);
  return tasks.length;
}

let timer = null;
function startCycleJob() {
  if (timer) return;
  timer = setInterval(() => { rollCycle().catch(e => console.error('store supply rollCycle failed:', e.message)); }, 10 * 60 * 1000);
  if (timer.unref) timer.unref();
}

module.exports = {
  TZ, torontoToday, isoDate, addDays, daysBetween, isWeekend, clampWeeks,
  getSettings, saveSettings, rollCycle, nextError, startCycleJob, refreshItemStatus,
  ensureSupplyTasks, supplyTaskLines, applySupplyInventory,
};
