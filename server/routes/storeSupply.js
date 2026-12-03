// Store Supply API (2026-11-09, Hera — claude/STORE_SUPPLY_SPEC.md).
// Step 1: deadlines, Supply Management (groups / items), Inventory, and the
// Store's request page (draft / submit). Supply Requests, Shopping List and
// the Schedule tasks come in the next steps.
// Step 2 (2026-11-10): Supply Requests (review / approve) and Shopping List.
//
// WH:
//   GET    /settings                         → deadlines + switches
//   PUT    /settings/setup  { current, mode, weeks, next }   first use only
//   PUT    /settings/next   { mode, weeks, next }
//   GET    /items                            → { groups: [{ id, name, items: [...] }] }
//   POST   /groups { name } · PATCH /groups/:id { name } · DELETE /groups/:id · POST /groups/:id/move { dir }
//   POST   /items { groupId, name, packSize, max } · PATCH /items/:id { name?, packSize?, max?, inventory?, status?, heraStock? }
//          (status: 'available' | 'archived'; Out of Stock is set by the system — see refreshItemStatus)
//   DELETE /items/:id · POST /items/:id/move { dir }
// Store:
//   GET    /store?location=MTL01             → deadline, last submission, items, this cycle's request
//   PUT    /store/draft  { location, lines: [{ itemId, qty }] }   the Request area (not submitted)
//   POST   /store/submit { location, lines: [{ itemId, qty }] }   adds them to this cycle's request
//          (2026-12-03: the store submits by hand, any number of times per cycle)
// WH, step 2:
//   GET    /requests?batch=current|next      → { from, to, finished, open, requests: [{ id, location, status, lines }] }
//   PATCH  /requests/:id/lines/:lineId { qty } · POST /requests/:id/approve · POST /requests/:id/unapprove
//   GET    /shopping                         → { ready, reason, from, to, useStock, rows, allBought }
//   PUT    /shopping/use-stock { useStock } · PATCH /shopping/:itemId { qty }
//   POST   /shopping/:itemId/bought { bought } · POST /shopping/finish { all? }
//   GET    /shopping/print                   → PDF (Print List, 2026-11-23)
const express = require('express');
const router = express.Router();
const { pool } = require('../database/init');
const SS = require('../services/storeSupply');

const HQ = 'HQ';
const text = (v, max = 120) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const fail = (res, e, where) => { console.error(`${where} error:`, e); res.status(500).json({ error: e.message }); };

// Every answer starts from an up-to-date cycle.
router.use(async (req, res, next) => {
  try { await SS.rollCycle(); } catch (e) { console.error('store supply rollCycle failed:', e.message); }
  next();
});

async function settingsPayload() {
  const s = await SS.getSettings();
  return { today: SS.torontoToday(), setUp: !!s.current, current: s.current, next: s.next, mode: s.mode, weeks: SS.clampWeeks(s.weeks), useStock: s.useStock !== false };
}

// ── Deadlines ───────────────────────────────────────────────────────────────

router.get('/settings', async (req, res) => {
  try { res.json(await settingsPayload()); } catch (e) { fail(res, e, 'GET /api/store-supply/settings'); }
});

// Next from the body: Auto → Current + N weeks; Manual → the chosen date.
function nextFromBody(current, b) {
  const mode = b.mode === 'auto' ? 'auto' : 'manual';
  const weeks = SS.clampWeeks(b.weeks);
  if (mode === 'auto') return { mode, weeks, next: SS.addDays(current, weeks * 7), error: null };
  const next = String(b.next || '');
  return { mode, weeks, next, error: SS.nextError(current, next) };
}

router.put('/settings/setup', async (req, res) => {
  try {
    const s = await SS.getSettings();
    if (s.current) return res.status(409).json({ error: 'Deadlines are already set up.' });
    const b = req.body || {};
    const current = String(b.current || '');
    if (!SS.isoDate(current)) return res.status(400).json({ error: 'Choose the Current Deadline.' });
    if (current < SS.torontoToday()) return res.status(400).json({ error: 'The Current Deadline can’t be in the past.' });
    if (SS.isWeekend(current)) return res.status(400).json({ error: 'The Current Deadline can’t be on a weekend.' });
    const n = nextFromBody(current, b);
    if (n.error) return res.status(400).json({ error: n.error });
    await SS.saveSettings(pool, { ...s, current, next: n.next, mode: n.mode, weeks: n.weeks });
    await pool.query('INSERT INTO supply_deadlines (deadline) VALUES ($1::date) ON CONFLICT DO NOTHING', [current]);
    res.json(await settingsPayload());
  } catch (e) { fail(res, e, 'PUT /api/store-supply/settings/setup'); }
});

router.put('/settings/next', async (req, res) => {
  try {
    const s = await SS.getSettings();
    if (!s.current) return res.status(400).json({ error: 'Set up the deadlines first.' });
    const n = nextFromBody(s.current, req.body || {});
    if (n.error) return res.status(400).json({ error: n.error });
    await SS.saveSettings(pool, { ...s, next: n.next, mode: n.mode, weeks: n.weeks });
    res.json(await settingsPayload());
  } catch (e) { fail(res, e, 'PUT /api/store-supply/settings/next'); }
});

// GET /overview — what the WH tab opens on (2026-11-10, Hera):
//   shoppingCount     — items on the Shopping List (0 while it isn't ready)
//   currentBatchCount — submitted / approved requests of the Current Batch
//                       (0 once that batch is finished — step 2, 2026-11-10)
router.get('/overview', async (req, res) => {
  try {
    // Step 2: Current Batch = closed batches not finished yet (merged).
    const b = await batchInfo(pool, 'current');
    const currentBatchCount = b.finished ? 0 : (await batchRequests(pool, b.deadlines)).length;
    const shop = await shoppingView(pool);
    res.json({ shoppingCount: shop.ready ? shop.rows.length : 0, currentBatchCount });
  } catch (e) { fail(res, e, 'GET /api/store-supply/overview'); }
});

