import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Papa from 'papaparse';
import {
  Page, Layout, Card, Button, BlockStack, InlineStack, Text, TextField, Checkbox, Banner, Spinner, Badge, Modal
} from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import MultiSelectDropdown from '../../components/MultiSelectDropdown';
import { useDD, poEntries, poPb, DDList, PBGreyPill, useIsPhoneWidth } from '../shared/ddPill';
import { useLocationMap } from '../shared/locationMap';

const STATUS_PILLS = {
  pending: { label: 'Pending', tone: 'attention' },
  sent_to_store: { label: 'Sent to store', tone: 'info' },
  store_counted: { label: 'Store counted', tone: 'success' },
  committed: { label: 'committed', tone: 'success' },
  // Every invoice auto-archives on commit (item 9) — the archived pill
  // renders identically to the committed one.
  archived: { label: 'committed', tone: 'success' },
};

// Fixed status filter options (item 10) — no longer derived from whatever
// statuses happen to be present in the current result set. 'committed' is a
// permanent legacy synonym for 'archived' (rows written before commits
// started auto-archiving), so it's folded into the "Archived" filter option
// rather than getting its own.
const STATUS_FILTER_OPTIONS = [
  { value: 'pending', label: 'Pending' },
  { value: 'sent_to_store', label: 'Sent to store' },
  { value: 'store_counted', label: 'Store counted' },
  { value: 'archived', label: 'Archived' },
];
const DEFAULT_STATUS_FILTER = ['pending', 'sent_to_store', 'store_counted'];

// "Partially committed" (2026-10-06, Hera) — display-only state, NOT a new
// status value in the database. An invoice that's no longer committing (the
// background commit died or was unlocked) but already has some line items
// committed to Shopify. Its real status is unchanged (e.g. store_counted), so
// it behaves exactly like that status everywhere — including appearing under
// that status's filter — and only its pill is replaced.
function isPartiallyCommitted(inv) {
  return !inv.committing
    && inv.status !== 'committed' && inv.status !== 'archived'
    && Number(inv.committed_count || 0) > 0;
}

function normalizedStatus(inv) {
  const s = inv.status || 'pending';
  return s === 'committed' ? 'archived' : s;
}

// Purchase Order List columns (2026-10-21, Hera): Quantity and Subtotal are no
// longer shown. Their cells are still built below; remove a name from
// HIDDEN_COLUMNS to bring a column back.
// Schedule (2026-10-21, Hera — claude/SCHEDULER_FEATURE_SPEC.md §7): the
// Warehouse delivery date as a mini DD pill (split PO → several, side by
// side). On a phone the column is hidden and the DD sits right under the
// location instead.
const LIST_COLUMNS = ['PO Number', 'Supplier', 'Location', 'Schedule', 'Quantity', 'Subtotal', 'Status'];
const HIDDEN_COLUMNS = ['Quantity', 'Subtotal'];
const HIDDEN_COLUMNS_PHONE = [...HIDDEN_COLUMNS, 'Schedule'];

