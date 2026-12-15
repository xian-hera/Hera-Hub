const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { pool } = require('../database/init');
const { activeFilter, searchQuote, gqlStringBody } = require('../shopify');
// Purchasing user groups (2026-10-09) — see routes/userGroups.js
const { getGroupFilter, arrayVisibleSql } = require('./userGroups');

// 90-day retention for archived invoices (item 10) — replaces the old
// 200-row HISTORY_LIMIT cap that commitInvoice() used to enforce inline.
// Same lazy-cleanup-on-read pattern as boxPo.js's PAST_RETENTION_DAYS /
// cleanupExpiredConfirmed(): no cron job, just a DELETE run at the top of
// the list endpoint that would otherwise show expired archived rows.
const ARCHIVED_RETENTION_DAYS = 90;

// A Shopify request that neither succeeds nor fails (stalled connection) used
// to hang forever — and with it the whole background commit, leaving the
// invoice stuck at "Committing n / N" with no error (PO-A380 incident,
// 2026-10-06). Every request now gives up after this long and is treated as
// retryable like a 5xx. Retrying a timed-out inventoryAdjustQuantities is
// safe: the retry re-sends the SAME variables, including the same
// @idempotent key, so Shopify returns the original result instead of
// applying the adjustment twice. (The underlying request isn't cancelled —
// we just stop waiting for it.)
const SHOPIFY_REQUEST_TIMEOUT_MS = 30 * 1000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Shopify request timed out after ${ms / 1000}s`);
      err.isTimeout = true;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function shopifyRequest(client, query, variables = null, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const call = variables ? client.request(query, { variables }) : client.request(query);
      return await withTimeout(call, SHOPIFY_REQUEST_TIMEOUT_MS);
    } catch (e) {
      const is429 = e?.response?.status === 429 || e?.message?.includes('hrottled');
      // Shopify's own transient server-side errors (502/503/504 — "Service
      // Unavailable", "Bad Gateway", "Gateway Timeout") — same idea as the
      // 429 retry above, since these are Shopify's servers hiccuping, not a
      // real problem with the request itself, and used to kill the whole
      // commit outright on the first one (see PO-A145 incident, 2026-09).
      // The @shopify/shopify-api client wraps these as
      // `Shopify internal error: { "networkStatusCode": 5xx, ... }` in
      // e.message rather than setting e.response.status reliably, so the
      // check matches on both.
      const status = e?.response?.status;
      const is5xx = (typeof status === 'number' && status >= 500 && status < 600)
        || /"networkStatusCode"\s*:\s*5\d\d/.test(e?.message || '')
        || /\b(Service Unavailable|Bad Gateway|Gateway Timeout)\b/i.test(e?.message || '');
      if ((is429 || is5xx || e?.isTimeout) && i < retries - 1) {
        await new Promise(r => setTimeout(r, (i + 1) * 1000));
        continue;
      }
      throw e;
    }
  }
}

// ─── Currency / discount / adjustment math ──────────────────────────────────

// PB qty (2026-10-20, Hera): "{integer} P" / "{integer} B", or null when the
// buyer left the number blank (or it is not a whole number).
function formatPbQty(mode, qty) {
  const q = String(qty == null ? '' : qty).trim();
  if (!/^\d+$/.test(q)) return null;
  return `${parseInt(q, 10)} ${String(mode).toUpperCase() === 'B' ? 'B' : 'P'}`;
}

// Ship to HQ switch (2026-10-22, Hera): only sent when a Purchasing ›
// Settings › Ship to HQ rule matched the supplier + location. false → the PO
// never enters WH › Receive Shipments; anything else → normal (NULL).
function shipToHqValue(v) {
  if (v === false || v === 'false') return false;
  if (v === true || v === 'true') return true;
  return null;
}

// Parses a discount cell such as "10%", "-2", "2", "" or null.
// Returns { isPercent, value } where value is the raw number (no sign flip applied).
function parseDiscountCell(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;
  const isPercent = str.endsWith('%');
  const numStr = isPercent ? str.slice(0, -1) : str;
  const value = parseFloat(numStr);
  if (isNaN(value)) return null;
  return { isPercent, value };
}

// Parses the "Add adjustment" amount field, which uses the same "%"-suffix
// convention as the CSV unit-discount column to distinguish amount vs percentage.
function parseAdjustmentInput(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const str = String(raw).trim();
  const isPercent = str.endsWith('%');
  const numStr = isPercent ? str.slice(0, -1) : str;
  const value = parseFloat(numStr);
  if (isNaN(value)) return null;
  return { type: isPercent ? 'percentage' : 'amount', value };
}

// Converts + discounts each row into { costBeforeAdjustment } (CAD), then
// applies the invoice-level adjustment (if any) across all rows to produce
// { effectiveCost } per row. `row.rawCost` must already be resolved (either
// the CSV's own cost cell, or the supplier's metafield-synced cost used as a
// fallback when the CSV cell was blank — see the resolution pass in POST
// /process) — this function only does currency conversion + discount +
// adjustment math, it doesn't know about the fallback. A row whose rawCost
// is null (no CSV cost AND no fallback available) carries null all the way
// through instead of producing NaN — POST /process flags such rows via
// has_missing_cost and commitInvoice() refuses to commit them.
function computeLineItems(rawRows, { currency, fxRate }, adjustment) {
  const fx = currency === 'USD' ? Number(fxRate) : 1;

  const withDiscount = rawRows.map(row => {
    if (row.rawCost === null) return { ...row, costBeforeAdjustment: null };
    // row.rawCost is the cost used for math — either the CSV cell or (when
    // that was blank) the Supplier cost metafield fallback. Both are always
    // in the supplier's own invoice currency, so fx applies uniformly here
    // regardless of which one it is (row.displayRawCost, carried through
    // separately, is what actually reflects "was there a real CSV value" —
    // see POST /process).
    const rawCost = Number(row.rawCost);
    let costCAD = rawCost * fx;
    const discount = parseDiscountCell(row.unitDiscount);
    let costBeforeAdjustment = costCAD;
    if (discount) {
      if (discount.isPercent) {
        costBeforeAdjustment = costCAD - costCAD * (discount.value / 100);
      } else {
        costBeforeAdjustment = costCAD - discount.value * fx;
      }
    }
    return { ...row, rawCost, costBeforeAdjustment };
  });

  if (!adjustment) {
    return withDiscount.map(r => ({ ...r, effectiveCost: r.costBeforeAdjustment }));
  }

  // Rows with no cost contribute 0 to the order subtotal and simply keep a
  // null effective cost — they don't participate in the adjustment spread.
  const orderSubtotal = withDiscount.reduce((sum, r) => sum + (r.costBeforeAdjustment ?? 0) * Number(r.quantity), 0);

  return withDiscount.map(r => {
    if (r.costBeforeAdjustment === null) return { ...r, effectiveCost: null };
    const lineTotal = r.costBeforeAdjustment * Number(r.quantity);
    let lineAdjustment;
    if (adjustment.type === 'amount') {
      // adjustment.value is entered in the supplier's own currency (Card 3's
      // "amount in USD" placeholder for a USD supplier) — convert to CAD via
      // fx before spreading it proportionally across the CAD line totals.
      // Percentage-type adjustments don't need this: a percentage of the CAD
      // subtotal is the same percentage regardless of currency.
      lineAdjustment = orderSubtotal > 0 ? adjustment.value * fx * (lineTotal / orderSubtotal) : 0;
    } else {
      lineAdjustment = lineTotal * (adjustment.value / 100);
    }
    const effectiveCost = Number(r.quantity) > 0 ? (lineTotal + lineAdjustment) / Number(r.quantity) : r.costBeforeAdjustment;
    return { ...r, effectiveCost };
  });
}

// Recomputes cost_before_adjustment/effective_cost for every current item on
// a not-yet-committed invoice, from whatever is currently stored in
// po_invoice_items — used by the inline quantity/cost edit, delete-lineitem,
// and add-item endpoints below instead of POST /process (which wipes and
// re-reads the CSV, discarding any manual edits). Also refreshes
// has_missing_cost / has_missing_sku / has_sku_collision so those flags stay
// accurate after an edit/delete/add rather than going stale.
async function recalculateInvoice(client, invoiceId) {
  const invRes = await client.query('SELECT * FROM po_invoices WHERE id = $1', [invoiceId]);
  const invoice = invRes.rows[0];
  if (!invoice) throw new Error('Invoice not found');
  const supplierRes = await client.query('SELECT * FROM po_suppliers WHERE id = $1', [invoice.supplier_id]);
  const supplier = supplierRes.rows[0];

  const itemsRes = await client.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC', [invoiceId]);
  const items = itemsRes.rows;

  const adjustment = invoice.adjustment_type
    ? { type: invoice.adjustment_type, value: Number(invoice.adjustment_value) }
    : null;

  // Same fallback convention as POST /process: raw_cost is the buyer-visible
  // "Invoice cost" (null if never set), supplier_cost_raw is the Supplier
  // cost metafield snapshot used for math when raw_cost is null.
  const rawRows = items.map(it => {
    const fallback = it.supplier_cost_raw !== null && it.supplier_cost_raw !== undefined ? Number(it.supplier_cost_raw) : null;
    const rawCost = it.raw_cost !== null && it.raw_cost !== undefined ? Number(it.raw_cost) : fallback;
    return { rawCost, unitDiscount: it.unit_discount_raw, quantity: it.quantity };
  });

  const computed = computeLineItems(rawRows, { currency: supplier.currency, fxRate: supplier.fx_rate }, adjustment);

  for (let i = 0; i < items.length; i++) {
    await client.query(
      `UPDATE po_invoice_items SET cost_before_adjustment = $1, effective_cost = $2 WHERE id = $3`,
      [computed[i].costBeforeAdjustment, computed[i].effectiveCost, items[i].id]
    );
  }

  const hasMissingCost = items.some(it => it.raw_cost === null && it.supplier_cost_raw === null);
  const hasMissingSku = items.some(it => it.is_missing);

  // SKU-collision heuristic: which items were originally resolved "via code"
  // (the ambiguous path) isn't persisted per row, so this approximates a
  // real collision as "the same SKU appears on two rows carrying two
  // different non-null codes" — a genuine code→SKU collision always looks
  // like this, while a shared-code product's siblings never do (they have
  // different SKUs by definition).
  const bySku = new Map();
  items.forEach(it => {
    if (!it.sku || !it.code) return;
    const codes = bySku.get(it.sku) || new Set();
    codes.add(it.code);
    bySku.set(it.sku, codes);
  });
  const hasCollision = [...bySku.values()].some(codes => codes.size > 1);

  await client.query(
    `UPDATE po_invoices SET has_missing_cost = $1, has_missing_sku = $2, has_sku_collision = $3, updated_at = NOW() WHERE id = $4`,
    [hasMissingCost, hasMissingSku, hasCollision, invoiceId]
  );
}

// Generates the next auto-assigned, canonical PO number: PO-A000, PO-A001,
// … PO-A999, PO-B000, … Assigned once, at the moment a pending invoice row
// is first created (POST /process with no invoiceId) — never reassigned on
// reprocess or commit. Mirrors generateTaskNo() in server/routes/tasks.js.
async function generatePoNumber(client) {
  const result = await client.query('SELECT last_number, last_letter FROM po_number_counter WHERE id = 1 FOR UPDATE');
  let { last_number, last_letter } = result.rows[0];

  last_number += 1;
  if (last_number > 999) {
    last_number = 0;
    last_letter = String.fromCharCode(last_letter.charCodeAt(0) + 1);
  }

  await client.query(
    'UPDATE po_number_counter SET last_number = $1, last_letter = $2 WHERE id = 1',
    [last_number, last_letter]
  );

  return `PO-${last_letter}${String(last_number).padStart(3, '0')}`;
}

// ─── Home page / history ─────────────────────────────────────────────────────
//
// (item 6: the PO Receiving home page's "recent 20 committed invoices" card
// and the "View all" full-history page are gone — the Commit Later/Purchase
// Order List page now shows every invoice, including committed/archived
// ones, so this GET /recent + GET /history pair has no remaining caller and
// was removed. BuyerPOReceivingHistory.js on the frontend is now an orphaned
// file — nothing routes to it any more, but it hasn't been deleted from disk
// here; same for its now-unused App.js route/import, already removed.)

// GET /api/po-invoices/check-number — kept only so any stale cached client
// build doesn't 404; invoice_number is a free-text reference now (can
// repeat), so there is nothing to check any more. See POST /process and the
// "PO number" auto-numbering it does instead.
router.get('/check-number', async (req, res) => {
  res.json({ available: true });
});

// ─── Processing (create or re-process a pending invoice) ────────────────────

// POST /api/po-invoices/process
// Body: {
//   invoiceId?: number,            // present when re-processing an existing pending invoice
//   invoiceNumber?: string,        // optional free-text reference, can repeat, can be blank
//   supplierId, location, adjustment: string|null,
//   rows: [{ code, sku, name, quantity, cost, unitDiscount }]
// }
// A row is skipped entirely (treated as if it doesn't exist) when quantity
// is blank/non-numeric, or when it has neither a code nor a SKU. Otherwise:
// a SKU given directly on the row resolves it with no lookup needed; a code
// with no SKU resolves through this supplier's saved code→SKU mapping
// (po_supplier_skus) same as before, and is flagged "missing" if that
// mapping doesn't have it. Either way, a blank CSV cost falls back to that
// supplier_skus row's metafield-synced cost (in the supplier's native
// currency, same convention as a CSV cost cell) — if neither is available,
// the item is flagged via has_missing_cost instead of writing a fabricated
// cost into Shopify's average-cost calculation at commit time.
router.post('/process', async (req, res) => {
  const client = await pool.connect();
  try {
    const { invoiceId, invoiceNumber, supplierId, location, invoiceDate, adjustment: adjustmentRaw, rows, pbMode, pbQty, shipToHq } = req.body;

    if (!supplierId || !location || !rows?.length) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const validRows = rows.filter(r => {
      const qty = parseFloat(r.quantity);
      if (isNaN(qty)) return false;
      return !!String(r.code || '').trim() || !!String(r.sku || '').trim();
    });
    if (validRows.length === 0) {
      return res.status(400).json({ error: 'No usable rows in this CSV — every row needs a quantity and at least a code or a SKU.' });
    }

    // A CSV is expected to be homogeneous: either every usable row carries a
    // SKU directly, or none of them do (resolving purely through this
    // supplier's code→SKU mapping instead). A mix of the two within one file
    // is treated as malformed input rather than guessed at row-by-row.
    const rowsWithSku = validRows.filter(r => !!String(r.sku || '').trim());
    const rowsWithoutSku = validRows.filter(r => !String(r.sku || '').trim());
    if (rowsWithSku.length > 0 && rowsWithoutSku.length > 0) {
      return res.status(400).json({
        error: 'processing failed: mixed SKU presence — some rows have a SKU, others do not. Every row in the CSV must either all have a SKU or all omit it.',
      });
    }

    // Duplicate unit code within this CSV, among rows that resolve purely by
    // code (no SKU given) → hard error: with no SKU to disambiguate, a
    // repeated code has no way to know which line it actually refers to.
    // A code repeated across rows that each carry their own SKU is fine and
    // expected (one code shared by several SKUs of the same product) — those
    // rows don't rely on the code→SKU lookup at all, so there's no ambiguity.
    // (codesForDupeCheck is also reused below for the code→SKU DB lookup,
    // regardless of which branch this file fell into.)
    const codesForDupeCheck = validRows.map(r => String(r.code || '').trim()).filter(Boolean);
    if (rowsWithoutSku.length === validRows.length) {
      const seen = new Set();
      const dupeCodes = new Set();
      for (const c of codesForDupeCheck) {
        if (seen.has(c)) dupeCodes.add(c);
        seen.add(c);
      }
      if (dupeCodes.size > 0) {
        return res.status(400).json({
          error: `Duplicate unit code(s) in CSV: ${Array.from(dupeCodes).join(', ')}. Please fix the CSV and re-upload.`,
        });
      }
    }

    const supplierRes = await pool.query('SELECT * FROM po_suppliers WHERE id = $1', [supplierId]);
    if (supplierRes.rows.length === 0) return res.status(404).json({ error: 'Supplier not found' });
    const supplier = supplierRes.rows[0];

    const locRes = await pool.query('SELECT shopify_location_id FROM location_map WHERE location_name = $1', [location]);
    if (locRes.rows.length === 0) return res.status(400).json({ error: 'Unknown location' });
    const shopifyLocationId = locRes.rows[0].shopify_location_id;

    // Look up both directions within this supplier's saved mapping: by code
    // (the existing path) and by SKU directly (for rows given as SKU, and as
    // a secondary lookup for the cost/name fallback).
    const codesToLookup = [...new Set(codesForDupeCheck)];
    const skusToLookup = [...new Set(validRows.map(r => String(r.sku || '').trim()).filter(Boolean))];

    const byCodeRes = codesToLookup.length > 0
      ? await pool.query(
          'SELECT code, sku, name, metafield_cost FROM po_supplier_skus WHERE supplier_id = $1 AND code = ANY($2)',
          [supplierId, codesToLookup]
        )
      : { rows: [] };
    const bySkuRes = skusToLookup.length > 0
      ? await pool.query(
          // DISTINCT ON: a supplier can have two codes mapping to the same
          // SKU (a collision) — pick one deterministically rather than error.
          'SELECT DISTINCT ON (sku) code, sku, name, metafield_cost FROM po_supplier_skus WHERE supplier_id = $1 AND sku = ANY($2) ORDER BY sku, updated_at DESC',
          [supplierId, skusToLookup]
        )
      : { rows: [] };
    // Grouped by code (not deduped to one row) since a code can now
    // legitimately map to more than one SKU — needed to detect the case
    // below where a code-only row can't be resolved unambiguously.
    const byCodeGroups = new Map();
    byCodeRes.rows.forEach(r => {
      const list = byCodeGroups.get(r.code) || [];
      list.push(r);
      byCodeGroups.set(r.code, list);
    });
    // Single-row-per-code convenience map, used only as a secondary
    // name/cost *hint* below (when a row is given directly as SKU) — not for
    // identity resolution, so picking one arbitrarily there is harmless.
    const supplierSkuByCode = new Map(byCodeRes.rows.map(r => [r.code, r]));
    const supplierSkuBySku = new Map(bySkuRes.rows.map(r => [r.sku, r]));

    // A row that gives a SKU directly is excluded outright when that SKU
    // isn't in THIS supplier's saved SKU database at all — it never becomes
    // a line item, and the buyer sees a red summary of what got excluded
    // instead. This only checks our own database (not Shopify) — a supplier
    // must run Update SKU to keep it fresh; a SKU that's since gone stale in
    // Shopify (deleted/rebarcoded there after being synced here) can still
    // slip through and fail later at commit, same as before this check.
    // Rows resolved purely by code (no SKU given) are NOT touched here —
    // those keep going through the existing code→SKU lookup below, which
    // already turns an unresolvable code into a visible, commit-blocking
    // "missing SKU" line item rather than silently dropping it. Only a row
    // that gives BOTH a SKU and a code, where the SKU isn't found, is
    // excluded here too — the code is not used as a fallback in that case.
    const excludedSkus = [];
    const keptRows = [];
    for (const row of validRows) {
      const skuGiven = String(row.sku || '').trim();
      if (skuGiven && !supplierSkuBySku.has(skuGiven)) {
        excludedSkus.push(skuGiven);
        continue;
      }
      keptRows.push(row);
    }
    if (keptRows.length === 0) {
      return res.status(400).json({ error: 'Excluded all SKUs: not found in supplier database' });
    }

    const fx = supplier.currency === 'USD' ? Number(supplier.fx_rate) : 1;

    const resolved = keptRows.map(row => {
      const skuGiven = String(row.sku || '').trim();
      const codeGiven = String(row.code || '').trim();
      let sku, isMissing, supplierRow, viaCode;

      if (skuGiven) {
        sku = skuGiven;
        isMissing = false;
        viaCode = false;
        supplierRow = supplierSkuBySku.get(skuGiven) || (codeGiven ? supplierSkuByCode.get(codeGiven) : null);
      } else {
        // A code-only row can only be resolved when this code maps to
        // exactly one SKU for this supplier. If it maps to more than one
        // (a shared-code product), there's no way to tell which SKU this
        // row means — treat it the same as "missing" rather than silently
        // guessing one.
        const codeMatches = byCodeGroups.get(codeGiven) || [];
        supplierRow = codeMatches.length === 1 ? codeMatches[0] : null;
        sku = supplierRow?.sku || null;
        isMissing = !sku;
        viaCode = true;
      }

      // The Supplier cost metafield is buyer-entered in the SAME currency as
      // this supplier's invoices (CAD for a CAD supplier, USD for a USD
      // supplier) — so when it's used as a cost fallback it goes through the
      // exact same fx math as a real CSV cost cell.
      //
      // Two different values are tracked here on purpose:
      //  - displayRawCost: the literal CSV cost cell, or null if it was
      //    blank. This is what the "Invoice cost" column shows, and it's the
      //    gate for cost-comparison highlighting (see GET responses below) —
      //    a row with no real invoice cost is never compared/highlighted,
      //    even though it may still have a usable cost for Shopify via the
      //    fallback.
      //  - rawCost (returned below, consumed by computeLineItems): the CSV
      //    cell if present, else the metafield fallback — used for the
      //    actual fx/discount/adjustment math so inventory + cost can still
      //    be committed for a row with no CSV cost at all.
      const displayRawCostParsed = parseFloat(row.cost);
      const displayRawCost = isNaN(displayRawCostParsed) ? null : displayRawCostParsed;

      let rawCost = displayRawCost;
      if (rawCost === null) {
        const fallback = supplierRow?.metafield_cost;
        rawCost = (fallback !== null && fallback !== undefined) ? Number(fallback) : null;
      }
      const costMissing = rawCost === null;

      const supplierCostRaw = (supplierRow?.metafield_cost !== null && supplierRow?.metafield_cost !== undefined)
        ? Number(supplierRow.metafield_cost)
        : null;

      return {
        code: codeGiven || null,
        sku,
        viaCode,
        name: row.name,
        quantity: row.quantity,
        unitDiscount: row.unitDiscount,
        rawCost,
        displayRawCost,
        costMissing,
        isMissing,
        supplierCostRaw,
        fallbackName: supplierRow?.name || null,
      };
    });

    const adjustment = parseAdjustmentInput(adjustmentRaw);
    const computed = computeLineItems(resolved, { currency: supplier.currency, fxRate: supplier.fx_rate }, adjustment);

    // SKU collision: two different codes (within this invoice) resolving to
    // the same SKU via the code→SKU mapping. Rows given directly as SKU
    // don't participate — there's no mapping ambiguity to flag for them.
    const skuToCodes = new Map();
    computed.forEach(r => {
      if (r.viaCode && r.sku && !r.isMissing) {
        const list = skuToCodes.get(r.sku) || [];
        list.push(r.code);
        skuToCodes.set(r.sku, list);
      }
    });
    const hasCollision = Array.from(skuToCodes.values()).some(list => list.length > 1);

    let hasMissing = false;
    let hasMissingCost = false;
    const finalItems = computed.map(r => {
      if (r.isMissing) hasMissing = true;
      if (r.costMissing) hasMissingCost = true;
      return {
        code: r.code,
        sku: r.sku,
        name: r.name || r.fallbackName || null,
        quantity: Number(r.quantity),
        // The literal CSV cost cell only — null when it was blank, even if a
        // Supplier cost metafield fallback was used for the actual math
        // below. This is what "Invoice cost" shows, and it's the gate for
        // cost-comparison highlighting: a row with no real invoice cost is
        // never compared/highlighted.
        raw_cost: r.displayRawCost,
        unit_discount_raw: r.unitDiscount ?? null,
        cost_before_adjustment: r.costBeforeAdjustment,
        effective_cost: r.effectiveCost,
        supplier_cost_raw: r.supplierCostRaw,
        is_missing: r.isMissing,
      };
    });

    await client.query('BEGIN');

    let invoiceRow;
    if (invoiceId) {
      const updated = await client.query(
        `UPDATE po_invoices SET
           invoice_number = $1, supplier_id = $2, location = $3,
           shopify_location_id = $4, adjustment_type = $5, adjustment_value = $6,
           has_missing_sku = $7, has_sku_collision = $8, has_missing_cost = $9, invoice_date = $10, updated_at = NOW()
         WHERE id = $11 AND status = 'pending' RETURNING *`,
        [
          invoiceNumber || null, supplierId, location, shopifyLocationId,
          adjustment?.type || null, adjustment?.value ?? null, hasMissing, hasCollision, hasMissingCost,
          invoiceDate || null, invoiceId,
        ]
      );
      if (updated.rows.length === 0) throw new Error('Invoice not found or already committed');
      invoiceRow = updated.rows[0];
      // Only wipe the rows this CSV pass itself produced — rows the buyer
      // added manually (via the SKU-search "+ item" flow) are excluded from
      // this DELETE so a reprocess never silently discards them.
      await client.query('DELETE FROM po_invoice_items WHERE invoice_id = $1 AND added_manually = FALSE', [invoiceId]);
    } else {
      const poNumber = await generatePoNumber(client);
      const inserted = await client.query(
        `INSERT INTO po_invoices
           (invoice_number, supplier_id, location, shopify_location_id,
            adjustment_type, adjustment_value, has_missing_sku, has_sku_collision, has_missing_cost, po_number, invoice_date, status, updated_at, pb_qty, wh_ship_to_hq)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',NOW(),$12,$13) RETURNING *`,
        [
          invoiceNumber || null, supplierId, location, shopifyLocationId,
          adjustment?.type || null, adjustment?.value ?? null, hasMissing, hasCollision, hasMissingCost, poNumber,
          invoiceDate || null, formatPbQty(pbMode, pbQty), shipToHqValue(shipToHq),
        ]
      );
      invoiceRow = inserted.rows[0];
    }

    // quantity_original/raw_cost_original snapshot what this process pass
    // produced — the baseline the buyer's later inline edits (Card 4) get
    // struck through against. A re-process (invoiceId present, CSV
    // re-uploaded) resets this baseline too, since it's a fresh CSV read.
    for (const item of finalItems) {
      await client.query(
        `INSERT INTO po_invoice_items
           (invoice_id, code, sku, name, quantity, raw_cost, unit_discount_raw, cost_before_adjustment, effective_cost, supplier_cost_raw, is_missing, quantity_original, raw_cost_original)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          invoiceRow.id, item.code, item.sku, item.name, item.quantity, item.raw_cost,
          item.unit_discount_raw, item.cost_before_adjustment, item.effective_cost, item.supplier_cost_raw, item.is_missing,
          item.quantity, item.raw_cost,
        ]
      );
    }

    // Recompute cost fields + has_missing_sku/collision/cost across the FULL
    // current item set — the CSV rows just inserted, plus any added_manually
    // rows that survived the scoped DELETE above — since a manually-added
    // row can itself be missing a cost or collide on SKU with a CSV row, and
    // the invoice-level adjustment (if any) has to be re-spread across all of
    // them together, not just the freshly-inserted CSV rows.
    await recalculateInvoice(client, invoiceRow.id);

    await client.query('COMMIT');

    // Re-read fresh from the DB for the response rather than returning the
    // locally-built finalItems/invoiceRow — those reflect only the CSV rows
    // from this pass (no ids, no added_manually rows, and now-stale
    // has_missing_*/effective_cost values after recalculateInvoice ran).
    const freshInvoiceRes = await client.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [invoiceRow.id]
    );
    const freshItemsRes = await client.query(
      'SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY is_missing DESC, added_manually DESC, id ASC',
      [invoiceRow.id]
    );
    const freshInvoice = freshInvoiceRes.rows[0];

    res.json({
      invoice: freshInvoice,
      items: freshItemsRes.rows,
      hasMissing: freshInvoice.has_missing_sku,
      hasCollision: freshInvoice.has_sku_collision,
      hasMissingCost: freshInvoice.has_missing_cost,
      // Deduped — a SKU repeated across several excluded rows is only named
      // once in the buyer-facing summary. Not persisted anywhere: this is a
      // one-time notice for the process pass that just ran, not something
      // that reappears if the buyer reopens this pending invoice later.
      excludedSkus: [...new Set(excludedSkus)],
    });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('POST /api/po-invoices/process error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /api/po-invoices/pending — creates an empty pending invoice shell
// (no line items yet). Used when the buyer adds the invoice's first line
// item via the SKU-search "+ item" flow, before ever uploading a CSV — the
// existing POST /process always requires at least one CSV row, so it can't
// be reused for this. Mirrors the invoice-creation half of POST /process
// (supplier/location validation, PO number assignment) without touching
// po_invoice_items at all.
router.post('/pending', async (req, res) => {
  const client = await pool.connect();
  try {
    const { invoiceNumber, supplierId, location, invoiceDate, pbMode, pbQty, shipToHq } = req.body;
    if (!supplierId || !location) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const supplierRes = await pool.query('SELECT id FROM po_suppliers WHERE id = $1', [supplierId]);
    if (supplierRes.rows.length === 0) return res.status(404).json({ error: 'Supplier not found' });

    const locRes = await pool.query('SELECT shopify_location_id FROM location_map WHERE location_name = $1', [location]);
    if (locRes.rows.length === 0) return res.status(400).json({ error: 'Unknown location' });
    const shopifyLocationId = locRes.rows[0].shopify_location_id;

    await client.query('BEGIN');
    const poNumber = await generatePoNumber(client);
    const inserted = await client.query(
      `INSERT INTO po_invoices
         (invoice_number, supplier_id, location, shopify_location_id,
          has_missing_sku, has_sku_collision, has_missing_cost, po_number, invoice_date, status, updated_at, pb_qty, wh_ship_to_hq)
       VALUES ($1,$2,$3,$4,FALSE,FALSE,FALSE,$5,$6,'pending',NOW(),$7,$8) RETURNING *`,
      [invoiceNumber || null, supplierId, location, shopifyLocationId, poNumber, invoiceDate || null, formatPbQty(pbMode, pbQty), shipToHqValue(shipToHq)]
    );
    await client.query('COMMIT');

    const invoiceRes = await pool.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [inserted.rows[0].id]
    );
    res.json({ invoice: invoiceRes.rows[0], items: [] });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('POST /api/po-invoices/pending error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ─── Pending (Commit later) ──────────────────────────────────────────────────

// Deletes archived invoices whose committed_at is older than the 90-day
// retention window. Lazy cleanup (no cron job) — run on every read of the
// list that would show archived rows, same pattern boxPo.js uses for its
// 90-day confirmed-BOX-PO retention.
async function cleanupExpiredArchived() {
  await pool.query(
    `DELETE FROM po_invoices WHERE status = 'archived' AND committed_at < NOW() - INTERVAL '${ARCHIVED_RETENTION_DAYS} days'`
  );
}

// GET /api/po-invoices/pending — despite the name/route, this now backs the
// whole Purchase Order List page (item 6): every invoice regardless of
// status, not just the not-yet-committed ones. 'committed' is kept in the
// status list as a permanent legacy synonym for 'archived' — rows written
// before commitInvoice() started auto-archiving. Optional ?q= searches
// supplier name, receiving location, invoice number, PO number, and any line
// item's SKU or code (case-insensitive, partial match). The search match is
// resolved in a subquery (by invoice id) rather than filtered directly on
// the joined po_invoice_items rows, so the quantity/subtotal SUMs below
// still total ALL of a matched invoice's items, not just the ones that
// happened to match.
router.get('/pending', async (req, res) => {
  try {
    await cleanupExpiredArchived();
    const { q } = req.query;
    const params = [];
    let query = `
      SELECT i.id, i.invoice_number, i.po_number, i.location, i.status,
             COALESCE(i.committing AND i.commit_started_at > NOW() - INTERVAL '${COMMIT_STALE_MS / 1000} seconds', FALSE) AS committing,
             i.commit_error, i.created_at,
             s.name AS supplier_name, s.currency AS supplier_currency,
             COALESCE(SUM(it.quantity), 0) AS quantity,
             COALESCE(SUM(it.quantity * it.effective_cost), 0) AS subtotal_cad,
             COALESCE(SUM(it.quantity * it.raw_cost) FILTER (WHERE s.currency = 'USD'), 0) AS subtotal_usd,
             COUNT(it.id) AS item_count,
             COALESCE(SUM(CASE WHEN it.committed THEN 1 ELSE 0 END), 0) AS committed_count,
             -- line items whose store count differs from the invoice qty —
             -- drives the red "!" pill next to "Store counted" (2026-10-22, Hera)
             COALESCE(SUM(CASE WHEN it.store_count IS NOT NULL AND it.store_count <> it.quantity THEN 1 ELSE 0 END), 0) AS count_mismatch_count,
             -- Archived list pills (2026-11-30, Hera): "Store Note" when the store
             -- left a PO note or any line note; "Discrepancy" uses count_mismatch_count
             (NULLIF(BTRIM(i.manager_note), '') IS NOT NULL) AS has_manager_note,
             COUNT(it.id) FILTER (WHERE NULLIF(BTRIM(it.line_note), '') IS NOT NULL) AS line_note_count,
             -- "Not Listed" pill: lines the store added (not on the invoice); the
             -- "Discrepancy" pill counts only the invoice's own lines (2026-11-30, Hera)
             COUNT(it.id) FILTER (WHERE it.added_by_store) AS not_listed_count,
             COUNT(it.id) FILTER (WHERE NOT COALESCE(it.added_by_store, FALSE) AND it.store_count IS NOT NULL AND it.store_count <> it.quantity) AS listed_mismatch_count
      FROM po_invoices i
      JOIN po_suppliers s ON s.id = i.supplier_id
      LEFT JOIN po_invoice_items it ON it.invoice_id = i.id
      WHERE i.status IN ('pending', 'sent_to_store', 'store_counted', 'committed', 'archived')`;
    // User group (2026-10-09): an invoice belongs to its supplier's carried
    // types — visible when any of them is the group's or unassigned.
    const groupFilter = await getGroupFilter(req);
    if (groupFilter) {
      params.push(groupFilter.blockedTypes);
      query += ` AND ${arrayVisibleSql('s.types_carrying', params.length)}`;
    }
    if (q) {
      params.push(`%${q}%`);
      query += ` AND i.id IN (
        SELECT DISTINCT i2.id
        FROM po_invoices i2
        JOIN po_suppliers s2 ON s2.id = i2.supplier_id
        LEFT JOIN po_invoice_items it2 ON it2.invoice_id = i2.id
        WHERE i2.status IN ('pending', 'sent_to_store', 'store_counted', 'committed', 'archived')
          AND (s2.name ILIKE $${params.length} OR i2.location ILIKE $${params.length} OR i2.invoice_number ILIKE $${params.length} OR i2.po_number ILIKE $${params.length} OR it2.sku ILIKE $${params.length} OR it2.code ILIKE $${params.length})
      )`;
    }
    query += ` GROUP BY i.id, i.invoice_number, i.po_number, i.location, i.status, i.committing, i.commit_error, i.created_at, i.manager_note, s.name, s.currency ORDER BY i.created_at DESC`;
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (e) {
    console.error('GET /api/po-invoices/pending error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/po-invoices/pending/:id — re-matches only the rows that were
// missing a SKU last time; everything else is returned as stored.
router.get('/pending/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const invRes = await pool.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invRes.rows[0];
    // Report a commit lock with no heartbeat for COMMIT_STALE_MS as NOT
    // committing — the background job is gone (server restart / hung
    // request), and without this the Commit button stays disabled behind a
    // spinner forever with no way to retry. The invoice then falls into the
    // "Partially committed" state in the UI; clicking Commit reclaims the
    // stale lock (see acquireInvoiceCommitLock).
    invoice.committing = isCommitLockLive(invoice);

    const itemsRes = await pool.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY is_missing DESC, id ASC', [id]);
    let items = itemsRes.rows;

    const missingCodes = items.filter(i => i.is_missing).map(i => i.code);
    if (missingCodes.length > 0) {
      const skuRes = await pool.query(
        'SELECT code, sku FROM po_supplier_skus WHERE supplier_id = $1 AND code = ANY($2)',
        [invoice.supplier_id, missingCodes]
      );
      // Group by code first: a code can now legitimately map to more than
      // one SKU (a shared-code product). Only resolve here when exactly one
      // SKU matches — otherwise this item stays "missing" rather than
      // silently picking one of several possible SKUs.
      const byCode = new Map();
      skuRes.rows.forEach(r => {
        const list = byCode.get(r.code) || [];
        list.push(r.sku);
        byCode.set(r.code, list);
      });
      const found = new Map(
        [...byCode.entries()].filter(([, skus]) => skus.length === 1).map(([code, skus]) => [code, skus[0]])
      );
      let changed = false;
      items = items.map(item => {
        if (item.is_missing && found.has(item.code)) {
          changed = true;
          return { ...item, sku: found.get(item.code), is_missing: false };
        }
        return item;
      });
      if (changed) {
        for (const item of items) {
          await pool.query('UPDATE po_invoice_items SET sku = $1, is_missing = $2 WHERE id = $3', [item.sku, item.is_missing, item.id]);
        }
        const stillMissing = items.some(i => i.is_missing);
        await pool.query('UPDATE po_invoices SET has_missing_sku = $1 WHERE id = $2', [stillMissing, id]);
        invoice.has_missing_sku = stillMissing;
      }
    }

    res.json({ invoice, items });
  } catch (e) {
    console.error('GET /api/po-invoices/pending/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/po-invoices/pending/:id — edits that don't require re-processing
// (supplier / type / location / adjustment / promotional flag).
router.patch('/pending/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { isPromotional, invoiceDate } = req.body;
    if (isPromotional === undefined && invoiceDate === undefined) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    const sets = [];
    const params = [];
    if (isPromotional !== undefined) {
      params.push(isPromotional);
      sets.push(`is_promotional = $${params.length}`);
    }
    if (invoiceDate !== undefined) {
      params.push(invoiceDate || null);
      sets.push(`invoice_date = $${params.length}`);
    }
    params.push(id);

    const result = await pool.query(
      `UPDATE po_invoices SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length} AND status = 'pending' RETURNING *`,
      params
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Invoice not found or already committed' });
    res.json(result.rows[0]);
  } catch (e) {
    console.error('PATCH /api/po-invoices/pending/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/po-invoices/pending/:id/items/:itemId — body: { quantity?, cost? }
// Inline edit of a single line item's quantity and/or invoice cost (Card 4).
// quantity_original/raw_cost_original are left untouched — that's the
// baseline the UI strikes through against — only the current quantity/
// raw_cost columns change. Recalculates the whole invoice afterward since an
// adjustment (if any) is spread proportionally across every row's subtotal.
router.patch('/pending/:id/items/:itemId', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id, itemId } = req.params;
    const { quantity, cost } = req.body;
    // name / code (2026-11-25, Hera): Purchasing fills in a store-added
    // "Extra" line (added_by_store) — Name and Supplier ID, besides Qty/Cost.
    const { name, code } = req.body;
    // sku (2026-11-25, Hera): Purchasing may change the SKU of a store-added
    // Extra line only. Checked live in Shopify (must exist; a secondary barcode
    // becomes its primary) and must not already be on this invoice. The new
    // product's Name / Supplier ID / Supplier cost replace the old ones (a
    // different product); a Name / Supplier ID sent in the same request still wins.
    const { sku } = req.body;

    const invRes = await pool.query(
      `SELECT i.status, s.name AS supplier_name FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    if (['committed', 'archived'].includes(invRes.rows[0].status)) return res.status(400).json({ error: 'Invoice already committed' });

    const sets = [];
    const params = [];
    if (sku !== undefined) {
      const typed = String(sku || '').trim();
      if (!typed) return res.status(400).json({ error: 'Enter a SKU' });
      const itemRes = await pool.query('SELECT sku, added_by_store FROM po_invoice_items WHERE id = $1 AND invoice_id = $2', [itemId, id]);
      if (itemRes.rows.length === 0) return res.status(404).json({ error: 'Item not found' });
      if (!itemRes.rows[0].added_by_store) return res.status(400).json({ error: 'Only an item added by the store can change its SKU here.' });
      const found = await lookupUnlistedVariant(typed, invRes.rows[0].supplier_name);
      if (found.error) return res.status(400).json({ error: found.error });
      if (found.sku !== itemRes.rows[0].sku) {
        const dup = await pool.query('SELECT 1 FROM po_invoice_items WHERE invoice_id = $1 AND sku = $2 AND id <> $3 LIMIT 1', [id, found.sku, itemId]);
        if (dup.rows.length > 0) return res.status(400).json({ error: `SKU ${found.sku} is already on this invoice.` });
        params.push(found.sku); sets.push(`sku = $${params.length}`);
        if (name === undefined) { params.push(found.name); sets.push(`name = $${params.length}`); }
        if (code === undefined) { params.push(found.code); sets.push(`code = $${params.length}`); }
        params.push(found.supplierCost); sets.push(`supplier_cost_raw = $${params.length}`);
        sets.push('is_missing = FALSE');
      }
    }
    if (quantity !== undefined) {
      const q = parseFloat(quantity);
      if (isNaN(q) || q < 0) return res.status(400).json({ error: 'Invalid quantity' });
      params.push(q);
      sets.push(`quantity = $${params.length}`);
    }
    if (cost !== undefined) {
      const c = (cost === null || cost === '') ? null : parseFloat(cost);
      if (cost !== null && cost !== '' && isNaN(c)) return res.status(400).json({ error: 'Invalid cost' });
      params.push(c);
      sets.push(`raw_cost = $${params.length}`);
    }
    if (name !== undefined) {
      params.push(String(name || '').trim() || null);
      sets.push(`name = $${params.length}`);
    }
    if (code !== undefined) {
      params.push(String(code || '').trim() || null);
      sets.push(`code = $${params.length}`);
    }
    if (sets.length === 0 && sku === undefined) return res.status(400).json({ error: 'Nothing to update' });

    if (sets.length > 0) {
    params.push(itemId, id);
    await client.query(
      `UPDATE po_invoice_items SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND invoice_id = $${params.length}`,
      params
    );
    }

    await recalculateInvoice(client, id);

    const invoiceRes = await client.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    const itemsRes = await client.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC', [id]);
    res.json({ invoice: invoiceRes.rows[0], items: itemsRes.rows });
  } catch (e) {
    console.error('PATCH /api/po-invoices/pending/:id/items/:itemId error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// DELETE /api/po-invoices/pending/:id/items — body: { itemIds: [...] }
// Removes selected line items entirely (as if they were never in the CSV),
// then recalculates the invoice.
router.delete('/pending/:id/items', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { itemIds } = req.body;
    if (!itemIds || itemIds.length === 0) return res.status(400).json({ error: 'No items provided' });

    const invRes = await pool.query('SELECT status FROM po_invoices WHERE id = $1', [id]);
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    if (['committed', 'archived'].includes(invRes.rows[0].status)) return res.status(400).json({ error: 'Invoice already committed' });

    await client.query('DELETE FROM po_invoice_items WHERE id = ANY($1) AND invoice_id = $2', [itemIds, id]);
    await recalculateInvoice(client, id);

    const invoiceRes = await client.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    const itemsRes = await client.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC', [id]);
    res.json({ invoice: invoiceRes.rows[0], items: itemsRes.rows });
  } catch (e) {
    console.error('DELETE /api/po-invoices/pending/:id/items error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /api/po-invoices/pending/:id/items/by-sku — body: { sku, quantity }
// (2026-11-12, Hera) "Add Item" on a Store Counted invoice: Purchasing adds a
// line the store received but the invoice didn't list. The SKU is looked up
// live in Shopify (active variant, exact barcode — Hub's SKU), and its cost
// comes from the variant's own supplier metafield group (Settings › PO
// metafield groups a / b / c …: supplier name + code + cost) whose name is
// this invoice's supplier — not from the po_supplier_skus copy, so a SKU the
// SKU updater hasn't picked up yet still works. The cost is stored like a
// blank CSV cost cell (raw_cost NULL, supplier_cost_raw = metafield cost).
// The store already counted this invoice, so store_count = quantity (Commit
// uses store_count). added_after_count = TRUE pins the row to the top with a
// light highlight on the invoice page.
// Refused: invoice not Store Counted · SKU not found / not active · no group
// named after this supplier on that SKU · that group's cost blank · SKU
// already on this invoice (edit its Store Count instead).
router.post('/pending/:id/items/by-sku', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const sku = String((req.body && req.body.sku) || '').trim();
    const qty = parseInt(req.body && req.body.quantity, 10);
    if (!sku) return res.status(400).json({ error: 'Enter a SKU' });
    if (isNaN(qty) || qty <= 0 || String(qty) !== String(req.body.quantity).trim()) {
      return res.status(400).json({ error: 'Quantity must be a whole number of 1 or more' });
    }

    const invRes = await pool.query(
      `SELECT i.*, s.name AS supplier_name FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invRes.rows[0];
    if (invoice.status !== 'store_counted') return res.status(400).json({ error: 'Items can only be added here while the invoice is Store Counted' });
    if (isCommitLockLive(invoice)) return res.status(400).json({ error: 'This invoice is being committed' });

    const dup = await pool.query('SELECT 1 FROM po_invoice_items WHERE invoice_id = $1 AND sku = $2 LIMIT 1', [id, sku]);
    if (dup.rows.length > 0) return res.status(400).json({ error: 'This SKU is already on this invoice — change its Store Count instead.' });

    // Supplier metafield groups, same settings the SKU updater uses.
    const { getMetafieldSettings } = require('../jobs/poSkuUpdater');
    const { groups } = await getMetafieldSettings();
    const productFields = [];
    const variantFields = [];
    const addField = (cfg, alias) => {
      const nk = cfg && cfg.namespaceKey;
      if (!nk || !nk.includes('.')) return;
      const i = nk.indexOf('.');
      const gql = `${alias}: metafield(namespace: ${JSON.stringify(nk.slice(0, i))}, key: ${JSON.stringify(nk.slice(i + 1))}) { value }`;
      (cfg.type === 'product' ? productFields : variantFields).push(gql);
    };
    (groups || []).forEach((g, i) => {
      addField(g && g.name, `grp${i}Name`);
      addField(g && g.code, `grp${i}Code`);
      addField(g && g.cost, `grp${i}Cost`);
    });
    if (productFields.length + variantFields.length === 0) {
      return res.status(400).json({ error: 'No supplier metafield groups are set up (Purchasing settings).' });
    }

    const { getShopify, getSession, activeFilter, searchQuote } = require('../shopify');
    const session = await getSession();
    const shopify = getShopify();
    const gqlClient = new shopify.clients.Graphql({ session });
    const response = await shopifyRequest(gqlClient, `
      query addBySku($filter: String!) {
        productVariants(first: 10, query: $filter) {
          edges { node {
            barcode
            title
            customName: metafield(namespace: "custom", key: "name") { value }
            ${variantFields.join('\n')}
            product { title productType ${productFields.join('\n')} }
          } }
        }
      }
    `, { filter: activeFilter(`barcode:${searchQuote(sku)}`) });
    const nodes = ((response && response.data && response.data.productVariants && response.data.productVariants.edges) || [])
      .map(e => e.node).filter(n => n && n.barcode === sku);
    if (nodes.length === 0) return res.status(400).json({ error: `SKU ${sku} was not found in Shopify (active products).` });
    if (nodes.length > 1) return res.status(400).json({ error: `More than one active product has SKU ${sku}.` });
    const v = nodes[0];
    const read = (alias) => {
      const x = (v.product && v.product[alias]) || v[alias];
      return x && x.value !== undefined && x.value !== null ? String(x.value).trim() : '';
    };

    const supplierName = String(invoice.supplier_name || '').trim().toLowerCase();
    const gi = (groups || []).findIndex((g, i) => read(`grp${i}Name`).toLowerCase() === supplierName && supplierName !== '');
    if (gi < 0) return res.status(400).json({ error: `SKU ${sku} has no supplier metafield for ${invoice.supplier_name}.` });
    const costText = read(`grp${gi}Cost`);
    const cost = costText === '' ? NaN : parseFloat(costText);
    if (isNaN(cost)) return res.status(400).json({ error: `SKU ${sku} has no cost for ${invoice.supplier_name} in its metafields.` });
    const code = read(`grp${gi}Code`) || null;
    const name = (v.customName && v.customName.value)
      || [v.product && v.product.title, v.title && v.title !== 'Default Title' ? v.title : null].filter(Boolean).join(' - ')
      || null;

    await client.query('BEGIN');
    const history = [{ type: 'set', value: qty, at: new Date().toISOString(), addedByPurchasing: true }];
    const inserted = await client.query(
      `INSERT INTO po_invoice_items
         (invoice_id, code, sku, name, quantity, raw_cost, supplier_cost_raw, is_missing, quantity_original, raw_cost_original,
          added_manually, added_after_count, store_count, count_history)
       VALUES ($1,$2,$3,$4,$5,NULL,$6,FALSE,$5,NULL,TRUE,TRUE,$5,$7::jsonb) RETURNING id`,
      [id, code, sku, name, qty, cost, JSON.stringify(history)]
    );
    await recalculateInvoice(client, id);
    await client.query('COMMIT');

    const invoiceRes = await client.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    const itemsRes = await client.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC', [id]);
    res.json({ invoice: invoiceRes.rows[0], items: itemsRes.rows, addedItemId: inserted.rows[0].id });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('POST /api/po-invoices/pending/:id/items/by-sku error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /api/po-invoices/pending/:id/items — body: { codeOrSku, quantity?, cost? }
// "+ item": looks codeOrSku up against this invoice's supplier's saved
// code→SKU mapping (po_supplier_skus) — an exact SKU match wins; otherwise a
// code match is used only if it resolves to exactly one SKU (a code shared
// across several SKUs is rejected as ambiguous, same policy as CSV import).
// quantity defaults to 1; a blank cost means "use supplier cost" — stored as
// NULL raw_cost, which falls back to the Supplier cost metafield at
// recalculation time exactly like a blank CSV cost cell.
router.post('/pending/:id/items', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { codeOrSku, quantity, cost } = req.body;
    const input = String(codeOrSku || '').trim();
    if (!input) return res.status(400).json({ error: 'Enter a SKU or code' });

    const invRes = await pool.query('SELECT * FROM po_invoices WHERE id = $1', [id]);
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invRes.rows[0];
    if (['committed', 'archived'].includes(invoice.status)) return res.status(400).json({ error: 'Invoice already committed' });

    const bySku = await pool.query(
      'SELECT * FROM po_supplier_skus WHERE supplier_id = $1 AND sku = $2 LIMIT 1',
      [invoice.supplier_id, input]
    );
    let matchRow = bySku.rows[0] || null;
    if (!matchRow) {
      const byCode = await pool.query(
        'SELECT * FROM po_supplier_skus WHERE supplier_id = $1 AND code = $2',
        [invoice.supplier_id, input]
      );
      if (byCode.rows.length === 1) {
        matchRow = byCode.rows[0];
      } else if (byCode.rows.length > 1) {
        return res.status(400).json({ error: 'This code matches more than one SKU for this supplier — enter the exact SKU instead.' });
      }
    }
    if (!matchRow) return res.status(400).json({ error: 'This SKU/code has not been updated yet.' });

    const qty = (quantity !== undefined && quantity !== '') ? parseFloat(quantity) : 1;
    if (isNaN(qty) || qty <= 0) return res.status(400).json({ error: 'Invalid quantity' });
    let rawCost = null;
    if (cost !== undefined && cost !== null && cost !== '') {
      rawCost = parseFloat(cost);
      if (isNaN(rawCost)) return res.status(400).json({ error: 'Invalid cost' });
    }
    const supplierCostRaw = (matchRow.metafield_cost !== null && matchRow.metafield_cost !== undefined)
      ? Number(matchRow.metafield_cost) : null;

    const inserted = await client.query(
      `INSERT INTO po_invoice_items
         (invoice_id, code, sku, name, quantity, raw_cost, supplier_cost_raw, is_missing, quantity_original, raw_cost_original, added_manually)
       VALUES ($1,$2,$3,$4,$5,$6,$7,FALSE,$8,$9,TRUE) RETURNING id`,
      [id, matchRow.code, matchRow.sku, matchRow.name || null, qty, rawCost, supplierCostRaw, qty, rawCost]
    );

    await recalculateInvoice(client, id);

    const invoiceRes = await client.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    const itemsRes = await client.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC', [id]);
    res.json({ invoice: invoiceRes.rows[0], items: itemsRes.rows, addedItemId: inserted.rows[0].id });
  } catch (e) {
    console.error('POST /api/po-invoices/pending/:id/items error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// PATCH /api/po-invoices/pending/:id/reference — body: { referenceNumber }
// invoice_number doubles as the "reference number" shown/edited inline next
// to the invoice title. Editable any time before commit.
router.patch('/pending/:id/reference', async (req, res) => {
  try {
    const { id } = req.params;
    const { referenceNumber } = req.body;
    const result = await pool.query(
      `UPDATE po_invoices SET invoice_number = $1, updated_at = NOW() WHERE id = $2 AND status NOT IN ('committed', 'archived') RETURNING *`,
      [referenceNumber ? String(referenceNumber).trim() : null, id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Invoice not found or already committed' });
    res.json(result.rows[0]);
  } catch (e) {
    console.error('PATCH /api/po-invoices/pending/:id/reference error:', e);
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/po-invoices/pending/:id/pb — body: { mode: 'P' | 'B', qty }
// (2026-12-14, Hera — claude/PO_INFO_STRIP_PB_QTY.md). Purchasing adds or
// edits the PB qty after the PO was created, until Warehouse received it in
// Receive Shipments (then it is WH's to confirm, and this is refused). Empty
// qty clears it. A PO that never goes to Receive Shipments (Ship to HQ rule
// "NOT shipping") is never received, so it stays editable.
router.patch('/pending/:id/pb', async (req, res) => {
  try {
    const { id } = req.params;
    const { mode, qty } = req.body || {};
    const q = String(qty == null ? '' : qty).trim();
    if (q !== '' && !/^\d+$/.test(q)) return res.status(400).json({ error: 'P / B qty must be a whole number.' });
    const value = q === '' ? null : formatPbQty(mode, q);
    const result = await pool.query(
      `UPDATE po_invoices SET pb_qty = $1, updated_at = NOW() WHERE id = $2 AND wh_received_at IS NULL RETURNING *`,
      [value, id]
    );
    if (result.rows.length === 0) {
      const ex = await pool.query('SELECT wh_received_at FROM po_invoices WHERE id = $1', [id]);
      if (ex.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
      return res.status(409).json({ error: 'Warehouse already received this PO — its P / B qty can no longer be changed here.' });
    }
    res.json(result.rows[0]);
  } catch (e) {
    console.error('PATCH /api/po-invoices/pending/:id/pb error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Notes (buyer + manager, one each, manager's is a "reply") ─────────────

router.post('/pending/:id/notes/buyer', async (req, res) => {
  try {
    const { id } = req.params;
    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'Note text required' });
    const cur = await pool.query('SELECT buyer_note, status FROM po_invoices WHERE id = $1', [id]);
    if (cur.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    if (cur.rows[0].buyer_note) return res.status(400).json({ error: 'Note exists already, delete it to create new' });
    if (['store_counted', 'committed', 'archived'].includes(cur.rows[0].status)) {
      return res.status(400).json({ error: 'This invoice can no longer be annotated by the buyer' });
    }
    const result = await pool.query(
      `UPDATE po_invoices SET buyer_note = $1, buyer_note_at = NOW(), updated_at = NOW() WHERE id = $2 RETURNING *`,
      [text.trim(), id]
    );
    await syncHistoryNotes(id);
    res.json(result.rows[0]);
  } catch (e) {
    console.error('POST /api/po-invoices/pending/:id/notes/buyer error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.delete('/pending/:id/notes/buyer', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE po_invoices SET buyer_note = NULL, buyer_note_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    await syncHistoryNotes(id);
    res.json(result.rows[0]);
  } catch (e) {
    console.error('DELETE /api/po-invoices/pending/:id/notes/buyer error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.post('/pending/:id/notes/manager', async (req, res) => {
  try {
    const { id } = req.params;
    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: 'Note text required' });
    const cur = await pool.query('SELECT manager_note FROM po_invoices WHERE id = $1', [id]);
    if (cur.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    if (cur.rows[0].manager_note) return res.status(400).json({ error: 'Note exists already, delete it to create new' });
    const result = await pool.query(
      `UPDATE po_invoices SET manager_note = $1, manager_note_at = NOW(), updated_at = NOW() WHERE id = $2 RETURNING *`,
      [text.trim(), id]
    );
    await syncHistoryNotes(id);
    res.json(result.rows[0]);
  } catch (e) {
    console.error('POST /api/po-invoices/pending/:id/notes/manager error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.delete('/pending/:id/notes/manager', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE po_invoices SET manager_note = NULL, manager_note_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    await syncHistoryNotes(id);
    res.json(result.rows[0]);
  } catch (e) {
    console.error('DELETE /api/po-invoices/pending/:id/notes/manager error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Send to store ──────────────────────────────────────────────────────────

// POST /api/po-invoices/pending/:id/send-to-store
// 'pending' ("Commit later") → 'sent_to_store' ("Sent to store", blue pill).
// Only valid from 'pending' — an already-sent or already-counted invoice
// can't be re-sent through this endpoint.
router.post('/pending/:id/send-to-store', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE po_invoices SET status = 'sent_to_store', sent_to_store_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'pending' RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Invoice not found, or not in a state that can be sent to store' });
    }
    res.json(result.rows[0]);
  } catch (e) {
    console.error('POST /api/po-invoices/pending/:id/send-to-store error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/po-invoices/pending/send-to-store-many — body: { ids: [...] }
// Bulk version of the single-invoice route above, backing the Purchase
// Order List page's "Send Selected to Store" button. Unlike commit-many,
// this is a simple, fast status flip with no Shopify calls, so it runs
// synchronously (no background job / polling needed) — same 'pending' →
// 'sent_to_store' transition applied to every id, reporting back any that
// weren't eligible (already sent, already counted, committed/archived, or
// not found).
router.post('/pending/send-to-store-many', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!ids || ids.length === 0) return res.status(400).json({ error: 'No ids provided' });

    const updated = [];
    const rejected = [];
    for (const id of ids) {
      try {
        const result = await pool.query(
          `UPDATE po_invoices SET status = 'sent_to_store', sent_to_store_at = NOW(), updated_at = NOW()
           WHERE id = $1 AND status = 'pending' RETURNING id`,
          [id]
        );
        if (result.rows.length > 0) {
          updated.push(id);
        } else {
          const numRes = await pool.query('SELECT invoice_number FROM po_invoices WHERE id = $1', [id]);
          rejected.push({ id, invoiceNumber: numRes.rows[0]?.invoice_number || id, reason: 'not in a state that can be sent to store' });
        }
      } catch (e) {
        rejected.push({ id, invoiceNumber: id, reason: e.message });
      }
    }

    res.json({ updated, rejected });
  } catch (e) {
    console.error('POST /api/po-invoices/pending/send-to-store-many error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Manager: PO Receiving (counting) ───────────────────────────────────────

// Same batched Wig Number lookup as GET /manager/receiving/:id below (kept
// as its own function so the manager-submit History snapshot — see
// POST /manager/receiving/:id/submit — can freeze the same Wig Number values
// the manager was looking at, without duplicating the GET route's own copy
// of this logic). Only attempted when the supplier carries the WIG type;
// mutates `items` in place, same as the GET route's inline version.
async function attachPoWigNumbers(items, typesCarrying) {
  if (!(typesCarrying || []).includes('WIG')) {
    items.forEach(item => { item.wig_number = item.wig_number ?? ''; });
    return;
  }
  items.forEach(item => { item.wig_number = ''; });
  const skus = [...new Set(items.map(item => item.sku).filter(Boolean))];
  if (skus.length === 0) return;

  const { getShopify, getSession } = require('../shopify');
  const session = await getSession();
  const shopify = getShopify();
  const client = new shopify.clients.Graphql({ session });

  const CHUNK_SIZE = 50;
  const wigNumberBySku = new Map();
  try {
    for (let i = 0; i < skus.length; i += CHUNK_SIZE) {
      const chunk = skus.slice(i, i + CHUNK_SIZE);
      const filter = activeFilter(chunk.map(s => `barcode:${searchQuote(s)}`).join(' OR '));
      const query = `
        query wigNumbers($filter: String!) {
          productVariants(first: ${chunk.length}, query: $filter) {
            edges { node {
              barcode
              product {
                productType
                wigNumber: metafield(namespace: "custom", key: "wig_number") { value }
              }
            } }
          }
        }
      `;
      const response = await shopifyRequest(client, query, { filter });
      const edges = response?.data?.productVariants?.edges || [];
      edges.forEach(({ node }) => {
        if (node?.barcode && node?.product?.productType === 'WIG') {
          wigNumberBySku.set(node.barcode, node.product.wigNumber?.value || '');
        }
      });
    }
  } catch (e) {
    console.error('attachPoWigNumbers: batched lookup failed:', e.message);
  }
  items.forEach(item => {
    if (item.sku && wigNumberBySku.has(item.sku)) {
      item.wig_number = wigNumberBySku.get(item.sku);
    }
  });
}

// GET /api/po-invoices/manager/receiving?location=...
// Invoices sent to this location, still awaiting the manager's count.
router.get('/manager/receiving', async (req, res) => {
  try {
    const { location } = req.query;
    if (!location) return res.status(400).json({ error: 'Missing location' });
    const result = await pool.query(
      `SELECT i.id, i.invoice_number, i.po_number, i.sent_to_store_at, s.name AS supplier_name,
              COALESCE(SUM(it.quantity), 0) AS total_quantity,
              COUNT(it.id) AS total_lineitems,
              COUNT(it.id) FILTER (WHERE it.store_count IS NOT NULL) AS counted_lineitems
       FROM po_invoices i
       JOIN po_suppliers s ON s.id = i.supplier_id
       LEFT JOIN po_invoice_items it ON it.invoice_id = i.id
       WHERE i.status = 'sent_to_store' AND i.location = $1
       GROUP BY i.id, i.invoice_number, i.po_number, i.sent_to_store_at, s.name
       ORDER BY i.sent_to_store_at ASC`,
      [location]
    );
    res.json(result.rows);
  } catch (e) {
    console.error('GET /api/po-invoices/manager/receiving error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/po-invoices/manager/receiving/:id
//
// Same Wig number lookup as GET /:id/export-pdf (kept in sync with that
// route's comment): only attempted at all when this invoice's supplier
// carries the WIG type (Supplier management → Types carrying), and even
// then only actually filled in for a line item whose own Shopify product
// type is 'WIG' — every other item's wig_number is left blank ('') rather
// than omitted, so the manager-side table always has a value to render (or
// not) without special-casing missing fields. Not persisted anywhere —
// re-read live from Shopify on every load, same live-read rationale as the
// export's Name column.
router.get('/manager/receiving/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const invRes = await pool.query(
      `SELECT i.*, s.name AS supplier_name, s.types_carrying FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id
       WHERE i.id = $1 AND i.status = 'sent_to_store'`,
      [id]
    );
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invRes.rows[0];
    // Line items are ordered alphabetically by Name (2026-09-28, Hera) —
    // case-insensitive, and a blank/NULL name (rare — only when a row has no
    // CSV name and no supplier-mapping fallback either) sorts to the end
    // instead of first. `id ASC` as the tiebreaker keeps ties (same name, or
    // several blanks) in their original insertion order rather than an
    // unstable/arbitrary one.
    // 2026-11-25: rows the store added (Add Unlisted Item) come first.
    const itemsRes = await pool.query(
      `SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY added_by_store DESC, LOWER(name) ASC NULLS LAST, id ASC`,
      [id]
    );
    const items = itemsRes.rows;

    const supplierCarriesWig = (invoice.types_carrying || []).includes('WIG');
    if (supplierCarriesWig) {
      items.forEach(item => { item.wig_number = ''; });
      const skus = [...new Set(items.map(item => item.sku).filter(Boolean))];
      if (skus.length > 0) {
        const { getShopify, getSession, activeFilter, searchQuote, gqlStringBody } = require('../shopify');
        const session = await getSession();
        const shopify = getShopify();
        const client = new shopify.clients.Graphql({ session });

        // Batched instead of one Shopify request per line item — an
        // invoice with, say, 40 items used to mean 40 sequential
        // round-trips here, and hitting Shopify's GraphQL rate limit partway
        // through added on top of that via shopifyRequest()'s 429 backoff
        // (1s, 2s...), which is what made opening a WIG invoice on the
        // manager side take close to 10 seconds. One OR'd `query` filter
        // (chunked to stay well under Shopify's search-query length limits)
        // resolves a whole invoice's worth of SKUs in a small, constant
        // number of requests instead. The filter itself is passed as a
        // GraphQL variable so no manual string-escaping of SKUs is needed.
        const CHUNK_SIZE = 50;
        const wigNumberBySku = new Map();
        try {
          for (let i = 0; i < skus.length; i += CHUNK_SIZE) {
            const chunk = skus.slice(i, i + CHUNK_SIZE);
            const filter = activeFilter(chunk.map(s => `barcode:${searchQuote(s)}`).join(' OR '));
            const query = `
              query wigNumbers($filter: String!) {
                productVariants(first: ${chunk.length}, query: $filter) {
                  edges { node {
                    barcode
                    product {
                      productType
                      wigNumber: metafield(namespace: "custom", key: "wig_number") { value }
                    }
                  } }
                }
              }
            `;
            const response = await shopifyRequest(client, query, { filter });
            const edges = response?.data?.productVariants?.edges || [];
            edges.forEach(({ node }) => {
              if (node?.barcode && node?.product?.productType === 'WIG') {
                wigNumberBySku.set(node.barcode, node.product.wigNumber?.value || '');
              }
            });
          }
        } catch (e) {
          console.error('GET /manager/receiving/:id: batched wig_number lookup failed:', e.message);
        }
        items.forEach(item => {
          if (item.sku && wigNumberBySku.has(item.sku)) {
            item.wig_number = wigNumberBySku.get(item.sku);
          }
        });
      }
    }

    res.json({ invoice, items });
  } catch (e) {
    console.error('GET /api/po-invoices/manager/receiving/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/po-invoices/manager/receiving/:id/items/:itemId/system-qty
// "Current Qty {n}" in the count modal (2026-10-08, Hera): the live Shopify
// Available quantity of ONE line item's SKU at this invoice's receiving
// location, fetched when the modal opens (not for every item up front when
// the invoice loads — faster page load, and the number is as fresh as the
// moment the manager is counting). Returns { available: null } when the SKU
// has no inventory level at that location; a Shopify failure is a 500 and
// the modal simply omits the line.
router.get('/manager/receiving/:id/items/:itemId/system-qty', async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const r = await pool.query(
      `SELECT it.sku, i.shopify_location_id
       FROM po_invoice_items it JOIN po_invoices i ON i.id = it.invoice_id
       WHERE it.id = $1 AND it.invoice_id = $2`,
      [itemId, id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Item not found' });
    const { sku, shopify_location_id } = r.rows[0];
    if (!sku || !shopify_location_id) return res.json({ available: null });

    const { getShopify, getSession } = require('../shopify');
    const session = await getSession();
    const shopify = getShopify();
    const client = new shopify.clients.Graphql({ session });
    const query = `
      query systemQty($filter: String!, $locationId: ID!) {
        productVariants(first: 1, query: $filter) {
          edges { node {
            inventoryItem {
              inventoryLevel(locationId: $locationId) {
                quantities(names: ["available"]) { name quantity }
              }
            }
          } }
        }
      }
    `;
    const response = await shopifyRequest(client, query, {
      filter: activeFilter(`barcode:${searchQuote(sku)}`),
      locationId: shopify_location_id,
    });
    const level = response?.data?.productVariants?.edges?.[0]?.node?.inventoryItem?.inventoryLevel;
    const available = level ? (level.quantities?.find(q => q.name === 'available')?.quantity ?? 0) : null;
    res.json({ available });
  } catch (e) {
    console.error('GET /api/po-invoices/manager/receiving/:id/items/:itemId/system-qty error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Multi-count history (2026-09-24, Hera). Every modal Submit / Correct
// appends one entry to po_invoice_items.count_history; store_count is then
// recomputed from it (still the ABSOLUTE counted quantity every other part
// of this file reads — buyer view, commit, manager history — so nothing
// downstream changes):
//   - no Correct yet  → sum of every submitted count;
//   - after a Correct → the invoice quantity at that Correct + every count
//     submitted after it (e.g. Correct 10, then Submit 3 → 13). A Correct
//     overrides everything before it, but its entries stay in the history
//     so the green tally bars still show how many times it was counted.
// This intentionally differs from Weekly Inventory Count's computePOH
// (ManagerTaskDetail.js), where a count after Correct restarts from 0.
function computeStoreCount(history) {
  let total = null;
  for (const h of history) {
    if (h.type === 'correct') total = Number(h.value) || 0;
    else if (h.type === 'counted') total = (total || 0) + (Number(h.value) || 0);
    // 'set' (2026-10-08) — the Buyer typed a final Store count on the invoice
    // detail page: an absolute OVERRIDE of everything before it, never added
    // to it. See PATCH /pending/:id/items/:itemId/store-count below.
    else if (h.type === 'set') total = Number(h.value) || 0;
  }
  return total;
}

// PUT / DELETE /api/po-invoices/manager/receiving/:id/items/:itemId/note
// (2026-10-22, Hera) — the store's ONE note on a line item, written from the
// count modal (Note). body { text } (non-empty). Purchasing sees it as a
// blue (i) next to Store Count, text on hover. Saved immediately.
router.put('/manager/receiving/:id/items/:itemId/note', async (req, res) => {
  try {
    const text = String((req.body && req.body.text) || '').trim();
    if (!text) return res.status(400).json({ error: 'Note is empty' });
    const r = await pool.query(
      `UPDATE po_invoice_items SET line_note = $1, line_note_at = NOW() WHERE id = $2 AND invoice_id = $3 RETURNING id, line_note, line_note_at`,
      [text, req.params.itemId, req.params.id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Item not found' });
    await syncHistoryNotes(req.params.id);
    res.json(r.rows[0]);
  } catch (e) {
    console.error('PUT /api/po-invoices/manager/receiving/:id/items/:itemId/note error:', e);
    res.status(500).json({ error: e.message });
  }
});
router.delete('/manager/receiving/:id/items/:itemId/note', async (req, res) => {
  try {
    const r = await pool.query(
      `UPDATE po_invoice_items SET line_note = NULL, line_note_at = NULL WHERE id = $1 AND invoice_id = $2 RETURNING id`,
      [req.params.itemId, req.params.id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Item not found' });
    await syncHistoryNotes(req.params.id);
    res.json({ id: r.rows[0].id, line_note: null, line_note_at: null });
  } catch (e) {
    console.error('DELETE /api/po-invoices/manager/receiving/:id/items/:itemId/note error:', e);
    res.status(500).json({ error: e.message });
  }
});

// PO notes → the store's History snapshot (2026-11-30, Hera). Never throws.
async function syncHistoryNotes(invoiceId) {
  const { syncPoHistoryNotes } = require('./managerHistory');
  await syncPoHistoryNotes(invoiceId);
}

// Store › PO Receiving › History label (2026-10-22, Hera): 'Committed' once
// Purchasing committed the PO, back to 'Submitted' on Undo commit. Never
// throws (history is secondary bookkeeping).
async function setPoHistoryLabel(invoiceId, label) {
  try {
    await pool.query(
      `UPDATE manager_history SET label = $2
        WHERE kind = 'po_invoice' AND (detail->>'invoice_id') = $1::text`,
      [String(invoiceId), label]
    );
  } catch (e) {
    console.error(`Failed to set manager history label for invoice ${invoiceId}:`, e.message);
  }
}

// PATCH /api/po-invoices/manager/receiving/:id/items/:itemId/count
// body: { type: 'counted', value } | { type: 'correct' }   (legacy { count } = counted)
// Saved immediately on every modal submit (not batched until the final
// Submit) so leaving/closing the app mid-count never loses progress.
router.patch('/manager/receiving/:id/items/:itemId/count', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id, itemId } = req.params;
    const type = req.body.type === 'correct' ? 'correct' : 'counted';
    await client.query('BEGIN');
    const cur = await client.query(
      'SELECT * FROM po_invoice_items WHERE id = $1 AND invoice_id = $2 FOR UPDATE',
      [itemId, id]
    );
    if (cur.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Item not found' }); }
    const item = cur.rows[0];
    // A store-added (unlisted) line has no invoice quantity to be "correct" against.
    if (type === 'correct' && item.added_by_store) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This item is not on the invoice — enter the count instead.' });
    }

    let entry;
    if (type === 'correct') {
      entry = { type: 'correct', value: Number(item.quantity) || 0, at: new Date().toISOString() };
    } else {
      const c = parseInt(req.body.value !== undefined ? req.body.value : req.body.count, 10);
      if (isNaN(c) || c < 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Invalid count' }); }
      entry = { type: 'counted', value: c, at: new Date().toISOString() };
    }

    let history = Array.isArray(item.count_history) ? item.count_history : [];
    // An item counted before this feature existed has a store_count but no
    // history — keep that count as the first entry so new counts add to it.
    if (history.length === 0 && item.store_count !== null && item.store_count !== undefined) {
      history = [{ type: 'counted', value: Number(item.store_count), at: null, legacy: true }];
    }
    history = [...history, entry];
    const storeCount = computeStoreCount(history);

    const result = await client.query(
      `UPDATE po_invoice_items SET store_count = $1, count_history = $2::jsonb WHERE id = $3 AND invoice_id = $4 RETURNING *`,
      [storeCount, JSON.stringify(history), itemId, id]
    );
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('PATCH /api/po-invoices/manager/receiving/:id/items/:itemId/count error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// Live Shopify lookup for a store-added "Extra" line (2026-11-25, Hera) —
// used by "Add Unlisted Item" and by Purchasing changing that line's SKU.
// Active variants only. An exact primary barcode wins; otherwise the code must
// be a secondary barcode of exactly one variant, and the primary barcode (=
// Hub's SKU) is returned. Name from custom.name, else product + variant title;
// Supplier ID / Supplier cost from the variant's supplier metafield group named
// after the invoice's supplier, when there is one (else null).
// Returns { error } or { sku, name, code, supplierCost }.
async function lookupUnlistedVariant(typed, supplierNameRaw) {
  const { getMetafieldSettings } = require('../jobs/poSkuUpdater');
  const { groups } = await getMetafieldSettings();
  const productFields = [];
  const variantFields = [];
  const addField = (cfg, alias) => {
    const nk = cfg && cfg.namespaceKey;
    if (!nk || !nk.includes('.')) return;
    const i = nk.indexOf('.');
    const gql = `${alias}: metafield(namespace: ${JSON.stringify(nk.slice(0, i))}, key: ${JSON.stringify(nk.slice(i + 1))}) { value }`;
    (cfg.type === 'product' ? productFields : variantFields).push(gql);
  };
  (groups || []).forEach((g, i) => {
    addField(g && g.name, `grp${i}Name`);
    addField(g && g.code, `grp${i}Code`);
    addField(g && g.cost, `grp${i}Cost`);
  });

  const { getShopify, getSession } = require('../shopify');
  const session = await getSession();
  const shopify = getShopify();
  const gqlClient = new shopify.clients.Graphql({ session });
  const response = await shopifyRequest(gqlClient, `
    query unlistedSku($filter: String!) {
      productVariants(first: 10, query: $filter) {
        edges { node {
          barcode
          title
          customName: metafield(namespace: "custom", key: "name") { value }
          ${variantFields.join('\n')}
          product { title ${productFields.join('\n')} }
        } }
      }
    }
  `, { filter: activeFilter(`barcode:${searchQuote(typed)}`) });
  const all = ((response && response.data && response.data.productVariants && response.data.productVariants.edges) || [])
    .map(e => e.node).filter(n => n && n.barcode);
  const exact = all.filter(n => n.barcode === typed);
  const nodes = exact.length > 0 ? exact : all;
  if (nodes.length === 0) return { error: `SKU ${typed} was not found in Shopify (active products).` };
  if (nodes.length > 1) return { error: `More than one active product has SKU ${typed}.` };
  const v = nodes[0];

  const read = (alias) => {
    const x = (v.product && v.product[alias]) || v[alias];
    return x && x.value !== undefined && x.value !== null ? String(x.value).trim() : '';
  };
  const supplierName = String(supplierNameRaw || '').trim().toLowerCase();
  const gi = supplierName === '' ? -1 : (groups || []).findIndex((g, i) => read(`grp${i}Name`).toLowerCase() === supplierName);
  let code = null;
  let supplierCost = null;
  if (gi >= 0) {
    code = read(`grp${gi}Code`) || null;
    const c = parseFloat(read(`grp${gi}Cost`));
    supplierCost = isNaN(c) ? null : c;
  }
  const name = (v.customName && v.customName.value)
    || [v.product && v.product.title, v.title && v.title !== 'Default Title' ? v.title : null].filter(Boolean).join(' - ')
    || null;
  return { sku: v.barcode, name, code, supplierCost };
}

// POST /api/po-invoices/manager/receiving/:id/items/unlisted
// body: { sku, quantity }   (2026-11-25, Hera) "Add Unlisted Item"
// The store received something the invoice doesn't list. The scanned/typed
// code is looked up live in Shopify (active variants; a secondary barcode
// resolves to the product's primary barcode = Hub's SKU) — it must exist,
// since Commit adds inventory by SKU. Name comes from Shopify; Supplier ID
// and Supplier cost from the variant's supplier metafield group named after
// this invoice's supplier, when there is one (otherwise left blank for
// Purchasing to fill in — a blank cost only skips the cost update at Commit).
// The row: quantity 0 (not on the invoice), store_count = qty with one
// 'counted' history entry (more counts add to it like any other line),
// added_manually + added_by_store = TRUE (pinned, yellow Extra pill on the
// Purchasing side). Refused: invoice not sent_to_store · SKU not found ·
// SKU already on this invoice (count that line instead).
router.post('/manager/receiving/:id/items/unlisted', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const typed = String((req.body && req.body.sku) || '').trim();
    const qty = parseInt(req.body && req.body.quantity, 10);
    if (!typed) return res.status(400).json({ error: 'Enter a SKU' });
    if (isNaN(qty) || qty <= 0 || String(qty) !== String(req.body.quantity).trim()) {
      return res.status(400).json({ error: 'Quantity must be a whole number of 1 or more' });
    }

    const invRes = await pool.query(
      `SELECT i.*, s.name AS supplier_name FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invRes.rows[0];
    if (invoice.status !== 'sent_to_store') return res.status(400).json({ error: 'This invoice is no longer open for counting. Please reload the page.' });

    const found = await lookupUnlistedVariant(typed, invoice.supplier_name);
    if (found.error) return res.status(400).json({ error: found.error });
    const { sku, name, code, supplierCost } = found;

    await client.query('BEGIN');
    // Re-checked inside the transaction: still counting, and this SKU not on
    // the invoice yet (also guards a double tap / two devices).
    const lock = await client.query('SELECT status FROM po_invoices WHERE id = $1 FOR UPDATE', [id]);
    if (!lock.rows[0] || lock.rows[0].status !== 'sent_to_store') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This invoice is no longer open for counting. Please reload the page.' });
    }
    const dup = await client.query('SELECT 1 FROM po_invoice_items WHERE invoice_id = $1 AND sku = $2 LIMIT 1', [id, sku]);
    if (dup.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `SKU ${sku} is already on this invoice — count it there instead.` });
    }
    const history = [{ type: 'counted', value: qty, at: new Date().toISOString(), addedByStore: true }];
    const inserted = await client.query(
      `INSERT INTO po_invoice_items
         (invoice_id, code, sku, name, quantity, raw_cost, supplier_cost_raw, is_missing, quantity_original, raw_cost_original,
          added_manually, added_by_store, store_count, count_history)
       VALUES ($1,$2,$3,$4,0,NULL,$5,FALSE,0,NULL,TRUE,TRUE,$6,$7::jsonb) RETURNING id`,
      [id, code, sku, name, supplierCost, qty, JSON.stringify(history)]
    );
    await recalculateInvoice(client, id);
    await client.query('COMMIT');
    const row = await client.query('SELECT * FROM po_invoice_items WHERE id = $1', [inserted.rows[0].id]);
    res.json(row.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('POST /api/po-invoices/manager/receiving/:id/items/unlisted error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// DELETE /api/po-invoices/manager/receiving/:id/items/:itemId/unlisted
// (2026-11-25) The store takes back a line it added by mistake with "Add
// Unlisted Item" — only that kind of line, only while still counting.
router.delete('/manager/receiving/:id/items/:itemId/unlisted', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id, itemId } = req.params;
    await client.query('BEGIN');
    const inv = await client.query('SELECT status FROM po_invoices WHERE id = $1 FOR UPDATE', [id]);
    if (!inv.rows[0] || inv.rows[0].status !== 'sent_to_store') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This invoice is no longer open for counting. Please reload the page.' });
    }
    const del = await client.query(
      'DELETE FROM po_invoice_items WHERE id = $1 AND invoice_id = $2 AND added_by_store = TRUE RETURNING id',
      [itemId, id]
    );
    if (del.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Only items added by the store can be removed.' });
    }
    await recalculateInvoice(client, id);
    await client.query('COMMIT');
    res.json({ removed: del.rows[0].id });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('DELETE /api/po-invoices/manager/receiving/:id/items/:itemId/unlisted error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// PATCH /api/po-invoices/pending/:id/items/:itemId/store-count
// body: { count }
// Buyer-side edit of the Store count column (2026-10-08, Hera): the typed
// number REPLACES the current store_count — it is the new final total, not
// something added on top. The Buyer's edit used to go through the manager's
// additive count endpoint above (as a legacy { count } = 'counted' entry),
// so changing 6 to 9 produced 6 + 9 = 15. The old history is kept; a 'set'
// entry is appended and computeStoreCount() treats it as an absolute override.
router.patch('/pending/:id/items/:itemId/store-count', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id, itemId } = req.params;
    const value = parseInt(req.body.count, 10);
    if (isNaN(value) || value < 0) return res.status(400).json({ error: 'Invalid count' });
    await client.query('BEGIN');
    const cur = await client.query(
      'SELECT * FROM po_invoice_items WHERE id = $1 AND invoice_id = $2 FOR UPDATE',
      [itemId, id]
    );
    if (cur.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Item not found' }); }
    const item = cur.rows[0];

    let history = Array.isArray(item.count_history) ? item.count_history : [];
    if (history.length === 0 && item.store_count !== null && item.store_count !== undefined) {
      history = [{ type: 'counted', value: Number(item.store_count), at: null, legacy: true }];
    }
    history = [...history, { type: 'set', value, at: new Date().toISOString() }];
    const storeCount = computeStoreCount(history);

    const result = await client.query(
      `UPDATE po_invoice_items SET store_count = $1, count_history = $2::jsonb WHERE id = $3 AND invoice_id = $4 RETURNING *`,
      [storeCount, JSON.stringify(history), itemId, id]
    );
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('PATCH /api/po-invoices/pending/:id/items/:itemId/store-count error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /api/po-invoices/manager/receiving/:id/items/mark-correct
// body: { itemIds: [id, id, ...] }
// Desktop-only bulk version of the single-item { type: 'correct' } PATCH
// above ("Mark all Correct" / "Mark selected Correct" on the manager
// counting page) — same per-item logic (append a 'correct' entry to
// count_history, recompute store_count via computeStoreCount), just looped
// over every id in one request/transaction instead of one popup submit at
// a time. Unknown/missing item ids are silently skipped rather than
// failing the whole batch, since the id list comes from the client's own
// current view of the invoice.
router.post('/manager/receiving/:id/items/mark-correct', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const itemIds = Array.isArray(req.body.itemIds) ? req.body.itemIds : [];
    if (itemIds.length === 0) {
      client.release();
      return res.status(400).json({ error: 'No items selected' });
    }
    await client.query('BEGIN');
    const updated = [];
    for (const itemId of itemIds) {
      const cur = await client.query(
        'SELECT * FROM po_invoice_items WHERE id = $1 AND invoice_id = $2 FOR UPDATE',
        [itemId, id]
      );
      if (cur.rows.length === 0) continue;
      const item = cur.rows[0];
      // 2026-11-25: a store-added (unlisted) line has no invoice quantity —
      // Mark Correct would set its count to 0, so it is left as counted.
      if (item.added_by_store) continue;

      const entry = { type: 'correct', value: Number(item.quantity) || 0, at: new Date().toISOString() };
      let history = Array.isArray(item.count_history) ? item.count_history : [];
      if (history.length === 0 && item.store_count !== null && item.store_count !== undefined) {
        history = [{ type: 'counted', value: Number(item.store_count), at: null, legacy: true }];
      }
      history = [...history, entry];
      const storeCount = computeStoreCount(history);

      const result = await client.query(
        `UPDATE po_invoice_items SET store_count = $1, count_history = $2::jsonb WHERE id = $3 AND invoice_id = $4 RETURNING *`,
        [storeCount, JSON.stringify(history), itemId, id]
      );
      updated.push(result.rows[0]);
    }
    await client.query('COMMIT');
    res.json({ items: updated });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('POST /api/po-invoices/manager/receiving/:id/items/mark-correct error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /api/po-invoices/manager/receiving/:id/items/:itemId/reset
// Count modal's red Reset button (2026-10-05, Hera): wipes this line item's
// whole count history and store_count, putting it back to the never-counted
// state — same two columns the invoice-level reset (store_count = NULL,
// count_history = '[]') clears for every item at once.
router.post('/manager/receiving/:id/items/:itemId/reset', async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const result = await pool.query(
      `UPDATE po_invoice_items SET store_count = NULL, count_history = '[]'::jsonb
       WHERE id = $1 AND invoice_id = $2 RETURNING *`,
      [itemId, id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Item not found' });
    res.json(result.rows[0]);
  } catch (e) {
    console.error('POST /api/po-invoices/manager/receiving/:id/items/:itemId/reset error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/po-invoices/manager/receiving/:id/submit
// 'sent_to_store' → 'store_counted' (green pill on the buyer side). Requires
// every line item to have a store_count already (each already persisted by
// the PATCH above as the manager worked through them).
router.post('/manager/receiving/:id/submit', async (req, res) => {
  try {
    const { id } = req.params;
    const itemsRes = await pool.query('SELECT id, store_count FROM po_invoice_items WHERE invoice_id = $1', [id]);
    if (itemsRes.rows.length === 0 || itemsRes.rows.some(it => it.store_count === null)) {
      return res.status(400).json({ error: 'Not all line items have been counted yet' });
    }
    const result = await pool.query(
      `UPDATE po_invoices SET status = 'store_counted', store_counted_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'sent_to_store' RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) return res.status(400).json({ error: 'Invoice not found or not in a countable state' });
    const invoice = result.rows[0];

    // Freeze a snapshot of this invoice's counts for the manager's own
    // History (PO Receiving page) — see server/routes/managerHistory.js.
    // Independent of whatever happens to this invoice afterward (buyer
    // commit, eventual deletion once committed and past the 200-invoice
    // retention cap). A failure here is logged only — it must never block
    // the manager's actual submit.
    try {
      const supplierRes = await pool.query(
        'SELECT name, types_carrying FROM po_suppliers WHERE id = $1',
        [invoice.supplier_id]
      );
      const supplier = supplierRes.rows[0] || {};
      const fullItemsRes = await pool.query(
        'SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC',
        [id]
      );
      const items = fullItemsRes.rows;
      await attachPoWigNumbers(items, supplier.types_carrying);

      const { insertManagerHistory } = require('./managerHistory');
      await insertManagerHistory({
        kind: 'po_invoice',
        location: invoice.location,
        ref_no: invoice.po_number || invoice.invoice_number,
        label: 'Submitted',
        summary: { supplier_name: supplier.name || '' },
        detail: {
          // invoice_id lets the manager's History detail page reuse the
          // existing GET /:id/export-pdf route (Hera confirmed Export PDF
          // should stay available there) — that route reads live
          // po_invoice_items by invoice id, same as it always has, rather
          // than from this frozen snapshot.
          invoice_id: invoice.id,
          po_number: invoice.po_number,
          invoice_number: invoice.invoice_number,
          supplier_name: supplier.name || '',
          location: invoice.location,
          // PO notes kept for the store's History (2026-11-30, Hera); later
          // changes are copied in by syncPoHistoryNotes (managerHistory.js).
          manager_note: invoice.manager_note || null,
          manager_note_at: invoice.manager_note_at || null,
          buyer_note: invoice.buyer_note || null,
          buyer_note_at: invoice.buyer_note_at || null,
          notes_synced: true,
          items,
        },
      });
    } catch (histErr) {
      console.error(`Failed to record manager history for invoice ${id} submit:`, histErr.message);
    }

    res.json(result.rows[0]);
  } catch (e) {
    console.error('POST /api/po-invoices/manager/receiving/:id/submit error:', e);
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/po-invoices/pending — body: { ids: [...] }
// Deletable from 'pending' (the ordinary Commit Later / not-yet-processed
// case) and from 'store_counted' (Hera's spec: a fully counted invoice can
// still be discarded outright). NOT deletable from 'sent_to_store' — that
// one has to go through Cancel Store Task first (see below), since deleting
// it outright would leave the manager mid-count with no invoice to submit.
router.delete('/pending', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!ids || ids.length === 0) return res.status(400).json({ error: 'No ids provided' });
    // 2026-10-21 (Hera): say which ones were NOT deleted (and why) instead of
    // answering plain "success" — the list page shows it to the user.
    const del = await pool.query(
      `DELETE FROM po_invoices WHERE id = ANY($1) AND status IN ('pending', 'store_counted') RETURNING id`, [ids]
    );
    const deleted = del.rows.map(r => r.id);
    const left = await pool.query(
      `SELECT id, po_number, invoice_number, status FROM po_invoices WHERE id = ANY($1)`, [ids]
    );
    res.json({
      success: true,
      deleted,
      skipped: left.rows.map(r => ({ id: r.id, po_number: r.po_number || r.invoice_number, status: r.status })),
    });
  } catch (e) {
    console.error('DELETE /api/po-invoices/pending error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/po-invoices/pending/:id/cancel-store-task
// 'sent_to_store' → 'pending', as if it had never been sent — for a buyer's
// manual mistake or a change of plan, no store cooperation needed. Any
// counting the manager has already entered is discarded (store_count reset
// to NULL on every line item), since a re-sent invoice should start its
// count from scratch, not resume a stale one.
router.post('/pending/:id/cancel-store-task', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE po_invoices SET status = 'pending', sent_to_store_at = NULL, updated_at = NOW()
       WHERE id = $1 AND status = 'sent_to_store' RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invoice not found, or not in a state that can be cancelled' });
    }
    await client.query(`UPDATE po_invoice_items SET store_count = NULL, count_history = '[]'::jsonb WHERE invoice_id = $1`, [id]);
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('POST /api/po-invoices/pending/:id/cancel-store-task error:', e);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ─── Commit ───────────────────────────────────────────────────────────────

async function getVariantSnapshot(client, barcode) {
  const query = `
    query getVariant($barcode: String!) {
      productVariants(first: 1, query: $barcode) {
        edges {
          node {
            id
            inventoryItem {
              id
              unitCost { amount }
              inventoryLevels(first: 50, includeInactive: true) {
                edges { node { quantities(names: ["available"]) { name quantity } } }
              }
            }
          }
        }
      }
    }
  `;
  const response = await shopifyRequest(client, query, { barcode: activeFilter(`barcode:${searchQuote(barcode)}`) });
  const node = response?.data?.productVariants?.edges?.[0]?.node;
  if (!node) return null;
  const currentQty = (node.inventoryItem.inventoryLevels?.edges || [])
    .reduce((sum, e) => sum + (e.node.quantities.find(q => q.name === 'available')?.quantity || 0), 0);
  const currentCost = node.inventoryItem.unitCost?.amount ? Number(node.inventoryItem.unitCost.amount) : 0;
  return { inventoryItemId: node.inventoryItem.id, currentQty, currentCost };
}

// Commits a single invoice: updates Shopify cost (moving weighted average,
// skipped entirely for promotional invoices) and adds the received quantity
// to the specified location. Throws on any blocking condition or Shopify error.
// Promotional invoices are excluded from both the Shopify moving weighted
// average AND this supplier's own average_cost (cost_sum/cost_count) — but
// last_cost still reflects the most recent cost received, promotional or
// not, since it's meant to show "what did we last pay", not "what should
// count toward the average".
// Receiving location guard (2026-11-23, Hera — after OTT03 was deleted in
// Shopify and merged into OTT01). Every PO keeps the Shopify location id it
// was created with. Commit / Undo change the cost FIRST and the inventory at
// that location second, so a location that no longer exists made the first
// line's cost change and then the inventory step fail — and every retry
// changed the cost again. Now the location is checked before ANY line is
// written: missing or deactivated → the commit / undo stops with nothing
// changed in Shopify.
async function assertReceivingLocation(client, invoice) {
  const name = invoice.location || 'the receiving location';
  if (!invoice.shopify_location_id) {
    throw new Error(`Receiving location ${name} has no Shopify location. Nothing was changed.`);
  }
  const resp = await shopifyRequest(client, `
    query poReceivingLocation($id: ID!) {
      location(id: $id) { id name isActive }
    }
  `, { id: invoice.shopify_location_id });
  const loc = resp?.data?.location;
  if (!loc) {
    throw new Error(`Receiving location ${name} no longer exists in Shopify. Nothing was changed.`);
  }
  if (loc.isActive === false) {
    throw new Error(`Receiving location ${name} is deactivated in Shopify. Nothing was changed.`);
  }
}

async function commitInvoice(invoiceId) {
  const invRes = await pool.query('SELECT * FROM po_invoices WHERE id = $1', [invoiceId]);
  if (invRes.rows.length === 0) throw new Error('Invoice not found');
  const invoice = invRes.rows[0];
  if (invoice.status === 'committed' || invoice.status === 'archived') return { alreadyCommitted: true };
  // Deliberately NOT blocked on 'sent_to_store': the buyer can commit at any
  // time regardless of whether the manager has counted it yet — commitInvoice
  // already falls back to item.quantity when store_count is still null (see
  // actualQty below), so an uncounted invoice commits using the original
  // invoice quantities, same as before this feature existed.
  if (invoice.has_missing_sku) throw new Error('Invoice has line item(s) missing SKU');
  if (invoice.has_sku_collision) throw new Error('Invoice has line item(s) with a SKU collision');
  // has_missing_cost no longer blocks commit — a line item with no cost
  // source still receives its inventory quantity, it just skips the cost
  // (and average-cost) update below, same as a promotional invoice does.

  const itemsRes = await pool.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1', [invoiceId]);
  const items = itemsRes.rows;

  const { getShopify, getSession } = require('../shopify');
  const session = await getSession();
  const shopify = getShopify();
  const client = new shopify.clients.Graphql({ session });

  // Location still there? Checked before any line is written (2026-11-23).
  await assertReceivingLocation(client, invoice);

  for (const item of items) {
    // Resumability: if a previous attempt at this commit already applied this
    // item's Shopify changes before failing partway through, skip it now so
    // it isn't double-applied (inventory added twice, average cost skewed).
    if (item.committed) continue;

    // Heartbeat (see isCommitLockLive) — before AND after each item, so the
    // longest gap between beats is one item's worth of Shopify calls.
    await touchCommitHeartbeat(invoiceId);

    const snapshot = await getVariantSnapshot(client, item.sku);
    if (!snapshot) throw new Error(`SKU ${item.sku}: inventory item not found in Shopify`);

    // If the manager counted this item (store_count is not null), the count
    // reflects what was physically received and overrides the original
    // invoice quantity for both the cost-averaging math and the actual
    // inventory adjustment. store_count of 0 is a legitimate real count
    // (nothing received), so it must NOT fall back to item.quantity.
    const actualQty = (item.store_count !== null && item.store_count !== undefined)
      ? item.store_count
      : item.quantity;

    const hasCost = item.effective_cost !== null && item.effective_cost !== undefined;

    // Undo commit (2026-10-09): record what this item's commit is about to
    // change — BEFORE any Shopify write, and only once (undo_recorded), so a
    // retry after a crash mid-item keeps the original pre-commit values
    // instead of re-recording already-modified ones. A promotional invoice
    // (or an item with no cost) never touches cost, so cost_changed stays
    // FALSE and undo only subtracts the inventory.
    if (!item.undo_recorded) {
      const costWillChange = !invoice.is_promotional && hasCost;
      const nameRes = await pool.query(
        'SELECT name FROM po_supplier_skus WHERE supplier_id = $1 AND sku = $2 LIMIT 1',
        [invoice.supplier_id, item.sku]
      );
      await pool.query(
        `UPDATE po_invoice_items
         SET undo_recorded = TRUE, committed_qty = $1, cost_changed = $2, cost_before = $3, name_before = $4
         WHERE id = $5`,
        [actualQty, costWillChange, costWillChange ? snapshot.currentCost : null, nameRes.rows[0]?.name ?? null, item.id]
      );
    }

    if (!invoice.is_promotional && hasCost) {
      const totalQty = snapshot.currentQty + actualQty;
      const newCost = totalQty > 0
        ? (snapshot.currentQty * snapshot.currentCost + actualQty * Number(item.effective_cost)) / totalQty
        : Number(item.effective_cost);

      const costResp = await shopifyRequest(client, `
        mutation updateCost($id: ID!, $input: InventoryItemInput!) {
          inventoryItemUpdate(id: $id, input: $input) {
            inventoryItem { id }
            userErrors { field message }
          }
        }
      `, { id: snapshot.inventoryItemId, input: { cost: newCost } });
      const costErrors = costResp?.data?.inventoryItemUpdate?.userErrors || [];
      if (costErrors.length > 0) {
        throw new Error(`SKU ${item.sku}: cost update failed — ${costErrors.map(e => e.message).join('; ')}`);
      }
    }

    // po_supplier_skus write-back — cost bookkeeping (last_cost/cost_sum/
    // cost_count) was dropped from this table entirely; all that's left to
    // keep fresh here is name. Keyed by sku, not code: name is a property of
    // the physical SKU, and code can now legitimately be shared by several
    // SKUs of the same product.
    await pool.query(
      `UPDATE po_supplier_skus SET name = $1, updated_at = NOW() WHERE supplier_id = $2 AND sku = $3`,
      [item.name, invoice.supplier_id, item.sku]
    );

    // A store-counted item with an actual count of 0 (nothing received)
    // needs no inventory change at all — skip the mutation rather than
    // sending a no-op delta of 0.
    if (actualQty !== 0) {
      // As of API version 2026-04, Shopify also requires an idempotency key
      // via the @idempotent directive on this mutation (separate breaking
      // change from changeFromQuantity above — see Shopify changelog "Making
      // idempotency mandatory for inventory adjustments and refund
      // mutations"). A fresh UUID per call is correct here: this is a
      // genuinely new inventory change each time, not a retry of a prior one.
      const invResp = await shopifyRequest(client, `
        mutation adjustInventory($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
          inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
            inventoryAdjustmentGroup { id }
            userErrors { field message code }
          }
        }
      `, {
        input: {
          reason: 'received',
          name: 'available',
          changes: [{
            inventoryItemId: snapshot.inventoryItemId,
            locationId: invoice.shopify_location_id,
            delta: actualQty,
            // Shopify made this argument required as of API version 2026-04
            // (compare-and-swap protection against concurrent inventory
            // writes). snapshot.currentQty is a sum across ALL locations
            // (needed for the weighted-average cost math above), not the
            // quantity at this specific invoice.shopify_location_id, so it
            // can't be reused here without a second, location-scoped query.
            // Passing null opts out of the compare-and-swap check, which is
            // exactly the pre-2026-04 behavior this app already relied on —
            // no functional change, just unblocks the mutation.
            changeFromQuantity: null,
          }],
        },
        idempotencyKey: crypto.randomUUID(),
      });
      const invErrors = invResp?.data?.inventoryAdjustQuantities?.userErrors || [];
      if (invErrors.length > 0) {
        throw new Error(`SKU ${item.sku}: inventory adjustment failed — ${invErrors.map(e => e.message).join('; ')}`);
      }
    }

    // Mark this item done immediately so a mid-loop failure on a later item
    // leaves an accurate record of what has already been applied to Shopify.
    await pool.query(`UPDATE po_invoice_items SET committed = TRUE WHERE id = $1`, [item.id]);
    await touchCommitHeartbeat(invoiceId);
  }

  // Every invoice auto-archives on commit now (item 9) — no separate manual
  // archive step. 'committed' is still written and checked everywhere else
  // as a permanent legacy synonym for pre-existing rows; going forward this
  // is the only place that ever sets the status on commit, and it now goes
  // straight to 'archived'.
  //
  // Undo commit (2026-10-09): one shared timestamp for committed_at and the
  // supplier's last_committed_at, so undo can tell whether the supplier's
  // value is still the one THIS commit wrote. `undoable` only if every line
  // item has its pre-commit values recorded — an invoice whose earlier items
  // were committed by the pre-feature code (then resumed after deploy) can't
  // be fully undone.
  const committedAt = new Date();
  const supRes = await pool.query('SELECT last_committed_at FROM po_suppliers WHERE id = $1', [invoice.supplier_id]);
  const supplierPrev = supRes.rows[0]?.last_committed_at ?? null;
  const unrecorded = await pool.query(
    'SELECT 1 FROM po_invoice_items WHERE invoice_id = $1 AND undo_recorded = FALSE LIMIT 1', [invoiceId]
  );
  await pool.query(
    `UPDATE po_invoices
     SET status = 'archived', committed_at = $1, undoable = $2, status_before_commit = $3, supplier_last_committed_before = $4
     WHERE id = $5`,
    [committedAt, unrecorded.rows.length === 0, invoice.status, supplierPrev, invoiceId]
  );
  await pool.query('UPDATE po_suppliers SET last_committed_at = $1 WHERE id = $2', [committedAt, invoice.supplier_id]);
  await setPoHistoryLabel(invoiceId, 'Committed'); // Store's PO Receiving History (2026-10-22)

  // Retention is now time-based (90 days, item 10) instead of the old
  // 200-row cap — see cleanupExpiredArchived(), run lazily on every read of
  // GET /pending instead of inline here.

  return { success: true };
}

// A commit that's been sitting in `committing = TRUE` longer than this is
// treated as abandoned (e.g. the server restarted mid-commit, such as a
// Render redeploy) rather than genuinely in progress, and can be reclaimed
// by a fresh commit request. Safe to reclaim: po_invoice_items.committed is
// per-item and already-applied items are skipped on the retry (see
// commitInvoice above), so reclaiming a stale lock never re-applies a
// Shopify change that already went through.
const COMMIT_STALE_MS = 5 * 60 * 1000;

// commit_started_at is now a heartbeat, not just a start time:
// commitInvoice() refreshes it around every line item, so "older than
// COMMIT_STALE_MS" means "no progress for that long", not "running for that
// long" — a legitimately long commit (hundreds of items) never looks stale.
function isCommitLockLive(invoice) {
  if (!invoice.committing) return false;
  const t = invoice.commit_started_at ? new Date(invoice.commit_started_at).getTime() : 0;
  return Date.now() - t < COMMIT_STALE_MS;
}

async function touchCommitHeartbeat(invoiceId) {
  try {
    await pool.query('UPDATE po_invoices SET commit_started_at = NOW() WHERE id = $1', [invoiceId]);
  } catch (e) {
    console.error(`Commit heartbeat failed for invoice ${invoiceId}:`, e.message);
  }
}

// Attempts to acquire the commit lock on an invoice. Returns one of:
//   { ok: true }               — lock acquired, caller may now run commitInvoice
//   { alreadyCommitted: true } — nothing to do, invoice is already committed
//   { busy: true, reason }     — another commit is genuinely in progress right now
// Throws if the invoice doesn't exist.
async function acquireInvoiceCommitLock(id) {
  const invRes = await pool.query('SELECT status, committing, commit_started_at FROM po_invoices WHERE id = $1', [id]);
  if (invRes.rows.length === 0) throw new Error('Invoice not found');
  const invoice = invRes.rows[0];

  if (invoice.status === 'committed' || invoice.status === 'archived') return { alreadyCommitted: true };

  if (invoice.committing) {
    const startedAt = invoice.commit_started_at ? new Date(invoice.commit_started_at).getTime() : 0;
    if (Date.now() - startedAt < COMMIT_STALE_MS) {
      return { busy: true, reason: 'This invoice is already being committed — please wait for it to finish.' };
    }
    // Stale lock (server likely restarted mid-commit) — safe to reclaim, see
    // COMMIT_STALE_MS comment above.
  }

  await pool.query(
    `UPDATE po_invoices SET committing = TRUE, commit_started_at = NOW(), commit_error = NULL WHERE id = $1`,
    [id]
  );
  return { ok: true };
}

// The actual commit work, run in the background (not awaited by the route
// handlers below) so the request can return immediately and the frontend can
// poll GET /pending/:id (single invoice) or GET /pending (bulk list) for
// live progress — driven off po_invoice_items.committed per item — instead
// of blocking on one long request. Always clears the `committing` lock when
// done, even on failure, so the Commit button isn't left permanently
// disabled; on failure the error is persisted on the invoice (commit_error)
// so it's still visible to whoever opens it later, even after the
// background job has finished and everyone has left the page.
async function runInvoiceCommit(id) {
  try {
    await commitInvoice(id);
    await pool.query(`UPDATE po_invoices SET committing = FALSE, commit_error = NULL WHERE id = $1`, [id]);
  } catch (e) {
    console.error(`runInvoiceCommit error for invoice ${id}:`, e.message);
    await pool.query(`UPDATE po_invoices SET committing = FALSE, commit_error = $1 WHERE id = $2`, [e.message, id])
      .catch(err => console.error(`Failed to clear committing flag for invoice ${id}:`, err.message));
  }
}

// POST /api/po-invoices/pending/:id/commit — starts a commit and returns
// immediately; the frontend polls GET /api/po-invoices/pending/:id
// (committing / commit_error / items[].committed) for progress. See
// runInvoiceCommit above for the actual work.
router.post('/pending/:id/commit', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const lock = await acquireInvoiceCommitLock(id);
    if (lock.alreadyCommitted) return res.json({ alreadyCommitted: true });
    if (lock.busy) return res.status(409).json({ error: lock.reason });

    res.json({ started: true });

    runInvoiceCommit(id); // fire-and-forget — intentionally not awaited
  } catch (e) {
    console.error('POST /api/po-invoices/pending/:id/commit error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/po-invoices/pending/commit-many — body: { ids: [...] }
// Acquires the commit lock for every eligible invoice up front, responds
// immediately, then runs the acquired commits sequentially in the
// background. The frontend polls GET /api/po-invoices/pending (committing /
// commit_error / committed_count / item_count per row) for live progress —
// see runInvoiceCommit above for the actual work.
router.post('/pending/commit-many', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!ids || ids.length === 0) return res.status(400).json({ error: 'No ids provided' });

    const acquired = [];
    const rejected = [];
    for (const id of ids) {
      try {
        const lock = await acquireInvoiceCommitLock(id);
        if (lock.ok) {
          acquired.push(id);
        } else if (lock.busy) {
          const numRes = await pool.query('SELECT invoice_number FROM po_invoices WHERE id = $1', [id]);
          rejected.push({ id, invoiceNumber: numRes.rows[0]?.invoice_number || id, reason: lock.reason });
        }
        // alreadyCommitted: nothing to do, not worth reporting as rejected.
      } catch (e) {
        rejected.push({ id, invoiceNumber: id, reason: e.message });
      }
    }

    res.json({ started: true, ids: acquired, rejected });

    // Fire-and-forget: run the acquired commits sequentially in the
    // background (matches the previous synchronous behavior's ordering/rate
    // assumptions — not parallelized).
    (async () => {
      for (const id of acquired) {
        await runInvoiceCommit(id);
      }
    })();
  } catch (e) {
    console.error('POST /api/po-invoices/pending/commit-many error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Dry Commit (2026-12-15, Hera) ────────────────────────────────────────
// POST /api/po-invoices/pending/dry-commit  { ids }
// Read-only: nothing is written to Shopify or to the DB. Returns, per
// (receiving location, SKU), the invoice quantity the selected POs would add
// if committed — so the buyer can add it to an inventory CSV for the PO
// Skill without a real commit (which would set off back-in-stock notices).
// Uses the invoice quantity (not store_count), skips lines already committed
// (partial commit) and committed / archived POs. Each barcode is looked up in
// Shopify (same active-product filter as commit) to get the variant SKU the
// inventory CSV uses.
router.post('/pending/dry-commit', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (ids.length === 0) return res.status(400).json({ error: 'No ids provided' });

    const invRes = await pool.query(
      `SELECT id, po_number, invoice_number, location, status FROM po_invoices WHERE id = ANY($1)`,
      [ids]
    );
    const used = [];
    const skipped = [];
    invRes.rows.forEach(inv => {
      if (inv.status === 'committed' || inv.status === 'archived') {
        skipped.push({ id: inv.id, po_number: inv.po_number || inv.invoice_number, reason: 'already committed' });
      } else {
        used.push(inv);
      }
    });
    const invById = new Map(used.map(inv => [inv.id, inv]));

    const itemsRes = used.length === 0 ? { rows: [] } : await pool.query(
      `SELECT invoice_id, sku, quantity FROM po_invoice_items
        WHERE invoice_id = ANY($1) AND committed IS NOT TRUE`,
      [used.map(inv => inv.id)]
    );

    const lineMap = new Map(); // `${location}\u0000${sku}` → line
    const noSku = [];
    itemsRes.rows.forEach(item => {
      const inv = invById.get(item.invoice_id);
      const qty = Number(item.quantity) || 0;
      if (!inv || qty === 0) return;
      const sku = String(item.sku || '').trim();
      const poNumber = inv.po_number || inv.invoice_number;
      if (!sku) { noSku.push({ po_number: poNumber, location: inv.location, qty }); return; }
      const key = `${inv.location}\u0000${sku}`;
      if (!lineMap.has(key)) lineMap.set(key, { location: inv.location, barcode: sku, qty: 0, poNumbers: [] });
      const line = lineMap.get(key);
      line.qty += qty;
      if (!line.poNumbers.includes(poNumber)) line.poNumbers.push(poNumber);
    });
    const lines = [...lineMap.values()];

    // Barcode → Shopify variant SKU (the inventory CSV's "Product variant SKU").
    const barcodes = [...new Set(lines.map(l => l.barcode))];
    const variantSkuByBarcode = new Map();
    if (barcodes.length > 0) {
      const { getShopify, getSession } = require('../shopify');
      const session = await getSession();
      const shopify = getShopify();
      const client = new shopify.clients.Graphql({ session });
      const CHUNK_SIZE = 50;
      for (let i = 0; i < barcodes.length; i += CHUNK_SIZE) {
        const chunk = barcodes.slice(i, i + CHUNK_SIZE);
        const filter = activeFilter(chunk.map(b => `barcode:${searchQuote(b)}`).join(' OR '));
        const response = await shopifyRequest(client, `
          query dryCommitSkus($filter: String!) {
            productVariants(first: 250, query: $filter) {
              edges { node { barcode sku } }
            }
          }
        `, { filter });
        (response?.data?.productVariants?.edges || []).forEach(({ node }) => {
          const b = String(node?.barcode || '').trim();
          if (b && !variantSkuByBarcode.has(b)) variantSkuByBarcode.set(b, String(node.sku || '').trim());
        });
      }
    }
    lines.forEach(l => {
      l.found = variantSkuByBarcode.has(l.barcode);
      l.variantSku = l.found ? variantSkuByBarcode.get(l.barcode) : '';
    });

    res.json({
      invoices: used.map(inv => ({ id: inv.id, po_number: inv.po_number || inv.invoice_number, location: inv.location })),
      skipped,
      lines,
      noSku,
    });
  } catch (e) {
    console.error('POST /api/po-invoices/pending/dry-commit error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Undo commit ──────────────────────────────────────────────────────────
// (2026-10-09, Hera) Reverses a committed invoice as if it never happened:
//   - inventory: subtracts item.committed_qty at the invoice's location (a
//     negative adjustment — nothing about the previous stock is needed, and
//     going negative if units were sold in the meantime is accepted);
//   - cost: writes item.cost_before back unconditionally (only for items
//     whose commit actually changed it — never for a promotional invoice or a
//     cost-less item) — no check for changes made since the commit;
//   - po_supplier_skus.name back to item.name_before;
//   - supplier.last_committed_at back to what it was — but only if it is
//     still the value this commit wrote (a later commit's timestamp stays);
//   - the invoice returns to the status it had before the commit, items keep
//     their counts but are marked not committed again.
// Runs in the background like commit: lock = undoing, heartbeat =
// undo_started_at, per-item resumability = item.committed flips back to FALSE
// right after each item is reversed. Only invoices with `undoable` (committed
// after this feature shipped) can be undone; the window is simply "still
// exists" (90-day retention, see cleanupExpiredArchived).

// Deterministic UUID so a retried undo of the same item (crash between the
// Shopify call and the committed=FALSE write) re-sends the SAME idempotency
// key and Shopify doesn't apply the subtraction twice.
function deterministicUuid(seed) {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function touchUndoHeartbeat(invoiceId) {
  try {
    await pool.query('UPDATE po_invoices SET undo_started_at = NOW() WHERE id = $1', [invoiceId]);
  } catch (e) {
    console.error(`Undo heartbeat failed for invoice ${invoiceId}:`, e.message);
  }
}

// Atomic acquire. Returns { ok: true } or { error } (human-readable reason).
async function acquireUndoLock(id) {
  const got = await pool.query(
    `UPDATE po_invoices SET undoing = TRUE, undo_started_at = NOW(), undo_error = NULL
     WHERE id = $1 AND status = 'archived' AND undoable = TRUE AND committing = FALSE
       AND (undoing = FALSE OR undo_started_at IS NULL OR undo_started_at < NOW() - INTERVAL '${COMMIT_STALE_MS / 1000} seconds')
     RETURNING id`,
    [id]
  );
  if (got.rows.length > 0) return { ok: true };
  const cur = await pool.query('SELECT status, undoable, undoing FROM po_invoices WHERE id = $1', [id]);
  if (cur.rows.length === 0) throw new Error('Invoice not found');
  const inv = cur.rows[0];
  if (inv.status !== 'archived') return { error: 'This invoice is not committed.' };
  if (!inv.undoable) return { error: 'This invoice was committed before Undo was available, so it cannot be undone.' };
  if (inv.undoing) return { error: 'This invoice is already being undone — please wait for it to finish.' };
  return { error: 'This invoice cannot be undone right now.' };
}

async function undoInvoiceCommit(invoiceId) {
  const invRes = await pool.query('SELECT * FROM po_invoices WHERE id = $1', [invoiceId]);
  if (invRes.rows.length === 0) throw new Error('Invoice not found');
  const invoice = invRes.rows[0];
  const committedAtMs = new Date(invoice.committed_at).getTime();

  const itemsRes = await pool.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC', [invoiceId]);

  const { getShopify, getSession } = require('../shopify');
  const session = await getSession();
  const shopify = getShopify();
  const client = new shopify.clients.Graphql({ session });

  // Undo writes cost and inventory too — same location check first (2026-11-23).
  await assertReceivingLocation(client, invoice);

  for (const item of itemsRes.rows) {
    // Not committed = already undone by an earlier (interrupted) attempt.
    if (!item.committed) continue;
    await touchUndoHeartbeat(invoiceId);
    if (!item.undo_recorded) throw new Error(`SKU ${item.sku}: no pre-commit record, cannot undo`);

    const qty = Number(item.committed_qty) || 0;
    if (item.cost_changed || qty !== 0) {
      const snapshot = await getVariantSnapshot(client, item.sku);
      if (!snapshot) throw new Error(`SKU ${item.sku}: inventory item not found in Shopify`);

      if (item.cost_changed) {
        const costResp = await shopifyRequest(client, `
          mutation restoreCost($id: ID!, $input: InventoryItemInput!) {
            inventoryItemUpdate(id: $id, input: $input) {
              inventoryItem { id }
              userErrors { field message }
            }
          }
        `, { id: snapshot.inventoryItemId, input: { cost: Number(item.cost_before) } });
        const costErrors = costResp?.data?.inventoryItemUpdate?.userErrors || [];
        if (costErrors.length > 0) {
          throw new Error(`SKU ${item.sku}: cost restore failed — ${costErrors.map(e => e.message).join('; ')}`);
        }
      }

      if (qty !== 0) {
        const invResp = await shopifyRequest(client, `
          mutation undoInventory($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
            inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
              inventoryAdjustmentGroup { id }
              userErrors { field message code }
            }
          }
        `, {
          input: {
            reason: 'correction',
            name: 'available',
            changes: [{
              inventoryItemId: snapshot.inventoryItemId,
              locationId: invoice.shopify_location_id,
              delta: -qty,
              changeFromQuantity: null,
            }],
          },
          idempotencyKey: deterministicUuid(`undo:${item.id}:${committedAtMs}`),
        });
        const invErrors = invResp?.data?.inventoryAdjustQuantities?.userErrors || [];
        if (invErrors.length > 0) {
          throw new Error(`SKU ${item.sku}: inventory reversal failed — ${invErrors.map(e => e.message).join('; ')}`);
        }
      }
    }

    await pool.query(
      `UPDATE po_supplier_skus SET name = $1, updated_at = NOW() WHERE supplier_id = $2 AND sku = $3`,
      [item.name_before, invoice.supplier_id, item.sku]
    );

    // Reversed — flip back so a resumed undo skips it, and a later re-commit
    // treats it as fresh (the recorded values are re-taken at that commit).
    await pool.query(
      `UPDATE po_invoice_items
       SET committed = FALSE, undo_recorded = FALSE, committed_qty = NULL,
           cost_changed = FALSE, cost_before = NULL, name_before = NULL
       WHERE id = $1`,
      [item.id]
    );
    await touchUndoHeartbeat(invoiceId);
  }

  await pool.query(
    `UPDATE po_suppliers SET last_committed_at = $1 WHERE id = $2 AND last_committed_at = $3`,
    [invoice.supplier_last_committed_before, invoice.supplier_id, invoice.committed_at]
  );
  await pool.query(
    `UPDATE po_invoices
     SET status = COALESCE(status_before_commit, 'pending'), committed_at = NULL, undoable = FALSE,
         status_before_commit = NULL, supplier_last_committed_before = NULL,
         undoing = FALSE, undo_error = NULL, commit_error = NULL, updated_at = NOW()
     WHERE id = $1`,
    [invoiceId]
  );
  await setPoHistoryLabel(invoiceId, 'Submitted'); // Store's PO Receiving History (2026-10-22)
}

async function runInvoiceUndo(id) {
  try {
    await undoInvoiceCommit(id);
  } catch (e) {
    console.error(`runInvoiceUndo error for invoice ${id}:`, e.message);
    await pool.query(`UPDATE po_invoices SET undoing = FALSE, undo_error = $1 WHERE id = $2`, [e.message, id])
      .catch(err => console.error(`Failed to clear undoing flag for invoice ${id}:`, err.message));
  }
}

// POST /api/po-invoices/committed/:id/undo — starts the undo and returns
// immediately; the committed-detail page polls GET /committed/:id (undoing /
// undo_error, then a 404 once the invoice is back to a pre-commit status).
router.post('/committed/:id/undo', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const lock = await acquireUndoLock(id);
    if (lock.error) return res.status(409).json({ error: lock.error });
    res.json({ started: true });
    runInvoiceUndo(id); // fire-and-forget — intentionally not awaited
  } catch (e) {
    console.error('POST /api/po-invoices/committed/:id/undo error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Committed history detail ────────────────────────────────────────────────

// GET /api/po-invoices/committed/:id
router.get('/committed/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const invRes = await pool.query(
      `SELECT i.*, s.name AS supplier_name, s.currency AS supplier_currency, s.fx_rate
       FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1 AND i.status IN ('committed', 'archived')`,
      [id]
    );
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invRes.rows[0];
    // Same idea as the stale `committing` lock on GET /pending/:id: an undo
    // with no heartbeat for COMMIT_STALE_MS is dead, report it as not running
    // so the Undo button comes back instead of spinning forever.
    const undoStart = invoice.undo_started_at ? new Date(invoice.undo_started_at).getTime() : 0;
    invoice.undoing = !!invoice.undoing && Date.now() - undoStart < COMMIT_STALE_MS;
    const itemsRes = await pool.query('SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY id ASC', [id]);
    res.json({ invoice, items: itemsRes.rows });
  } catch (e) {
    console.error('GET /api/po-invoices/committed/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/po-invoices/committed/:id — removes the local history record only.
router.delete('/committed/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM po_invoices WHERE id = $1 AND status IN ('committed', 'archived')`, [req.params.id]);
    res.json({ success: true });
  } catch (e) {
    console.error('DELETE /api/po-invoices/committed/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Export CSV ───────────────────────────────────────────────────────────

// GET /api/po-invoices/:id/export-pdf — works for a pending or committed
// invoice alike. Columns: Code, Wig number, SKU, Name, Qty.
//
// Name is ALWAYS the variant's live custom.name metafield value, not
// whatever name ended up stored on the line item (CSV-given or fallback) —
// per Hera's spec this export intentionally re-reads it fresh from Shopify.
//
// Wig number lookup only happens at all when this invoice's supplier carries
// the WIG type (Supplier management → Types carrying — the invoice-level
// Type filter that used to gate this was removed from Import an invoice).
// For a supplier that doesn't carry WIG, every row's Wig number is left
// blank and no per-item product-type lookup happens — keeps the common case
// fast. For one that does, each item's product type is checked and only the
// WIG ones get their custom.wig_number metafield pulled.
//
// Replaced the old CSV export with a PDF export (same underlying data/
// lookups, just rendered as a table on a page) per Hera's request — the
// route path also changed from /export-csv to /export-pdf accordingly.
router.get('/:id/export-pdf', async (req, res) => {
  try {
    const { id } = req.params;
    const invRes = await pool.query(
      `SELECT i.*, s.types_carrying, s.name AS supplier_name FROM po_invoices i JOIN po_suppliers s ON s.id = i.supplier_id WHERE i.id = $1`,
      [id]
    );
    if (invRes.rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const invoice = invRes.rows[0];
    const supplierCarriesWig = (invoice.types_carrying || []).includes('WIG');

    // Same order as the manager receiving page (2026-09-29, Hera): by the
    // stored `name` field, case-insensitive, blank/NULL last, id ASC as the
    // tiebreaker — see GET /manager/receiving/:id above for the full
    // rationale. This is the DB-stored name, not the live custom.name this
    // route fetches per row below for display — using the live value here
    // instead would mean sorting only after every Shopify lookup finishes,
    // which is a bigger change; the stored name already normally matches the
    // live metafield (per Hera), so this keeps the two pages' ordering in
    // sync without slowing this export down.
    const itemsRes = await pool.query(
      `SELECT * FROM po_invoice_items WHERE invoice_id = $1 ORDER BY LOWER(name) ASC NULLS LAST, id ASC`,
      [id]
    );
    const items = itemsRes.rows;

    const { getShopify, getSession } = require('../shopify');
    const session = await getSession();
    const shopify = getShopify();
    const client = new shopify.clients.Graphql({ session });

    const rows = [];
    for (const item of items) {
      let name = '';
      let wigNumber = '';
      if (item.sku) {
        try {
          const query = supplierCarriesWig
            ? `{
                productVariants(first: 1, query: "${gqlStringBody(activeFilter(`barcode:${searchQuote(item.sku)}`))}") {
                  edges { node {
                    customName: metafield(namespace: "custom", key: "name") { value }
                    product {
                      productType
                      wigNumber: metafield(namespace: "custom", key: "wig_number") { value }
                    }
                  } }
                }
              }`
            : `{
                productVariants(first: 1, query: "${gqlStringBody(activeFilter(`barcode:${searchQuote(item.sku)}`))}") {
                  edges { node {
                    customName: metafield(namespace: "custom", key: "name") { value }
                  } }
                }
              }`;
          const response = await shopifyRequest(client, query);
          const node = response?.data?.productVariants?.edges?.[0]?.node;
          name = node?.customName?.value || '';
          if (supplierCarriesWig && node?.product?.productType === 'WIG') {
            wigNumber = node?.product?.wigNumber?.value || '';
          }
        } catch (e) {
          console.error(`export-pdf: metafield lookup failed for SKU ${item.sku}:`, e.message);
        }
      }
      // No Code column — the manager receiving a printed copy doesn't need
      // the supplier's internal code, only what identifies the physical item
      // (Wig number / SKU / Name) and how many to count.
      rows.push([wigNumber, item.sku || '', name, String(item.quantity)]);
    }

    const PDFDocument = require('pdfkit');

    // Filename (item 4): {PO number}_{supplier}_{receiving location}_{date}.pdf
    // — supplier's spaces become "-", date is the buyer's manually-entered
    // Invoice Date reformatted to yymmdd (yy = last 2 digits of the year).
    // Uses UTC getters since invoice_date is a DATE column (parsed as
    // UTC-midnight) — local getters could roll the day back a day depending
    // on the server's timezone.
    const supplierForFile = (invoice.supplier_name || '').trim().replace(/\s+/g, '-');
    let dateForFile = '';
    if (invoice.invoice_date) {
      const d = new Date(invoice.invoice_date);
      const yy = String(d.getUTCFullYear()).slice(-2);
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      dateForFile = `${yy}${mm}${dd}`;
    }
    const filename = `${invoice.po_number || invoice.invoice_number || 'invoice'}_${supplierForFile}_${invoice.location || ''}_${dateForFile}.pdf`;
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);

    const doc = new PDFDocument({ size: 'LETTER', margin: 40 });
    doc.pipe(res);

    // Title carries the supplier name too — a manager looking at a printed
    // page needs to know at a glance which supplier this invoice is from.
    doc.fontSize(16).text(`${invoice.po_number || invoice.invoice_number || 'Invoice'}  ${invoice.supplier_name || ''}`, { continued: false });
    // Small info line under the title (item 3): Receiving location, Invoice
    // Number, and Invoice Date, separated by " - ". Only the parts that are
    // actually present are shown. This subsumes the old plain "Ref: X" line
    // — Invoice Number is now included here instead, so it isn't repeated.
    const infoParts = [];
    if (invoice.location) infoParts.push(invoice.location);
    if (invoice.invoice_number) infoParts.push(invoice.invoice_number);
    if (invoice.invoice_date) {
      const d = new Date(invoice.invoice_date);
      const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      infoParts.push(iso);
    }
    if (infoParts.length > 0) {
      doc.fontSize(9).fillColor('#6d7175').text(infoParts.join(' - '));
    }
    doc.moveDown(0.5);

    // Count is a wide blank column — left for the manager to fill in by hand
    // off the printed page (the counted quantity, or a note), so it gets
    // generous width rather than just enough for a number.
    const cols = [
      { label: 'Wig number', width: 80, key: 0 },
      { label: 'SKU', width: 100, key: 1 },
      { label: 'Name', width: 180, key: 2 },
      { label: 'Qty', width: 40, key: 3 },
      { label: 'Count', width: 130, key: null },
    ];
    const startX = doc.page.margins.left;
    const tableWidth = cols.reduce((s, c) => s + c.width, 0);
    const rowVPad = 8; // top+bottom padding inside each row, on top of the wrapped text height
    const headerHeight = 20;

    const drawHeader = (y) => {
      let x = startX;
      doc.fontSize(9).fillColor('#6d7175');
      cols.forEach(c => { doc.text(c.label, x, y, { width: c.width }); x += c.width; });
      doc.moveTo(startX, y + headerHeight - 6).lineTo(startX + tableWidth, y + headerHeight - 6)
        .strokeColor('#c9cccf').lineWidth(1).stroke();
    };

    let y = doc.y;
    drawHeader(y);
    y += headerHeight;
    doc.fillColor('#000');

    rows.forEach((r) => {
      // Row height adapts to however tall the Name cell wraps to (the
      // tallest cell in the row), so wrapped names never crowd into the
      // next row — every row keeps the same consistent padding above and
      // below its own content instead.
      doc.fontSize(9);
      const cellHeights = cols.map((c, i) => (
        c.key === null ? 0 : doc.heightOfString(r[c.key] || '', { width: c.width })
      ));
      const contentHeight = Math.max(...cellHeights, 10);
      const rowHeight = contentHeight + rowVPad;

      if (y + rowHeight > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        y = doc.page.margins.top;
        drawHeader(y);
        y += headerHeight;
        doc.fillColor('#000');
      }

      let x = startX;
      cols.forEach((c, i) => {
        if (c.key !== null) doc.text(r[c.key] || '', x, y, { width: c.width });
        x += c.width;
      });
      y += rowHeight;

      // A faint divider between rows — keeps rows visually separated even
      // when a wrapped Name pushes the row taller than the single-line rows
      // around it.
      doc.moveTo(startX, y - 4).lineTo(startX + tableWidth, y - 4)
        .strokeColor('#f1f1f1').lineWidth(0.5).stroke();
      doc.fillColor('#000');
    });

    doc.end();
  } catch (e) {
    console.error('GET /api/po-invoices/:id/export-pdf error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Committed history detail (settings clear-all) ───────────────────────────

// DELETE /api/po-invoices/committed — clears all committed/archived history
// (Settings page). Broadened to include 'archived' since every invoice now
// auto-archives on commit — without this it would silently stop clearing
// anything once no more legacy 'committed' rows were left.
router.delete('/committed', async (req, res) => {
  try {
    await pool.query(`DELETE FROM po_invoices WHERE status IN ('committed', 'archived')`);
    res.json({ success: true });
  } catch (e) {
    console.error('DELETE /api/po-invoices/committed error:', e);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