// ── Groups / items ──────────────────────────────────────────────────────────

async function loadGroups(db = pool) {
  const g = await db.query('SELECT id, name FROM supply_groups ORDER BY sort_order, id');
  const i = await db.query(
    `SELECT id, group_id, name, pack_size, max_qty, inventory_qty, status, hera_stock FROM supply_items ORDER BY sort_order, id`
  );
  const byGroup = new Map(g.rows.map(r => [r.id, { id: r.id, name: r.name, items: [] }]));
  i.rows.forEach(r => {
    const grp = byGroup.get(r.group_id);
    if (grp) {
      grp.items.push({
        id: r.id, groupId: r.group_id, name: r.name, packSize: r.pack_size || '', max: r.max_qty, inventory: r.inventory_qty,
        status: r.status || 'available', heraStock: !!r.hera_stock,
      });
    }
  });
  return [...byGroup.values()];
}

router.get('/items', async (req, res) => {
  try { res.json({ groups: await loadGroups() }); } catch (e) { fail(res, e, 'GET /api/store-supply/items'); }
});

router.post('/groups', async (req, res) => {
  try {
    const name = text(req.body && req.body.name, 80);
    if (!name) return res.status(400).json({ error: 'Enter a group name.' });
    await pool.query(
      `INSERT INTO supply_groups (name, sort_order) VALUES ($1, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM supply_groups))`,
      [name]
    );
    res.json({ groups: await loadGroups() });
  } catch (e) { fail(res, e, 'POST /api/store-supply/groups'); }
});

router.patch('/groups/:id', async (req, res) => {
  try {
    const name = text(req.body && req.body.name, 80);
    if (!name) return res.status(400).json({ error: 'Enter a group name.' });
    await pool.query('UPDATE supply_groups SET name = $2 WHERE id = $1', [req.params.id, name]);
    res.json({ groups: await loadGroups() });
  } catch (e) { fail(res, e, 'PATCH /api/store-supply/groups/:id'); }
});

router.delete('/groups/:id', async (req, res) => {
  try {
    const n = await pool.query('SELECT COUNT(*)::int AS n FROM supply_items WHERE group_id = $1', [req.params.id]);
    if (n.rows[0].n > 0) return res.status(409).json({ error: 'Empty the items in this group first.' });
    await pool.query('DELETE FROM supply_groups WHERE id = $1', [req.params.id]);
    res.json({ groups: await loadGroups() });
  } catch (e) { fail(res, e, 'DELETE /api/store-supply/groups/:id'); }
});

// Swap with the neighbour above (dir -1) / below (dir 1); the list is
// renumbered 0..n-1 first so old equal sort_orders can't get stuck.
async function moveInList(client, table, where, params, id, dir) {
  const rows = (await client.query(`SELECT id FROM ${table} WHERE ${where} ORDER BY sort_order, id`, params)).rows.map(r => r.id);
  const i = rows.indexOf(Number(id));
  const j = i + (dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= rows.length) return;
  [rows[i], rows[j]] = [rows[j], rows[i]];
  for (let k = 0; k < rows.length; k += 1) await client.query(`UPDATE ${table} SET sort_order = $2 WHERE id = $1`, [rows[k], k]);
}

router.post('/groups/:id/move', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await moveInList(client, 'supply_groups', 'TRUE', [], req.params.id, Number(req.body && req.body.dir));
    await client.query('COMMIT');
    res.json({ groups: await loadGroups() });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, e, 'POST /api/store-supply/groups/:id/move');
  } finally { client.release(); }
});

// max: '' / null → no limit; otherwise a whole number ≥ 1.
function parseMax(v) {
  if (v === '' || v === null || v === undefined) return { value: null };
  const n = posInt(v);
  return n ? { value: n } : { error: 'Max per Request must be a whole number of 1 or more (or empty).' };
}

router.post('/items', async (req, res) => {
  try {
    const b = req.body || {};
    const groupId = posInt(b.groupId);
    const name = text(b.name);
    if (!groupId) return res.status(400).json({ error: 'Choose a group.' });
    if (!name) return res.status(400).json({ error: 'Enter a name.' });
    const max = parseMax(b.max);
    if (max.error) return res.status(400).json({ error: max.error });
    const g = await pool.query('SELECT id FROM supply_groups WHERE id = $1', [groupId]);
    if (!g.rows.length) return res.status(400).json({ error: 'That group no longer exists.' });
    await pool.query(
      `INSERT INTO supply_items (group_id, name, pack_size, max_qty, sort_order)
       VALUES ($1, $2, $3, $4, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM supply_items WHERE group_id = $1))`,
      [groupId, name, text(b.packSize, 60) || null, max.value]
    );
    res.json({ groups: await loadGroups() });
  } catch (e) { fail(res, e, 'POST /api/store-supply/items'); }
});

