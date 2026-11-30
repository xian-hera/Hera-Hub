const express = require('express');
const router = express.Router();
const { pool } = require('../database/init');

// Manager History — a frozen record of manager actions (Weekly Inventory
// Count submit, PO Receiving submit, Transfer received/sent), kept for 15
// days per location so a manager can look back at what they submitted after
// it leaves the live counting-task/PO-receiving/transfer list. See
// server/database/init.js's manager_history migration comment for the full
// rationale. This file only reads/deletes the table; every INSERT happens at
// the point of the manager's actual action, in tasks.js/poInvoices.js/
// transfers.js — see insertManagerHistory below, exported for those files to
// call.

const RETENTION_DAYS = 15;
// Weekly Inventory Count (kind 'task') is kept 30 days since 2026-10-28
// (Hera); PO / transfer history stays at RETENTION_DAYS.
const RETENTION_DAYS_BY_KIND = { task: 30 };

// Writes one frozen history row. Callers wrap this in try/catch and only log
// on failure (never let a history-recording problem block the real action —
// same "secondary bookkeeping shouldn't break the primary flow" precedent as
// po_supplier_skus' write-back in poInvoices.js's commitInvoice).
async function insertManagerHistory({ kind, location, ref_no, label, summary, detail }) {
  await pool.query(
    `INSERT INTO manager_history (kind, location, ref_no, label, summary, detail)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [kind, location, ref_no || null, label, JSON.stringify(summary || {}), JSON.stringify(detail || {})]
  );
}

// One History row per task (2026-09-24, Hera): Weekly Inventory Count keeps
// a single entry per task that always follows the task's latest state —
// re-submitted after "Send Back to Store", buyer commit, etc. Updates the
// newest existing row for (kind, location, ref_no) and drops any older
// duplicates; inserts when there is none. bumpCreatedAt moves the row's
// date (and its 15-day retention clock) to now — used on manager submits,
// not on buyer-side updates.
async function upsertManagerHistory({ kind, location, ref_no, label, summary, detail, bumpCreatedAt = false }) {
  const existing = await pool.query(
    `SELECT id FROM manager_history WHERE kind = $1 AND location = $2 AND ref_no = $3 ORDER BY created_at DESC, id DESC`,
    [kind, location, ref_no]
  );
  if (existing.rows.length === 0) {
    await insertManagerHistory({ kind, location, ref_no, label, summary, detail });
    return;
  }
  const keepId = existing.rows[0].id;
  await pool.query(
    `UPDATE manager_history
        SET label = $2, summary = $3, detail = $4${bumpCreatedAt ? ', created_at = NOW()' : ''}
      WHERE id = $1`,
    [keepId, label, JSON.stringify(summary || {}), JSON.stringify(detail || {})]
  );
  const extra = existing.rows.slice(1).map(r => r.id);
  if (extra.length) await pool.query('DELETE FROM manager_history WHERE id = ANY($1)', [extra]);
}

// PO notes in Store › PO Receiving › History (2026-11-30, Hera): the
// history snapshot keeps the PO's notes — Purchasing's (buyer_note), the
// store's (manager_note) and each line item's (items[].line_note) — so the
// store still sees them after the PO itself is gone. Copies the invoice's
// CURRENT notes into every history row of that invoice; called after each
// note change (poInvoices.js) and for rows written before this change
// (detail.notes_synced missing). A deleted invoice leaves the snapshot as it
// is. Never throws (history is secondary bookkeeping).
const PO_NOTE_FIELDS = ['manager_note', 'manager_note_at', 'buyer_note', 'buyer_note_at'];
async function syncPoHistoryNotes(invoiceId) {
  try {
    const h = await pool.query(
      `SELECT id, detail FROM manager_history WHERE kind = 'po_invoice' AND (detail->>'invoice_id') = $1::text`,
      [String(invoiceId)]
    );
    if (h.rows.length === 0) return;
    const inv = await pool.query(
      `SELECT ${PO_NOTE_FIELDS.join(', ')} FROM po_invoices WHERE id = $1`,
      [invoiceId]
    );
    if (inv.rows.length === 0) return;
    const it = await pool.query(
      'SELECT id, line_note, line_note_at FROM po_invoice_items WHERE invoice_id = $1',
      [invoiceId]
    );
    const byId = new Map(it.rows.map(r => [String(r.id), r]));
    for (const row of h.rows) {
      const d = row.detail || {};
      const items = (Array.isArray(d.items) ? d.items : []).map(x => {
        const r = byId.get(String(x.id));
        return r ? { ...x, line_note: r.line_note, line_note_at: r.line_note_at } : x;
      });
      const next = { ...d, ...inv.rows[0], items, notes_synced: true };
      await pool.query('UPDATE manager_history SET detail = $2 WHERE id = $1', [row.id, JSON.stringify(next)]);
    }
  } catch (e) {
    console.error(`Failed to sync PO notes into manager history for invoice ${invoiceId}:`, e.message);
  }
}

// Rows written before 2026-11-30 have no PO notes yet — fill them in once
// (only invoices that still exist; see syncPoHistoryNotes).
async function backfillPoHistoryNotes(location) {
  try {
    const r = await pool.query(
      `SELECT DISTINCT detail->>'invoice_id' AS invoice_id FROM manager_history
        WHERE kind = 'po_invoice' AND location = $1
          AND NOT (detail ? 'notes_synced') AND (detail->>'invoice_id') IS NOT NULL`,
      [location]
    );
    for (const { invoice_id } of r.rows) {
      const id = parseInt(invoice_id, 10);
      if (Number.isFinite(id)) await syncPoHistoryNotes(id);
    }
  } catch (e) {
    console.error('Failed to backfill PO notes into manager history:', e.message);
  }
}

// Lazy cleanup (no cron job) — run on every list read, same pattern box_pos'
// 90-day retention (boxPo.js) and po_invoices' 200-row retention use.
async function pruneExpired() {
  const longKinds = Object.keys(RETENTION_DAYS_BY_KIND);
  for (const kind of longKinds) {
    await pool.query(
      `DELETE FROM manager_history WHERE kind = $1 AND created_at < NOW() - make_interval(days => $2::int)`,
      [kind, RETENTION_DAYS_BY_KIND[kind]]
    );
  }
  await pool.query(
    `DELETE FROM manager_history WHERE NOT (kind = ANY($1)) AND created_at < NOW() - INTERVAL '${RETENTION_DAYS} days'`,
    [longKinds]
  );
}

// GET /api/manager-history?kind=task&location=MTL01 — list rows for one
// History section (list-row fields only: ref_no/label/summary/created_at).
router.get('/', async (req, res) => {
  try {
    const { kind, location } = req.query;
    if (!kind || !location) return res.status(400).json({ error: 'kind and location are required' });
    await pruneExpired();
    if (kind === 'po_invoice') await backfillPoHistoryNotes(location); // PO notes (2026-11-30)
    // Transfer rows (2026-10-22, Hera): also the transfer's Shopify number,
    // tags and CURRENT status (Store › Transfers › History shows them; the
    // Hub-internal transfer_no in ref_no is never shown). Matched by
    // transfer_no; a transfer deleted since keeps only what the snapshot has.
    const isTransfer = String(kind).startsWith('transfer_');
    const result = await pool.query(
      isTransfer
        // tags / source fall back to the snapshot when the transfer was
        // deleted since; transfer_gone = it no longer exists (2026-11-09).
        ? `SELECT h.id, h.ref_no, h.label, h.summary, h.created_at, h.label_at,
                  t.id AS transfer_id, t.status_changed_at AS transfer_status_at, COALESCE(t.shopify_transfer_name, h.detail->>'shopify_transfer_name') AS shopify_transfer_name,
                  t.status AS transfer_status, t.on_hold AS transfer_on_hold,
                  COALESCE(t.tags, ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(h.detail->'tags') = 'array' THEN h.detail->'tags' ELSE '[]'::jsonb END))) AS transfer_tags,
                  COALESCE(t.source, h.detail->>'source', 'hub') AS transfer_source,
                  (t.id IS NULL) AS transfer_gone
           FROM manager_history h
           LEFT JOIN transfers t ON t.transfer_no = h.ref_no
           WHERE h.kind = $1 AND h.location = $2
           ORDER BY h.created_at DESC`
        : `SELECT id, ref_no, label, summary, created_at, label_at
           FROM manager_history
           WHERE kind = $1 AND location = $2
           ORDER BY created_at DESC`,
      [kind, location]
    );
    // label_at / transfer_status_at (2026-11-09, Hera): when the row got its
    // current label / the transfer its current status — see
    // database/statusTimes.js.
    // Rows written before 2026-10-28 still say 'Waiting for buyer review' —
    // shown as 'Submitted' now (Hera).
    res.json(result.rows.map(r => (r.label === 'Waiting for buyer review' ? { ...r, label: 'Submitted' } : r)));
  } catch (e) {
    console.error('GET /api/manager-history error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/manager-history/:id — full frozen snapshot (including `detail`)
// for one History detail page. `kind` comes back on the row too, so a
// detail page that covers more than one kind (Transfer's Received vs Sent)
// can branch on it.
router.get('/:id', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT h.*, CASE WHEN h.kind LIKE 'transfer_%'
                    THEN COALESCE((SELECT t.shopify_transfer_name FROM transfers t WHERE t.transfer_no = h.ref_no LIMIT 1),
                                  h.detail->>'shopify_transfer_name') END AS shopify_transfer_name
       FROM manager_history h WHERE h.id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'History entry not found' });
    let row = result.rows[0];
    // PO notes (2026-11-30): a row written before then gets its notes now.
    if (row.kind === 'po_invoice' && row.detail && !row.detail.notes_synced && row.detail.invoice_id) {
      await syncPoHistoryNotes(row.detail.invoice_id);
      const again = await pool.query('SELECT detail FROM manager_history WHERE id = $1', [row.id]);
      if (again.rows[0]) row = { ...row, detail: again.rows[0].detail };
    }
    res.json(row.label === 'Waiting for buyer review' ? { ...row, label: 'Submitted' } : row); // see GET / above
  } catch (e) {
    console.error('GET /api/manager-history/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

module.exports = { router, insertManagerHistory, upsertManagerHistory, syncPoHistoryNotes };