// ─── Dry Commit (2026-12-15, Hera) ──────────────────────────────────────────
// The buyer's PO Skill reads an inventory CSV (Inventory location / Product
// variant SKU / Ending inventory units). Dry Commit adds the selected POs'
// invoice quantities to that CSV as if they were committed — nothing is
// written to Shopify or the Hub, so no back-in-stock notice goes out.
// Rows: same columns and order as the uploaded file; a (location, SKU) pair
// the file doesn't have is added at the end. Lines whose SKU can't be found
// are left out and listed in the summary.
const normText = (v) => String(v == null ? '' : v).trim().toLowerCase();
// Spreadsheet apps drop leading zeros from number-looking SKUs — compare without them as a fallback.
const noLeadingZeros = (v) => normText(v).replace(/^0+(?=.)/, '');
const parseUnits = (v) => {
  const n = Number(String(v == null ? '' : v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
};
function findCsvColumns(header) {
  const h = header.map(normText);
  const sku = h.findIndex(x => x.includes('sku'));
  const qty = h.findIndex((x, i) => i !== sku && (x.includes('units') || x.includes('quantity') || x.includes('on hand') || x.includes('available')));
  const loc = h.findIndex((x, i) => i !== sku && i !== qty && x.includes('location'));
  return { loc, sku, qty };
}
function applyDryCommit(text, data) {
  const hadBom = text.charCodeAt(0) === 0xFEFF;
  const body = hadBom ? text.slice(1) : text;
  const newline = body.includes('\r\n') ? '\r\n' : '\n';
  const parsed = Papa.parse(body, { skipEmptyLines: true });
  const rows = parsed.data;
  if (!rows.length) throw new Error('The CSV file is empty.');
  const header = rows[0];
  const col = findCsvColumns(header);
  if (col.loc < 0 || col.sku < 0 || col.qty < 0) {
    throw new Error('Could not find the location, SKU and quantity columns in this CSV (expected e.g. "Inventory location", "Product variant SKU", "Ending inventory units (at location)").');
  }

  const exact = new Map();   // loc|sku → row index (first one)
  const loose = new Map();   // loc|sku without leading zeros → row index
  const locSpelling = new Map(); // normalized location → as written in the file
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const loc = normText(row[col.loc]);
    if (!loc) continue;
    if (!locSpelling.has(loc)) locSpelling.set(loc, String(row[col.loc]).trim());
    const k1 = `${loc}|${normText(row[col.sku])}`;
    const k2 = `${loc}|${noLeadingZeros(row[col.sku])}`;
    if (!exact.has(k1)) exact.set(k1, r);
    if (!loose.has(k2)) loose.set(k2, r);
  }

  let updated = 0;
  let added = 0;
  const unmatched = [];
  const missingLocations = new Set();
  (data.lines || []).forEach(line => {
    const loc = normText(line.location);
    if (!locSpelling.has(loc)) missingLocations.add(line.location);
    const keys = [line.barcode, line.variantSku].filter(Boolean);
    let idx;
    for (const k of keys) { idx = exact.get(`${loc}|${normText(k)}`); if (idx !== undefined) break; }
    if (idx === undefined) {
      for (const k of keys) { idx = loose.get(`${loc}|${noLeadingZeros(k)}`); if (idx !== undefined) break; }
    }
    if (idx !== undefined) {
      const total = parseUnits(rows[idx][col.qty]) + Number(line.qty || 0);
      rows[idx][col.qty] = String(total);
      updated += 1;
      return;
    }
    if (!line.found) {
      unmatched.push({ ...line, reason: 'Not found in Shopify (by barcode)' });
      return;
    }
    if (!line.variantSku) {
      unmatched.push({ ...line, reason: 'The Shopify variant has no SKU' });
      return;
    }
    const row = header.map(() => '');
    row[col.loc] = locSpelling.get(loc) || line.location;
    row[col.sku] = line.variantSku;
    row[col.qty] = String(Number(line.qty || 0));
    const newIdx = rows.length;
    rows.push(row);
    // A later line for the same location + SKU adds to this new row.
    exact.set(`${loc}|${normText(line.variantSku)}`, newIdx);
    loose.set(`${loc}|${noLeadingZeros(line.variantSku)}`, newIdx);
    added += 1;
  });

  const csv = (hadBom ? '﻿' : '') + Papa.unparse(rows, { newline }) + newline;
  return { csv, updated, added, unmatched, missingLocations: [...missingLocations] };
}
function downloadCsv(csv, fileName) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Archived PO hint pills (2026-11-30, Hera), in the free space of the
// Schedule column (Quantity / Subtotal are hidden), right of the DD / PB pills:
// "Store Note" (orange) — the store left a PO note or any line note;
// "Discrepancy" (red) — at least one invoice line's store count differs from
// the invoice qty; "Not Listed" (light blue, 2026-11-30) — the store added
// item(s) that are not on the invoice (those no longer count as a
// Discrepancy). Only on archived (committed) POs. On a phone the Schedule
// column is hidden, so they go under the location.
const HINT_PILL = {
  display: 'inline-block', padding: '1px 12px', borderRadius: 999, color: '#000',
  fontSize: 13, lineHeight: '20px', whiteSpace: 'nowrap', verticalAlign: 'middle',
};
function ArchivedHintPills({ inv }) {
  if (inv.status !== 'committed' && inv.status !== 'archived') return null;
  const lineNotes = Number(inv.line_note_count || 0);
  const mismatches = Number(inv.listed_mismatch_count || 0);
  const notListed = Number(inv.not_listed_count || 0);
  const storeNote = !!inv.has_manager_note || lineNotes > 0;
  if (!storeNote && mismatches === 0 && notListed === 0) return null;
  const noteTitle = [inv.has_manager_note ? 'PO note from the store' : null,
    lineNotes > 0 ? `${lineNotes} line note(s)` : null].filter(Boolean).join(' + ');
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16 }}>
      {storeNote && <span title={noteTitle} style={{ ...HINT_PILL, background: '#ffd6a4' }}>Store Note</span>}
      {mismatches > 0 && (
        <span title={`${mismatches} line item(s) counted differently from the invoice`} style={{ ...HINT_PILL, background: '#fed3d1' }}>
          Discrepancy
        </span>
      )}
      {notListed > 0 && (
        <span title={`${notListed} item(s) added by the store, not on the invoice`} style={{ ...HINT_PILL, background: '#d5ebff' }}>
          Not Listed
        </span>
      )}
    </div>
  );
}
const hasArchivedHint = (inv) => (inv.status === 'committed' || inv.status === 'archived')
  && (!!inv.has_manager_note || Number(inv.line_note_count || 0) > 0
    || Number(inv.listed_mismatch_count || 0) > 0 || Number(inv.not_listed_count || 0) > 0);