router.patch('/items/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const sets = [];
    const params = [req.params.id];
    if ('name' in b) {
      const name = text(b.name);
      if (!name) return res.status(400).json({ error: 'The name can’t be empty.' });
      params.push(name); sets.push(`name = $${params.length}`);
    }
    if ('packSize' in b) { params.push(text(b.packSize, 60) || null); sets.push(`pack_size = $${params.length}`); }
    if ('max' in b) {
      const max = parseMax(b.max);
      if (max.error) return res.status(400).json({ error: max.error });
      params.push(max.value); sets.push(`max_qty = $${params.length}`);
    }
    if ('inventory' in b) {
      const n = Number(b.inventory);
      if (!Number.isInteger(n) || n < 0) return res.status(400).json({ error: 'Qty must be a whole number of 0 or more.' });
      params.push(n); sets.push(`inventory_qty = $${params.length}`);
    }
    if ('status' in b) {
      if (b.status !== 'available' && b.status !== 'archived') return res.status(400).json({ error: 'Status must be Available or Archived.' });
      params.push(b.status); sets.push(`status = $${params.length}`);
    }
    if ('heraStock' in b) { params.push(!!b.heraStock); sets.push(`hera_stock = $${params.length}`); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change.' });
    await pool.query(`UPDATE supply_items SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, params);
    await SS.refreshItemStatus(pool, [Number(req.params.id)]);
    // Available asked for, but Hera Stock + no stock keeps it Out of Stock.
    const now = (await pool.query('SELECT status FROM supply_items WHERE id = $1', [req.params.id])).rows[0];
    const notice = b.status === 'available' && now && now.status === 'out_of_stock'
      ? 'This item has no stock and Hera Stock is on, so it stays Out of Stock. Add stock in Inventory or uncheck Hera Stock.' : null;
    // Out of Stock / Archived items leave every Store draft.
    if (now && now.status !== 'available') {
      await pool.query(
        `DELETE FROM supply_request_lines l USING supply_requests r
          WHERE l.request_id = r.id AND r.status = 'draft' AND l.item_id = $1`,
        [req.params.id]
      );
      // the store's Request area (2026-12-03)
      await pool.query('DELETE FROM supply_store_drafts WHERE item_id = $1', [req.params.id]);
    }
    res.json({ groups: await loadGroups(), notice });
  } catch (e) { fail(res, e, 'PATCH /api/store-supply/items/:id'); }
});

// Deleting an item takes it out of every Store draft (supply_store_drafts
// rows go with it: ON DELETE CASCADE); submitted requests keep their copy of
// its name / pack size.
router.delete('/items/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `DELETE FROM supply_request_lines l USING supply_requests r
        WHERE l.request_id = r.id AND r.status = 'draft' AND l.item_id = $1`,
      [req.params.id]
    );
    await client.query('DELETE FROM supply_items WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    res.json({ groups: await loadGroups() });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, e, 'DELETE /api/store-supply/items/:id');
  } finally { client.release(); }
});

router.post('/items/:id/move', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const it = await client.query('SELECT group_id FROM supply_items WHERE id = $1', [req.params.id]);
    if (it.rows.length) {
      await moveInList(client, 'supply_items', 'group_id = $1', [it.rows[0].group_id], req.params.id, Number(req.body && req.body.dir));
    }
    await client.query('COMMIT');
    res.json({ groups: await loadGroups() });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, e, 'POST /api/store-supply/items/:id/move');
  } finally { client.release(); }
});

// ── Batches / Supply Requests (step 2, 2026-11-10) ─────────────────────────
// Current Batch = every closed deadline whose shopping is not finished yet
// (an unfinished older batch is merged into the newer one, with its
// approvals and shopping state). When all closed batches are finished, the
// Current Batch is the last closed one, read-only. Next Batch = requests of
// the open (Current) deadline; WH may review them early.
async function batchInfo(db, which) {
  const s = await SS.getSettings(db);
  // A closed deadline no store submitted for has nothing to buy or deliver:
  // it is finished right away (so it never holds up the batches after it).
  await db.query(
    `UPDATE supply_deadlines d SET finished_at = NOW()
      WHERE d.closed_at IS NOT NULL AND d.finished_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM supply_requests r WHERE r.deadline = d.deadline AND r.status IN ('submitted', 'approved'))`
  );
  const all = (await db.query(
    `SELECT to_char(d.deadline, 'YYYY-MM-DD') AS d, d.closed_at, d.finished_at,
            EXISTS (SELECT 1 FROM supply_requests r WHERE r.deadline = d.deadline AND r.status IN ('submitted', 'approved')) AS has_requests
       FROM supply_deadlines d ORDER BY d.deadline`
  )).rows;
  const prevOf = (d) => { const before = all.filter(x => x.d < d); return before.length ? before[before.length - 1].d : null; };
  if (which === 'next') {
    if (!s.current) return { deadlines: [], from: null, to: null, finished: false, open: true };
    return { deadlines: [s.current], from: prevOf(s.current), to: s.current, finished: false, open: true };
  }
  const closed = all.filter(x => x.closed_at);
  const unfinished = closed.filter(x => !x.finished_at);
  if (unfinished.length) {
    return { deadlines: unfinished.map(x => x.d), from: prevOf(unfinished[0].d), to: unfinished[unfinished.length - 1].d, finished: false, open: false };
  }
  const withRequests = closed.filter(x => x.has_requests);
  if (withRequests.length) {
    // all finished → the last batch that had requests, read-only
    const last = withRequests[withRequests.length - 1];
    return { deadlines: [last.d], from: prevOf(last.d), to: last.d, finished: true, open: false };
  }
  return { deadlines: [], from: null, to: null, finished: false, open: false };
}

async function batchRequests(db, deadlines) {
  if (!deadlines.length) return [];
  const r = await db.query(
    `SELECT id, location, to_char(deadline, 'YYYY-MM-DD') AS deadline, status, submitted_at, auto_submitted, approved_at
       FROM supply_requests WHERE deadline = ANY($1::date[]) AND status IN ('submitted', 'approved')
      ORDER BY location, deadline, id`,
    [deadlines]
  );
  if (!r.rows.length) return [];
  const l = await db.query(
    `SELECT l.id, l.request_id, l.item_id, l.item_name, l.pack_size, l.qty, l.approved_qty
       FROM supply_request_lines l LEFT JOIN supply_items i ON i.id = l.item_id
       LEFT JOIN supply_groups g ON g.id = i.group_id
      WHERE l.request_id = ANY($1)
      ORDER BY g.sort_order NULLS LAST, i.sort_order NULLS LAST, l.sort_order, l.id`,
    [r.rows.map(x => x.id)]
  );
  const byReq = new Map(r.rows.map(x => [x.id, {
    id: x.id, location: x.location, deadline: x.deadline, status: x.status, submittedAt: x.submitted_at,
    autoSubmitted: x.auto_submitted, approvedAt: x.approved_at, lines: [],
  }]));
  l.rows.forEach(x => byReq.get(x.request_id).lines.push({
    id: x.id, itemId: x.item_id, name: x.item_name, packSize: x.pack_size || '', qty: x.qty, approvedQty: x.approved_qty,
  }));
  return [...byReq.values()];
}

router.get('/requests', async (req, res) => {
  try {
    const which = req.query.batch === 'next' ? 'next' : 'current';
    const b = await batchInfo(pool, which);
    const requests = await batchRequests(pool, b.deadlines);
    res.json({ batch: which, from: b.from, to: b.to, finished: b.finished, open: b.open, requests });
  } catch (e) { fail(res, e, 'GET /api/store-supply/requests'); }
});

// The request + whether it may still be changed (its batch is not finished).
async function editableRequest(db, id) {
  const r = await db.query(
    `SELECT r.*, d.finished_at FROM supply_requests r LEFT JOIN supply_deadlines d ON d.deadline = r.deadline WHERE r.id = $1`, [id]
  );
  const row = r.rows[0];
  if (!row || (row.status !== 'submitted' && row.status !== 'approved')) return { error: [404, 'Request not found.'] };
  if (row.finished_at) return { error: [409, 'Shopping for this batch is finished — it can’t be changed any more.'] };
  return { row };
}

// WH's qty for one line (0 = taken out). Same as the store's qty → unchanged.
router.patch('/requests/:id/lines/:lineId', async (req, res) => {
  try {
    const { row, error } = await editableRequest(pool, req.params.id);
    if (error) return res.status(error[0]).json({ error: error[1] });
    if (row.status === 'approved') return res.status(409).json({ error: 'This request is approved. Review it again first.' });
    const n = Number(req.body && req.body.qty);
    if (!Number.isInteger(n) || n < 0) return res.status(400).json({ error: 'Qty must be a whole number of 0 or more.' });
    await pool.query(
      `UPDATE supply_request_lines SET approved_qty = CASE WHEN $3 = qty THEN NULL ELSE $3 END WHERE id = $1 AND request_id = $2`,
      [req.params.lineId, row.id, n]
    );
    res.json({ success: true });
  } catch (e) { fail(res, e, 'PATCH /api/store-supply/requests/:id/lines/:lineId'); }
});

for (const [path, status] of [['/requests/:id/approve', 'approved'], ['/requests/:id/unapprove', 'submitted']]) {
  router.post(path, async (req, res) => {
    try {
      const { row, error } = await editableRequest(pool, req.params.id);
      if (error) return res.status(error[0]).json({ error: error[1] });
      await pool.query(
        `UPDATE supply_requests SET status = $2, approved_at = ${status === 'approved' ? 'NOW()' : 'NULL'}, updated_at = NOW() WHERE id = $1`,
        [row.id, status]
      );
      res.json({ success: true });
    } catch (e) { fail(res, e, `POST /api/store-supply${path}`); }
  });
}

// ── Shopping List (step 2) ──────────────────────────────────────────────────
// Built from the Current Batch once every request in it is approved: per
// item, requested = the approved quantities summed (packs). Qty to Buy =
// requested − inventory (Use Stock, min 0) or requested (Ignore Stock), unless
// WH changed it for this same requested total. A bought item keeps the qty
// it was bought with, even if the requests change later. Items deleted from
// Supply Management are not on the list.
async function shoppingView(db) {
  const s = await SS.getSettings(db);
  const useStock = s.useStock !== false;
  const b = await batchInfo(db, 'current');
  const base = { from: b.from, to: b.to, useStock, rows: [], ready: false };
  if (!b.deadlines.length) return { ...base, reason: 'none' };
  if (b.finished) return { ...base, reason: 'finished' };
  const reqs = await batchRequests(db, b.deadlines);
  if (!reqs.length) return { ...base, reason: 'empty' };
  if (reqs.some(r => r.status !== 'approved')) return { ...base, reason: 'pending' };
  const totals = new Map();
  reqs.forEach(r => r.lines.forEach(l => {
    const q = l.approvedQty != null ? l.approvedQty : l.qty;
    if (l.itemId != null && q > 0) totals.set(l.itemId, (totals.get(l.itemId) || 0) + q);
  }));
  const state = new Map((await db.query('SELECT * FROM supply_shopping')).rows.map(x => [x.item_id, x]));
  const ids = [...new Set([...totals.keys(), ...[...state.values()].filter(x => x.bought).map(x => x.item_id)])];
  const items = ids.length ? (await db.query(
    `SELECT i.id, i.name, i.pack_size, i.inventory_qty FROM supply_items i JOIN supply_groups g ON g.id = i.group_id
      WHERE i.id = ANY($1) ORDER BY g.sort_order, g.id, i.sort_order, i.id`, [ids]
  )).rows : [];
  const rows = items.map((i, pos) => {
    const requested = totals.get(i.id) || 0;
    const st = state.get(i.id);
    const bought = !!(st && st.bought);
    const def = useStock ? Math.max(0, requested - i.inventory_qty) : requested;
    const qtyToBuy = bought ? (st.bought_qty || 0)
      : (st && st.buy_qty != null && st.base_requested === requested ? st.buy_qty : def);
    // pos = Supply Management order (the list itself puts items still to buy
    // first; the printed list keeps this order — 2026-11-23).
    return { itemId: i.id, pos, name: i.name, packSize: i.pack_size || '', inventory: i.inventory_qty, requested, qtyToBuy, bought, changed: !bought && !!(st && st.buy_qty != null && st.base_requested === requested) };
  });
  // Nothing to buy (Qty to Buy 0, e.g. covered by stock) needs no check.
  const todo = (r) => !r.bought && r.qtyToBuy > 0;
  rows.sort((a, c) => Number(todo(c)) - Number(todo(a))); // stable: still to buy first
  return { ...base, ready: true, rows, allBought: !rows.some(todo), deadlines: b.deadlines, requests: reqs };
}

router.get('/shopping', async (req, res) => {
  try { const v = await shoppingView(pool); delete v.deadlines; delete v.requests; res.json(v); } catch (e) { fail(res, e, 'GET /api/store-supply/shopping'); }
});

router.put('/shopping/use-stock', async (req, res) => {
  try {
    const s = await SS.getSettings();
    await SS.saveSettings(pool, { ...s, useStock: !!(req.body && req.body.useStock) });
    const v = await shoppingView(pool); delete v.deadlines; delete v.requests; res.json(v);
  } catch (e) { fail(res, e, 'PUT /api/store-supply/shopping/use-stock'); }
});

async function shoppingRow(itemId) {
  const v = await shoppingView(pool);
  if (!v.ready) return { error: [409, 'The Shopping List is not ready.'] };
  const row = v.rows.find(r => r.itemId === Number(itemId));
  if (!row) return { error: [404, 'That item is not on the Shopping List.'] };
  return { row };
}

router.patch('/shopping/:itemId', async (req, res) => {
  try {
    const { row, error } = await shoppingRow(req.params.itemId);
    if (error) return res.status(error[0]).json({ error: error[1] });
    if (row.bought) return res.status(409).json({ error: 'Already bought — undo it first.' });
    const n = Number(req.body && req.body.qty);
    if (!Number.isInteger(n) || n < 0) return res.status(400).json({ error: 'Qty must be a whole number of 0 or more.' });
    await pool.query(
      `INSERT INTO supply_shopping (item_id, buy_qty, base_requested, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (item_id) DO UPDATE SET buy_qty = EXCLUDED.buy_qty, base_requested = EXCLUDED.base_requested, updated_at = NOW()`,
      [row.itemId, n, row.requested]
    );
    const v = await shoppingView(pool); delete v.deadlines; delete v.requests; res.json(v);
  } catch (e) { fail(res, e, 'PATCH /api/store-supply/shopping/:itemId'); }
});

router.post('/shopping/:itemId/bought', async (req, res) => {
  try {
    const { row, error } = await shoppingRow(req.params.itemId);
    if (error) return res.status(error[0]).json({ error: error[1] });
    const bought = !!(req.body && req.body.bought);
    await pool.query(
      `INSERT INTO supply_shopping (item_id, bought, bought_qty, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (item_id) DO UPDATE SET bought = EXCLUDED.bought, bought_qty = EXCLUDED.bought_qty, updated_at = NOW()`,
      [row.itemId, bought, bought ? row.qtyToBuy : null]
    );
    const v = await shoppingView(pool); delete v.deadlines; delete v.requests; res.json(v);
  } catch (e) { fail(res, e, 'POST /api/store-supply/shopping/:itemId/bought'); }
});

// Everything bought → inventory += bought qty, the batch is finished (its
// approved requests become Store Supply tasks — step 3), the list is cleared.
// { all: true } (Finish Shopping button, top-right of the list, 2026-11-23,
// Hera): every item not checked yet is first marked bought with its current
// Qty to Buy, then the same finish runs. Without it (the confirm after the
// last check) every item must already be checked.
router.post('/shopping/finish', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('store_supply_cycle'))");
    const v = await shoppingView(client);
    if (!v.ready) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'The Shopping List is not ready.' }); }
    const all = !!(req.body && req.body.all);
    if (!all && !v.allBought) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Check every item as bought first.' }); }
    for (const r of v.rows) {
      if ((r.bought || all) && r.qtyToBuy > 0) await client.query('UPDATE supply_items SET inventory_qty = inventory_qty + $2, updated_at = NOW() WHERE id = $1', [r.itemId, r.qtyToBuy]);
    }
    await SS.refreshItemStatus(client, v.rows.map(r => r.itemId));
    await client.query('UPDATE supply_deadlines SET finished_at = NOW() WHERE deadline = ANY($1::date[])', [v.deadlines]);
    await client.query('DELETE FROM supply_shopping');
    // Step 3: the batch's approved requests → Store Supply tasks (Schedule › Unscheduled).
    await SS.ensureSupplyTasks(client);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    fail(res, e, 'POST /api/store-supply/shopping/finish');
  } finally { client.release(); }
});

// ── Print List (2026-11-23, Hera) ───────────────────────────────────────────
// GET /shopping/print → one PDF, Letter, read by people with weak eyesight
// (large type, roomy rows):
//   Part 1 — "Shopping List": Item | Qty, three Item / Qty groups side by
//     side, filled column by column. Qty = Qty to Buy (same as the list; 0
//     included). Supply Management order.
//   Part 2 — Item × Location table, drawn turned 90° clockwise on a portrait
//     page so nobody has to pick the paper direction when printing. A cell
//     is empty when that location didn't ask for the item. Locations that
//     asked for nothing are left out. All locations fit on one page width
//     (columns and type get narrower when there are many); items continue
//     on the next page.
const PDF_PAGE = { w: 612, h: 792 }; // Letter, points
const PDF_LINE = '#8a8a8a';

function pdfShoppingPart(doc, rows) {
  const M = 36;
  const GAP = 18;
  const groupW = (PDF_PAGE.w - 2 * M - 2 * GAP) / 3;
  const qtyW = 50;
  const nameW = groupW - qtyW;
  const PAD = 9;
  const FONT = 14;
  const MIN_H = 30;
  const rowH = (name) => {
    doc.font('Helvetica-Bold').fontSize(FONT);
    return Math.max(MIN_H, Math.ceil(doc.heightOfString(name || ' ', { width: nameW - 2 * PAD, lineGap: 2 })) + 2 * PAD);
  };

  let page = 0;
  let group = 0;
  let top = 0;
  let headTop = 0;
  let y = 0;
  const startPage = () => {
    if (page > 0) doc.addPage();
    page += 1;
    let t = M;
    if (page === 1) {
      doc.font('Helvetica-Bold').fontSize(28).fillColor('#000')
        .text('Shopping List', M, t, { width: PDF_PAGE.w - 2 * M, align: 'center', lineBreak: false });
      t += 46;
    }
    headTop = t;
    top = t + 24;
    group = 0;
    y = top;
    drawHead();
  };
  // Item / Qty header above a group (only groups that get rows)
  const drawHead = () => {
    const x = M + group * (groupW + GAP);
    doc.font('Helvetica').fontSize(14).fillColor('#6d7175');
    doc.text('Item', x + PAD, headTop, { width: nameW - 2 * PAD, lineBreak: false });
    doc.text('Qty', x + nameW, headTop, { width: qtyW, align: 'center', lineBreak: false });
  };
  const drawRow = (r, h) => {
    const x = M + group * (groupW + GAP);
    doc.lineWidth(0.8).strokeColor(PDF_LINE);
    doc.rect(x, y, groupW, h).stroke();
    doc.moveTo(x + nameW, y).lineTo(x + nameW, y + h).stroke();
    doc.font('Helvetica-Bold').fontSize(FONT).fillColor('#000');
    const nameH = doc.heightOfString(r.name || ' ', { width: nameW - 2 * PAD, lineGap: 2 });
    doc.text(r.name || '', x + PAD, y + (h - nameH) / 2, { width: nameW - 2 * PAD, lineGap: 2 });
    doc.text(String(r.qtyToBuy), x + nameW, y + (h - FONT) / 2 + 1, { width: qtyW, align: 'center', lineBreak: false });
  };

  startPage();
  for (const r of rows) {
    const h = rowH(r.name);
    if (y + h > PDF_PAGE.h - M) {
      group += 1;
      y = top;
      if (group > 2) startPage(); else drawHead();
    }
    drawRow(r, h);
    y += h;
  }
}

function pdfLocationPart(doc, rows, locs, qtyOf) {
  // Drawn in a landscape frame (W × H), then turned 90° clockwise onto the
  // portrait page: landscape (X, Y) → portrait (612 − Y, X).
  const W = PDF_PAGE.h;
  const H = PDF_PAGE.w;
  const M = 30;
  const PAD = 8;
  const n = locs.length;
  const avail = W - 2 * M;
  const nameW = n > 12 ? 160 : 200;
  const locW = Math.min(64, (avail - nameW) / n);
  const tableW = nameW + locW * n;
  // Bold 14 pt when it fits; narrower columns get smaller type (min 7).
  doc.font('Helvetica-Bold');
  let locFont = 14;
  const widest = (size) => { doc.fontSize(size); return Math.max(...locs.map(l => doc.widthOfString(l)), doc.widthOfString('999')); };
  while (locFont > 7 && widest(locFont) > locW - 4) locFont -= 0.5;
  const NAME_FONT = 14;
  const HEAD_H = 34;
  const MIN_H = 30;

  const rowH = (name) => {
    doc.font('Helvetica-Bold').fontSize(NAME_FONT);
    return Math.max(MIN_H, Math.ceil(doc.heightOfString(name || ' ', { width: nameW - 2 * PAD, lineGap: 2 })) + 2 * PAD);
  };
  const cellText = (txt, x, y, w, h, size) => {
    doc.font('Helvetica-Bold').fontSize(size).fillColor('#000');
    doc.text(txt, x, y + (h - size) / 2 + 1, { width: w, align: 'center', lineBreak: false });
  };

  let y = 0;
  const startPage = () => {
    doc.addPage();
    doc.save();
    doc.transform(0, 1, -1, 0, PDF_PAGE.w, 0);
    y = M;
    doc.lineWidth(0.8).strokeColor(PDF_LINE);
    doc.rect(M + nameW, y, locW * n, HEAD_H).stroke();
    locs.forEach((l, i) => {
      const x = M + nameW + i * locW;
      if (i > 0) doc.moveTo(x, y).lineTo(x, y + HEAD_H).stroke();
      cellText(l, x, y, locW, HEAD_H, locFont);
    });
    y += HEAD_H;
  };
  const endPage = () => doc.restore();

  startPage();
  for (const r of rows) {
    const h = rowH(r.name);
    if (y + h > H - M) { endPage(); startPage(); }
    doc.lineWidth(0.8).strokeColor(PDF_LINE);
    doc.rect(M, y, tableW, h).stroke();
    for (let i = 0; i <= n - 1; i += 1) {
      const x = M + nameW + i * locW;
      doc.moveTo(x, y).lineTo(x, y + h).stroke();
    }
    doc.font('Helvetica-Bold').fontSize(NAME_FONT).fillColor('#000');
    const nameH = doc.heightOfString(r.name || ' ', { width: nameW - 2 * PAD, lineGap: 2 });
    doc.text(r.name || '', M + PAD, y + (h - nameH) / 2, { width: nameW - 2 * PAD, lineGap: 2 });
    locs.forEach((l, i) => {
      const q = qtyOf(r.itemId, l);
      if (q > 0) cellText(String(q), M + nameW + i * locW, y, locW, h, Math.min(NAME_FONT, Math.max(locFont, 10)));
    });
    y += h;
  }
  endPage();
}

router.get('/shopping/print', async (req, res) => {
  try {
    const v = await shoppingView(pool);
    if (!v.ready) return res.status(409).json({ error: 'The Shopping List is not ready.' });
    const rows = [...v.rows].sort((a, b) => a.pos - b.pos);

    // qty per item per location (effective qty; a location may appear in
    // more than one merged deadline → summed)
    const byItemLoc = new Map();
    for (const r of v.requests || []) {
      for (const l of r.lines) {
        const q = l.approvedQty != null ? l.approvedQty : l.qty;
        if (l.itemId == null || !(q > 0)) continue;
        const k = `${l.itemId}|${r.location}`;
        byItemLoc.set(k, (byItemLoc.get(k) || 0) + q);
      }
    }
    const onList = new Set(rows.map(r => r.itemId));
    const usedLocs = new Set();
    for (const k of byItemLoc.keys()) {
      const [itemId, loc] = k.split('|');
      if (onList.has(Number(itemId))) usedLocs.add(loc);
    }
    // canonical location order (Purchasing › Settings › Locations › Order)
    let order = [];
    try { order = (await require('./shopify').getActiveLocationMap()).map(l => l.name); } catch (e) { console.error('print: location order failed:', e.message); }
    const idx = new Map(order.map((n, i) => [n, i]));
    const locs = [...usedLocs].sort((a, b) => {
      const ia = idx.has(a) ? idx.get(a) : Number.MAX_SAFE_INTEGER;
      const ib = idx.has(b) ? idx.get(b) : Number.MAX_SAFE_INTEGER;
      return ia !== ib ? ia - ib : a.localeCompare(b);
    });

    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ size: 'LETTER', margin: 0, autoFirstPage: true, info: { Title: 'Shopping List' } });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="Shopping-List_${v.to || 'list'}.pdf"`);
    doc.pipe(res);
    pdfShoppingPart(doc, rows);
    if (locs.length && rows.length) pdfLocationPart(doc, rows, locs, (itemId, loc) => byItemLoc.get(`${itemId}|${loc}`) || 0);
    doc.end();
  } catch (e) {
    if (res.headersSent) { console.error('GET /api/store-supply/shopping/print error:', e); res.end(); return; }
    fail(res, e, 'GET /api/store-supply/shopping/print');
  }
});

// ── Store (MA) ──────────────────────────────────────────────────────────────

function storeLocation(req) {
  const loc = text((req.query && req.query.location) || (req.body && req.body.location), 40);
  return loc && loc !== HQ ? loc : null;
}

// The store's page (2026-12-03, Hera — the store submits by hand):
//   request   = its Request area (supply_store_drafts, not submitted yet;
//               kept across deadlines), with the items' live name / pack size;
//   submitted = what it submitted for the current deadline (the
//               supply_requests row; read-only).
// Max applies per cycle: an item's `max` (left list and Request area) is
// what is still allowed = Max − already submitted this cycle; quantities
// above it (a lowered Max, or a new submit) are cut back and flagged
// `capped`. Items that stopped being Available leave the Request area.
async function storeView(location) {
  const s = await SS.getSettings();
  // Stores don't see Archived items; Out of Stock ones go to the bottom of
  // their group (2026-11-10, Hera).
  const groups = (await loadGroups()).map(g => ({
    ...g,
    items: [...g.items.filter(i => i.status === 'available'), ...g.items.filter(i => i.status === 'out_of_stock')],
  }));
  const lastRes = await pool.query(
    `SELECT submitted_at, auto_submitted FROM supply_requests
      WHERE location = $1 AND submitted_at IS NOT NULL ORDER BY submitted_at DESC LIMIT 1`,
    [location]
  );
  const last = lastRes.rows[0] ? { at: lastRes.rows[0].submitted_at, auto: lastRes.rows[0].auto_submitted } : null;
  if (!s.current) return { setUp: false, groups, lastSubmission: last };
  // Submitted this cycle
  const reqRes = await pool.query(
    `SELECT * FROM supply_requests WHERE location = $1 AND deadline = $2::date AND status IN ('submitted', 'approved')`,
    [location, s.current]
  );
  const r = reqRes.rows[0] || null;
  const submittedLines = r ? (await pool.query(
    `SELECT l.item_id, l.item_name, l.pack_size, l.qty FROM supply_request_lines l
      WHERE l.request_id = $1 ORDER BY l.sort_order, l.id`, [r.id]
  )).rows.map(x => ({ itemId: x.item_id, name: x.item_name, packSize: x.pack_size || '', qty: x.qty })) : [];
  const usedBy = new Map();
  submittedLines.forEach(l => { if (l.itemId != null) usedBy.set(l.itemId, (usedBy.get(l.itemId) || 0) + l.qty); });
  const left = (item) => (item.max ? Math.max(0, item.max - (usedBy.get(item.id) || 0)) : null);
  groups.forEach(g => g.items.forEach(i => { i.maxTotal = i.max; i.max = left(i); i.submitted = usedBy.get(i.id) || 0; }));
  // Request area (not submitted yet)
  const d = await pool.query(
    `SELECT d.id, d.item_id, d.qty, i.name, i.pack_size, i.max_qty, i.status
       FROM supply_store_drafts d JOIN supply_items i ON i.id = d.item_id
      WHERE d.location = $1 ORDER BY d.sort_order, d.id`,
    [location]
  );
  const lines = [];
  for (const x of d.rows) {
    const max = x.max_qty ? Math.max(0, x.max_qty - (usedBy.get(x.item_id) || 0)) : null;
    if (x.status !== 'available' || max === 0) {
      await pool.query('DELETE FROM supply_store_drafts WHERE id = $1', [x.id]);
      continue;
    }
    let qty = x.qty;
    let capped = false;
    if (max != null && qty > max) {
      qty = max; capped = true;
      await pool.query('UPDATE supply_store_drafts SET qty = $2 WHERE id = $1', [x.id, qty]);
    }
    lines.push({ itemId: x.item_id, name: x.name, packSize: x.pack_size || '', max, qty, capped });
  }
  return {
    setUp: true, today: SS.torontoToday(), deadline: s.current, groups, lastSubmission: last,
    request: { status: 'draft', lines },
    submitted: r ? { status: r.status, submittedAt: r.submitted_at, lines: submittedLines } : { status: 'none', lines: [] },
  };
}