function BuyerPOCommitLater() {
  const navigate = useNavigate();

  const [invoices, setInvoices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Shown when Delete Selected leaves some invoices undeleted (2026-10-21, Hera).
  const [deleteNotice, setDeleteNotice] = useState(null); // { sentToStore: [po], other: [po] }
  const [committing, setCommitting] = useState(false);
  const [sendingToStore, setSendingToStore] = useState(false);
  const [selectedIds, setSelectedIds] = useState([]);
  // Dry Commit (2026-12-15): hidden file picker + the summary shown after the download.
  const dryFileRef = useRef(null);
  const [dryRunning, setDryRunning] = useState(false);
  const [drySummary, setDrySummary] = useState(null);
  const [search, setSearch] = useState('');

  // Filter card — Status / Location / Supplier, each a multi-select whose
  // own option list is built only from what's actually present in the
  // current (search-matched) result set, not some fixed global list. An
  // empty selection on any of the three means "no filter on that column".
  // The three filters combine with each other, and with the search box,
  // as a plain intersection — every active constraint must match.
  const [statusFilter, setStatusFilter] = useState(DEFAULT_STATUS_FILTER);
  const [locationFilter, setLocationFilter] = useState([]);
  const [supplierFilter, setSupplierFilter] = useState([]);

  // DD pills + grey PB pill (2026-10-21) — live from the Warehouse Schedule.
  const isPhone = useIsPhoneWidth();
  const hiddenColumns = isPhone ? HIDDEN_COLUMNS_PHONE : HIDDEN_COLUMNS;
  const dd = useDD({ poIds: invoices.map(inv => inv.id) });

  // quiet=true skips the full-page loading spinner — used while polling for
  // commit progress so the table doesn't flicker every couple seconds.
  const fetchInvoices = useCallback(async (q, quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const params = q ? `?q=${encodeURIComponent(q)}` : '';
      const res = await fetch(`/api/po-invoices/pending${params}`);
      const data = await res.json();
      setInvoices(Array.isArray(data) ? data : []);
    } catch (e) {
      setError('Failed to load invoices');
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => { fetchInvoices(''); }, [fetchInvoices]);

  // Each invoice locks its own commit independently (see
  // acquireInvoiceCommitLock in server/routes/poInvoices.js) — there's no
  // single global "is anything committing" lock — so this only drives the
  // page-wide "It is OK to leave this page" note and the live per-row
  // progress polling; it does NOT block committing OTHER, not-currently-
  // committing invoices.
  const anyCommitting = useMemo(() => invoices.some(inv => inv.committing), [invoices]);

  useEffect(() => {
    if (!anyCommitting) return;
    const interval = setInterval(() => fetchInvoices(search, true), 1500);
    return () => clearInterval(interval);
  }, [anyCommitting, search, fetchInvoices]);

  const handleClearSearch = () => {
    setSearch('');
    setSelectedIds([]);
    fetchInvoices('');
  };

  // Location filter options: only locations that appear in the current
  // invoices, in the shared location-map order (2026-10-22, Hera; was plain
  // alphabetical). A location not in the map goes last, alphabetically.
  const { names: locationMapNames } = useLocationMap();
  const locationOptions = useMemo(() => {
    const idx = new Map(locationMapNames.map((n, i) => [n, i]));
    return [...new Set(invoices.map(inv => inv.location).filter(Boolean))].sort((a, b) => {
      const ia = idx.has(a) ? idx.get(a) : Number.MAX_SAFE_INTEGER;
      const ib = idx.has(b) ? idx.get(b) : Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }, [invoices, locationMapNames]);
  const supplierOptions = useMemo(
    () => [...new Set(invoices.map(inv => inv.supplier_name).filter(Boolean))].sort(),
    [invoices]
  );

  const filteredInvoices = useMemo(() => invoices.filter(inv => {
    // Status is now a fixed, always-active multi-select (item 10) — unlike
    // Location/Supplier below, an empty selection here means "show nothing",
    // not "no filter" (there's no dynamic "ALL" placeholder value for it
    // any more).
    if (!statusFilter.includes(normalizedStatus(inv))) return false;
    if (locationFilter.length > 0 && !locationFilter.includes(inv.location)) return false;
    if (supplierFilter.length > 0 && !supplierFilter.includes(inv.supplier_name)) return false;
    return true;
  }), [invoices, statusFilter, locationFilter, supplierFilter]);

  // Invoices whose last background commit attempt failed (persisted on
  // po_invoices.commit_error by runInvoiceCommit — see
  // server/routes/poInvoices.js) and aren't currently mid-retry. Surfaced
  // both as a summary banner above the table and per-row in the Status
  // column below, since the commit runs server-side and the failure is
  // otherwise invisible to anyone who wasn't watching at the moment it ran.
  const failedInvoices = useMemo(
    () => filteredInvoices.filter(inv => inv.commit_error && !inv.committing),
    [filteredInvoices]
  );

  const archivedSelected = statusFilter.includes('archived');
  const isDefaultStatusFilter = statusFilter.length === DEFAULT_STATUS_FILTER.length
    && DEFAULT_STATUS_FILTER.every(s => statusFilter.includes(s));

  // Committing rows can't be (de)selected — they're already locked into the
  // commit that's running for them. Committed/archived rows are read-only
  // history now that this list shows every status (item 6) — nothing left
  // to commit or bulk-delete on them here (use the row's own Delete action
  // on the committed-detail page instead).
  const selectableInvoices = useMemo(
    () => filteredInvoices.filter(i => !i.committing && i.status !== 'committed' && i.status !== 'archived'),
    [filteredInvoices]
  );

  const toggleSelectOne = (id) =>
    setSelectedIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const toggleSelectAll = () =>
    setSelectedIds(selectedIds.length === selectableInvoices.length ? [] : selectableInvoices.map(i => i.id));

  const handleCommit = async (ids) => {
    if (ids.length === 0) return;
    setCommitting(true);
    setError('');
    try {
      // Starts a commit for each eligible invoice and returns immediately —
      // the actual work runs in the background on the server (see POST
      // /api/po-invoices/pending/commit-many). Progress is picked up by the
      // polling effect above, driven off each row's own `committing` flag.
      const res = await fetch('/api/po-invoices/pending/commit-many', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (data.rejected?.length > 0) {
        setError(
          `${data.rejected.length} invoice(s) could not be started: ` +
          data.rejected.map(s => `${s.invoiceNumber} (${s.reason})`).join(', ')
        );
      }
      setSelectedIds([]);
      fetchInvoices(search);
    } catch (e) {
      setError(e.message);
    } finally {
      setCommitting(false);
    }
  };

  // Bulk "Send Selected to Store" — mirrors handleCommit's shape (fetch,
  // report any rejected ids, clear selection, refetch), but hits the
  // synchronous send-to-store-many endpoint rather than the background
  // commit-many job, since flipping status here needs no Shopify calls.
  const handleSendToStore = async (ids) => {
    if (ids.length === 0) return;
    setSendingToStore(true);
    setError('');
    try {
      const res = await fetch('/api/po-invoices/pending/send-to-store-many', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (data.rejected?.length > 0) {
        setError(
          `${data.rejected.length} invoice(s) could not be sent to store: ` +
          data.rejected.map(r => `${r.invoiceNumber} (${r.reason})`).join(', ')
        );
      }
      setSelectedIds([]);
      fetchInvoices(search);
    } catch (e) {
      setError(e.message);
    } finally {
      setSendingToStore(false);
    }
  };

  // Dry Commit: pick the inventory CSV, ask the server what the selected POs
  // would add, write it into the CSV and download it. Changes nothing.
  const handleDryCommitFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file || selectedIds.length === 0) return;
    setDryRunning(true);
    setError('');
    try {
      const text = await file.text();
      const res = await fetch('/api/po-invoices/pending/dry-commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: selectedIds }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Dry Commit failed');
      const result = applyDryCommit(text, data);
      const base = file.name.replace(/\.csv$/i, '');
      const outName = `${base}_dry_commit.csv`;
      downloadCsv(result.csv, outName);
      setDrySummary({ ...result, fileName: outName, invoices: data.invoices || [], skipped: data.skipped || [], noSku: data.noSku || [] });
    } catch (err) {
      setError(err.message);
    } finally {
      setDryRunning(false);
    }
  };

  const handleDelete = async () => {
    if (selectedIds.length === 0) return;
    if (!window.confirm(`Delete ${selectedIds.length} invoice(s)? This cannot be undone.`)) return;
    try {
      const res = await fetch('/api/po-invoices/pending', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: selectedIds }),
      });
      if (!res.ok) throw new Error('Delete failed');
      let data = {};
      try { data = await res.json(); } catch (e) { /* older server answer: plain success */ }
      const skipped = Array.isArray(data.skipped) ? data.skipped : [];
      if (skipped.length > 0) {
        setDeleteNotice({
          sentToStore: skipped.filter(x => x.status === 'sent_to_store').map(x => x.po_number),
          other: skipped.filter(x => x.status !== 'sent_to_store').map(x => x.po_number),
        });
      } else {
        setDeleteNotice(null);
      }
      setSelectedIds([]);
      fetchInvoices(search);
    } catch (e) {
      setError(e.message);
    }
  };

  const rows = filteredInvoices.map(inv => [
    <Checkbox
      checked={selectedIds.includes(inv.id)}
      onChange={() => toggleSelectOne(inv.id)}
      disabled={inv.committing || inv.status === 'committed' || inv.status === 'archived'}
    />,
    <BlockStack gap="0">
      <span
        style={{ cursor: 'pointer', textDecoration: 'underline' }}
        onClick={() => navigate(
          (inv.status === 'committed' || inv.status === 'archived')
            ? `/buyer/po-receiving/committed/${inv.id}`
            : `/buyer/po-receiving/pending/${inv.id}`
        )}
      >
        {inv.po_number || inv.invoice_number}
      </span>
      {inv.po_number && inv.invoice_number && (
        <Text variant="bodySm" tone="subdued">Ref: {inv.invoice_number}</Text>
      )}
    </BlockStack>,
    // PB pill (2026-10-21 under the supplier) moved under the DD pill in
    // the Schedule column on 2026-10-22 (Hera) — on its first line when the
    // PO has no DD pill.
    inv.supplier_name,
    isPhone && (poEntries(dd, inv.id).length > 0 || poPb(dd, inv.id) || hasArchivedHint(inv)) ? (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
        <span>{inv.location}</span>
        <DDList entries={poEntries(dd, inv.id)} />
        <PBGreyPill pb={poPb(dd, inv.id)} />
        <ArchivedHintPills inv={inv} />
      </div>
    ) : inv.location,
    // Schedule: DD / PB pills, then the archived hint pills to their right (2026-11-30).
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 36 }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
        <DDList entries={poEntries(dd, inv.id)} />
        <PBGreyPill pb={poPb(dd, inv.id)} />
      </div>
      <ArchivedHintPills inv={inv} />
    </div>,
    inv.quantity,
    (
      <span style={{ whiteSpace: 'nowrap' }}>
        {inv.supplier_currency === 'USD' && (
          <span style={{ color: '#6d7175', marginRight: '10px' }}>
            USD {Number(inv.subtotal_usd || 0).toFixed(2)}
          </span>
        )}
        {Number(inv.subtotal_cad || 0).toFixed(2)}
      </span>
    ),
    (() => {
      if (inv.committing) {
        return <Text variant="bodySm">{`Committing ${inv.committed_count || 0} / ${inv.item_count || 0}`}</Text>;
      }
      if (isPartiallyCommitted(inv)) {
        return <Badge tone="critical">Partially committed</Badge>;
      }
      if (inv.commit_error) {
        return <Text tone="critical" variant="bodySm" fontWeight="medium">Commit failed</Text>;
      }
      const p = STATUS_PILLS[inv.status] || STATUS_PILLS.pending;
      // Store counted with at least one line item whose count differs from
      // the invoice qty → red pill with a white "!" right of the green one
      // (2026-10-22, Hera). A fully matching count keeps the green pill alone.
      // Store counted + the store left a note (PO note or any line note) →
      // round orange badge with an italic "i" after the pill, same orange as
      // the archived "Store Note" pill (2026-11-30, Hera).
      const lineNotes = Number(inv.line_note_count || 0);
      const noteBadge = inv.status === 'store_counted' && (!!inv.has_manager_note || lineNotes > 0) ? (
        <span
          title={[inv.has_manager_note ? 'PO note from the store' : null, lineNotes > 0 ? `${lineNotes} line note(s)` : null].filter(Boolean).join(' + ')}
          aria-label="Has a store note"
          style={{
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 20, height: 20, borderRadius: '50%', boxSizing: 'border-box', flex: '0 0 auto',
            background: '#ffd6a4', color: '#000', fontSize: 13, fontWeight: 700,
            fontStyle: 'italic', fontFamily: 'Georgia, serif', lineHeight: 1,
          }}
        >i</span>
      ) : null;
      if (inv.status === 'store_counted' && Number(inv.count_mismatch_count || 0) > 0) {
        return (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
            <Badge tone={p.tone}>{p.label}</Badge>
            {noteBadge}
            <span
              title={`${inv.count_mismatch_count} line item(s) counted differently from the invoice`}
              style={{
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                minWidth: 20, height: 20, padding: '0 6px', borderRadius: 10, boxSizing: 'border-box',
                background: '#e51c00', color: '#fff', fontSize: 13, fontWeight: 700, lineHeight: 1,
              }}
            >!</span>
          </span>
        );
      }
      if (noteBadge) {
        return (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
            <Badge tone={p.tone}>{p.label}</Badge>
            {noteBadge}
          </span>
        );
      }
      return <Badge tone={p.tone}>{p.label}</Badge>;
    })(),
  ]);

  return (
    <Page
      title="Purchase Orders"
      backAction={{ onAction: () => navigate('/buyer') }}
      // 2026-10-21 (Hera): this list is the Purchase Orders home. Top right:
      // Settings, Supplier, Create PO (BOX PO was removed 2026-10-21). The bulk actions (Delete / Send / Commit Selected) that
      // used to be here are now a button row under the filter card.
      secondaryActions={[
        { content: 'Settings', onAction: () => navigate('/buyer/po-receiving/settings') },
        { content: 'Supplier', onAction: () => navigate('/buyer/po-receiving/suppliers') },
      ]}
      primaryAction={{ content: 'Create PO', onAction: () => navigate('/buyer/po-receiving/import') }}
    >
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            {error && <Banner tone="critical" onDismiss={() => setError('')}>{error}</Banner>}
            {deleteNotice && (
              <Banner tone="warning" onDismiss={() => setDeleteNotice(null)}>
                <BlockStack gap="100">
                  {deleteNotice.sentToStore.length > 0 && (
                    <Text>
                      {deleteNotice.sentToStore.join(', ')} {deleteNotice.sentToStore.length === 1 ? 'was' : 'were'} not deleted: {deleteNotice.sentToStore.length === 1 ? 'it is' : 'they are'} Sent to store, and the store may be counting {deleteNotice.sentToStore.length === 1 ? 'it' : 'them'}. To delete, open the PO and click Cancel Store Task first, then delete it here.
                    </Text>
                  )}
                  {deleteNotice.other.length > 0 && (
                    <Text>
                      {deleteNotice.other.join(', ')} {deleteNotice.other.length === 1 ? 'was' : 'were'} not deleted: committed or archived purchase orders can't be deleted.
                    </Text>
                  )}
                </BlockStack>
              </Banner>
            )}
            {anyCommitting && <Text variant="bodySm" tone="subdued">It is OK to leave this page</Text>}

            {failedInvoices.length > 0 && (
              <Banner tone="critical">
                <BlockStack gap="100">
                  {failedInvoices.map(inv => (
                    <Text key={inv.id} variant="bodySm">
                      {(inv.po_number || inv.invoice_number)}: {inv.commit_error}
                    </Text>
                  ))}
                </BlockStack>
              </Banner>
            )}

            <Card>
              <BlockStack gap="200">
                <InlineStack gap="200" blockAlign="center">
                  <div style={{ flex: 1 }}>
                    <TextField
                      label=""
                      labelHidden
                      placeholder="Search by Supplier name, Receiving location, PO number, invoice number, SKU or code"
                      value={search}
                      onChange={setSearch}
                      onKeyDown={(e) => { if (e.key === 'Enter') fetchInvoices(search); }}
                      autoComplete="off"
                      clearButton
                      onClearButtonClick={handleClearSearch}
                    />
                  </div>
                  <Button onClick={() => fetchInvoices(search)}>Search</Button>
                </InlineStack>

                <InlineStack gap="200" wrap>
                  {/* Fixed 4-option status filter (item 10) — widened to 2x
                      the other filters' width so a full comma-separated
                      selection (up to all four labels) still fits. */}
                  <div style={{ minWidth: '280px' }}>
                    <MultiSelectDropdown
                      label="Status"
                      options={STATUS_FILTER_OPTIONS}
                      selected={statusFilter}
                      onChange={setStatusFilter}
                      placeholder="ALL"
                    />
                  </div>
                  <MultiSelectDropdown
                    label="Location"
                    options={locationOptions}
                    selected={locationFilter}
                    onChange={setLocationFilter}
                    placeholder="ALL"
                  />
                  <MultiSelectDropdown
                    label="Supplier"
                    options={supplierOptions}
                    selected={supplierFilter}
                    onChange={setSupplierFilter}
                    placeholder="ALL"
                  />
                  {(!isDefaultStatusFilter || locationFilter.length > 0 || supplierFilter.length > 0) && (
                    <div style={{ paddingTop: '22px' }}>
                      <Button size="slim" onClick={() => { setStatusFilter(DEFAULT_STATUS_FILTER); setLocationFilter([]); setSupplierFilter([]); }}>
                        Clear filters
                      </Button>
                    </div>
                  )}
                </InlineStack>

                {archivedSelected && (
                  <Text tone="critical" variant="bodySm">
                    Archived invoices are saved for 90 days. Beyond will be deleted.
                  </Text>
                )}

                {!loading && (
                  <Text tone="subdued" variant="bodySm">
                    Found {invoices.length} matched{filteredInvoices.length !== invoices.length ? `, ${filteredInvoices.length} shown after filters` : ''}
                  </Text>
                )}
              </BlockStack>
            </Card>

            <InlineStack gap="200" align="end">
              {selectedIds.length > 0 && (
                <Button loading={dryRunning} disabled={dryRunning} onClick={() => dryFileRef.current && dryFileRef.current.click()}>Dry Commit</Button>
              )}
              <input ref={dryFileRef} type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={handleDryCommitFile} />
              <Button tone="critical" disabled={selectedIds.length === 0} onClick={handleDelete}>Delete Selected</Button>
              <Button disabled={selectedIds.length === 0 || sendingToStore} onClick={() => handleSendToStore(selectedIds)}>Send Selected to Store</Button>
              <Button disabled={selectedIds.length === 0 || committing} onClick={() => handleCommit(selectedIds)}>Commit Selected</Button>
            </InlineStack>

            <Card>
              {loading ? (
                <InlineStack align="center"><Spinner /></InlineStack>
              ) : filteredInvoices.length === 0 ? (
                <Text tone="subdued" alignment="center">
                  {invoices.length > 0 ? 'No invoice matches the current filters.' : (search ? 'No matching invoice found.' : 'No invoices found.')}
                </Text>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                    <thead>
                      <tr style={{ borderBottom: '2px solid #e1e3e5' }}>
                        <th style={{ padding: '8px', textAlign: 'left', width: '32px' }}>
                          <Checkbox
                            checked={selectedIds.length === selectableInvoices.length && selectableInvoices.length > 0}
                            indeterminate={selectedIds.length > 0 && selectedIds.length < selectableInvoices.length}
                            onChange={toggleSelectAll}
                          />
                        </th>
                        {LIST_COLUMNS.filter(h => !hiddenColumns.includes(h)).map((h, i) => (
                          <th
                            key={i}
                            style={{
                              padding: '8px 10px', textAlign: 'left', fontWeight: '600',
                              color: '#6d7175', whiteSpace: 'nowrap',
                              ...(h === 'Subtotal' ? { minWidth: '150px' } : {}),
                            }}
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row, i) => (
                        <tr key={filteredInvoices[i].id} style={{ borderBottom: '1px solid #f1f1f1' }}>
                          {row.filter((cell, j) => !hiddenColumns.includes(['', ...LIST_COLUMNS][j])).map((cell, j) => (
                            <td key={j} style={{ padding: '10px 10px', verticalAlign: 'top' }}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </BlockStack>
        </Layout.Section>
      </Layout>
      {drySummary && (
        <Modal
          open
          onClose={() => setDrySummary(null)}
          title="Dry Commit — CSV downloaded"
          secondaryActions={[{ content: 'Close', onAction: () => setDrySummary(null) }]}
        >
          <Modal.Section>
            <BlockStack gap="300">
              <Text>
                <b>{drySummary.fileName}</b> was downloaded. Nothing was changed in Shopify or in the Hub.
              </Text>
              <Text>
                POs added ({drySummary.invoices.length}): {drySummary.invoices.map(i => i.po_number).join(', ') || '—'}
              </Text>
              <Text>
                Rows updated: <b>{drySummary.updated}</b> · Rows added at the end: <b>{drySummary.added}</b> · Not matched: <b>{drySummary.unmatched.length + drySummary.noSku.length}</b>
              </Text>
              {drySummary.skipped.length > 0 && (
                <Text tone="subdued">
                  Skipped (already committed): {drySummary.skipped.map(x => x.po_number).join(', ')}
                </Text>
              )}
              {drySummary.missingLocations.length > 0 && (
                <Banner tone="warning">
                  {drySummary.missingLocations.join(', ')} {drySummary.missingLocations.length === 1 ? 'is' : 'are'} not in the uploaded CSV — {drySummary.missingLocations.length === 1 ? 'its' : 'their'} rows were added at the end. Please check the location names match.
                </Banner>
              )}
              {(drySummary.unmatched.length > 0 || drySummary.noSku.length > 0) && (
                <BlockStack gap="100">
                  <Text fontWeight="semibold">Not added to the CSV</Text>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid #e1e3e5', textAlign: 'left' }}>
                        <th style={{ padding: '4px 6px' }}>PO</th>
                        <th style={{ padding: '4px 6px' }}>Location</th>
                        <th style={{ padding: '4px 6px' }}>SKU</th>
                        <th style={{ padding: '4px 6px', textAlign: 'right' }}>Qty</th>
                        <th style={{ padding: '4px 6px' }}>Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {drySummary.unmatched.map((u, i) => (
                        <tr key={`u${i}`} style={{ borderBottom: '1px solid #f1f1f1' }}>
                          <td style={{ padding: '4px 6px' }}>{(u.poNumbers || []).join(', ')}</td>
                          <td style={{ padding: '4px 6px' }}>{u.location}</td>
                          <td style={{ padding: '4px 6px' }}>{u.barcode}</td>
                          <td style={{ padding: '4px 6px', textAlign: 'right' }}>{u.qty}</td>
                          <td style={{ padding: '4px 6px' }}>{u.reason}</td>
                        </tr>
                      ))}
                      {drySummary.noSku.map((u, i) => (
                        <tr key={`n${i}`} style={{ borderBottom: '1px solid #f1f1f1' }}>
                          <td style={{ padding: '4px 6px' }}>{u.po_number}</td>
                          <td style={{ padding: '4px 6px' }}>{u.location}</td>
                          <td style={{ padding: '4px 6px' }}>—</td>
                          <td style={{ padding: '4px 6px', textAlign: 'right' }}>{u.qty}</td>
                          <td style={{ padding: '4px 6px' }}>Line has no SKU on the PO</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </BlockStack>
              )}
            </BlockStack>
          </Modal.Section>
        </Modal>
      )}
    </Page>
  );
}

export default BuyerPOCommitLater;