router.get('/store', async (req, res) => {
  try {
    const location = storeLocation(req);
    if (!location) return res.status(400).json({ error: 'location required' });
    res.json(await storeView(location));
  } catch (e) { fail(res, e, 'GET /api/store-supply/store'); }
});

// Save the Request area (whole list). Lines: Available items only, qty a
// whole number ≥ 1, cut back to what the item's Max still allows this cycle.
async function saveDraft(client, location, linesIn) {
  const s = await SS.getSettings(client);
  if (!s.current) return { status: 400, error: 'Store Supply is not open yet.' };
  const ids = [...new Set((Array.isArray(linesIn) ? linesIn : []).map(l => posInt(l && l.itemId)).filter(Boolean))];
  // only Available items can be requested (2026-11-10)
  const items = ids.length ? (await client.query(`SELECT id, name, pack_size, max_qty FROM supply_items WHERE id = ANY($1) AND status = 'available'`, [ids])).rows : [];
  const byId = new Map(items.map(i => [i.id, i]));
  const used = new Map((await client.query(
    `SELECT l.item_id, SUM(l.qty)::int AS q FROM supply_requests r JOIN supply_request_lines l ON l.request_id = r.id
      WHERE r.location = $1 AND r.deadline = $2::date AND r.status IN ('submitted', 'approved') AND l.item_id IS NOT NULL
      GROUP BY l.item_id`, [location, s.current]
  )).rows.map(x => [x.item_id, x.q]));
  const lines = [];
  for (const l of (Array.isArray(linesIn) ? linesIn : [])) {
    const it = byId.get(posInt(l && l.itemId));
    if (!it || lines.some(x => x.item.id === it.id)) continue;
    let qty = posInt(l.qty);
    if (!qty) continue;
    if (it.max_qty) {
      const allowed = Math.max(0, it.max_qty - (used.get(it.id) || 0));
      if (allowed === 0) continue;
      if (qty > allowed) qty = allowed;
    }
    lines.push({ item: it, qty });
  }
  await client.query('DELETE FROM supply_store_drafts WHERE location = $1', [location]);
  for (let k = 0; k < lines.length; k += 1) {
    await client.query(
      'INSERT INTO supply_store_drafts (location, item_id, qty, sort_order) VALUES ($1, $2, $3, $4)',
      [location, lines[k].item.id, lines[k].qty, k]
    );
  }
  return { lines, current: s.current };
}

// Submit (2026-12-03, Hera): the Request area's items are added to the
// store's request for the current deadline (created on the first Submit) and
// the Request area is emptied. An item already submitted this cycle gets its
// qty added to that line (and to WH's changed qty, if any). A request WH
// had already approved goes back to not approved, so WH reviews the new
// items. Submitted items can't be changed by the store.
async function submitDraft(client, location, linesIn) {
  const saved = await saveDraft(client, location, linesIn);
  if (saved.error) return saved;
  if (!saved.lines.length) return { status: 400, error: 'Add at least one item first.' };
  const ex = await client.query(
    'SELECT * FROM supply_requests WHERE location = $1 AND deadline = $2::date FOR UPDATE', [location, saved.current]
  );
  let id;
  if (ex.rows[0]) {
    id = ex.rows[0].id;
  } else {
    id = (await client.query(
      `INSERT INTO supply_requests (location, deadline, status) VALUES ($1, $2::date, 'submitted') RETURNING id`, [location, saved.current]
    )).rows[0].id;
  }
  const existing = new Map((await client.query(
    'SELECT id, item_id FROM supply_request_lines WHERE request_id = $1 AND item_id IS NOT NULL', [id]
  )).rows.map(x => [x.item_id, x.id]));
  let order = (await client.query('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM supply_request_lines WHERE request_id = $1', [id])).rows[0].n;
  for (const { item, qty } of saved.lines) {
    const lineId = existing.get(item.id);
    if (lineId) {
      await client.query(
        `UPDATE supply_request_lines SET qty = qty + $2, approved_qty = CASE WHEN approved_qty IS NULL THEN NULL ELSE approved_qty + $2 END WHERE id = $1`,
        [lineId, qty]
      );
    } else {
      await client.query(
        `INSERT INTO supply_request_lines (request_id, item_id, item_name, pack_size, qty, sort_order) VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, item.id, item.name, item.pack_size, qty, order]
      );
      order += 1;
    }
  }
  await client.query(
    `UPDATE supply_requests SET status = 'submitted', submitted_at = NOW(), auto_submitted = FALSE, approved_at = NULL, updated_at = NOW() WHERE id = $1`,
    [id]
  );
  await client.query('DELETE FROM supply_store_drafts WHERE location = $1', [location]);
  return null;
}

for (const [path, submit] of [['/store/draft', false], ['/store/submit', true]]) {
  router[submit ? 'post' : 'put'](path, async (req, res) => {
    const location = storeLocation(req);
    if (!location) return res.status(400).json({ error: 'location required' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('store_supply_cycle'))"); // not while a cycle closes
      const r = submit
        ? await submitDraft(client, location, req.body && req.body.lines)
        : await saveDraft(client, location, req.body && req.body.lines);
      const err = r && r.error ? r : null;
      if (err) { await client.query('ROLLBACK'); return res.status(err.status).json({ error: err.error }); }
      await client.query('COMMIT');
      res.json(await storeView(location));
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      fail(res, e, `${submit ? 'POST' : 'PUT'} /api/store-supply${path}`);
    } finally { client.release(); }
  });
}

SS.startCycleJob();

module.exports = router;
