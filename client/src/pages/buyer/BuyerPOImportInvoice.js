import React, { useState, useEffect, useRef, useCallback } from 'react';
import ReactDOM from 'react-dom';
import Papa from 'papaparse';
import {
  Page, Layout, Card, Button, ButtonGroup, BlockStack, InlineStack, Text, TextField,
  Banner, Badge, Checkbox, Popover, ActionList, Modal, Tooltip
} from '@shopify/polaris';
import { useNavigate, useParams } from 'react-router-dom';
import InfoTooltip from '../../components/InfoTooltip';
import { useLocationMap } from '../shared/locationMap';
import { useGroupContext } from '../../userGroup'; // Purchasing user groups, 2026-10-09
import { useDD, poEntries, poPb, DDList, PBGreyPill } from '../shared/ddPill';
import { LineNoteIcon, LineNoteHover } from '../shared/lineNote';

// Location list: comes from the shared location map (pages/shared/locationMap.js,
// 2026-09-24). The hardcoded 19-code LOCATIONS constant that used to live here
// (the Receiving Location <select>'s options) was removed.

const ADJUSTMENT_TOOLTIP = `Enter adjustment as amount or percentage.
Amount:
 Line adjustment = Total adjustment × (Line total ÷ Order subtotal)
 New unit cost = (Line total ± Line adjustment) ÷ Qty
Percentage:
 Line adjustment = Line total × Adjustment %
 New unit cost = (Line total ± Line adjustment) ÷ Qty
Use + for surcharge, − for discount.`;

const CSV_FORMAT_TOOLTIP = (
  <>
    All columns must have a valid header.<br />
    Accepted headers are: <strong>Code</strong>, <strong>SKU</strong>, <strong>Name</strong>, <strong>Quantity</strong>, <strong>Cost</strong>, <strong>Unit Discount</strong>.
  </>
);

// Recognized CSV header names (case-insensitive, trimmed) → the field they
// map to. "quantity" and "qty" are both accepted for the same field; every
// other recognized header matches its field name literally.
const CSV_HEADER_ALIASES = {
  code: 'code',
  sku: 'sku',
  name: 'name',
  quantity: 'quantity',
  qty: 'quantity',
  cost: 'cost',
  'unit discount': 'unitDiscount',
};

const LINEITEM_SEARCH_TOOLTIP = `Search this supplier's own SKU library directly — independent of any CSV. Lets you build an invoice purely by search-adding items, with no CSV required.
SKU: matches any SKU containing what you typed (e.g. "1234" matches "123456", "561234").
No SKU match → falls back to Code, same way.
No Code match either → falls back to Name: enter words separated by spaces (e.g. "ABC Shampoo") to match any name containing all of those words, in any order, case-insensitive.`;

const COMMITTING_RULE_TOOLTIP = `Committing will update cost field, new cost = (current qty × current cost + invoice qty × invoice unit cost) ÷ (current qty + invoice qty)`;

const MISSING_SKU_TOOLTIP = `Go to Supplier management to add the missing SKU mapping first, then restart this importing, or add this to Commit later, and commit it after SKU added.`;

const COLLISION_TOOLTIP = `Two or more unit codes on this invoice resolved to the same SKU. Fix the supplier's code mapping (or the CSV) and re-process before committing.`;

const MISSING_COST_TOOLTIP = `This line item has no cost — it was left blank in the CSV and there's no Supplier cost metafield value to fall back on. It can still be committed: inventory will be received as normal, but the cost (and Shopify's average cost) will not be updated for it. Fill in a cost on the CSV, or set the SKU's Supplier cost metafield in Shopify, then re-process if you want the cost to be included.`;

// 2026-10-16 (Hera): money shown with thousands separators, e.g. 111,791.63.
const fmtMoney = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// PB qty text "19 B" / "3 P" → { qty: '19', mode: 'B' } (2026-12-14).
const parsePbText = (t) => { const m = /^\s*(\d+)\s*([PB])\s*$/i.exec(String(t || '')); return m ? { qty: m[1], mode: m[2].toUpperCase() } : null; };
const pbInfoOf = (inv) => ({
  by: inv.pb_qty || null,
  received: !!inv.wh_received_at,
  whSet: !!inv.pb_qty_wh_set,
  wh: inv.pb_qty_received || null,
});
// Info strip field: small grey label over the value (2026-12-14, Hera).
const INFO_LABEL = { fontSize: 13, color: '#6d7175', lineHeight: '20px', marginBottom: 2, whiteSpace: 'nowrap' };
const INFO_VALUE = { fontSize: 14, color: '#303030', lineHeight: '24px', minHeight: 24, display: 'flex', alignItems: 'center', gap: 10, whiteSpace: 'nowrap' };
function InfoField({ label, children, style }) {
  return (
    <div style={{ minWidth: 0, ...style }}>
      <div style={INFO_LABEL}>{label}</div>
      <div style={INFO_VALUE}>{children}</div>
    </div>
  );
}
const LinkBtn = ({ onClick, children, disabled }) => (
  <button type="button" onClick={onClick} disabled={disabled}
    style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 14, color: disabled ? '#8a8a8a' : '#005bd3', cursor: disabled ? 'default' : 'pointer' }}>
    {children}
  </button>
);

// Adjustment shown under the Subtotal in every status (2026-12-10, Hera — the
// entered adjustment was only visible in the Pending-only CSV card, so once
// sent to the store nobody could see it). Before = Σ qty × cost before
// adjustment; Adjustment = Subtotal − Before (CAD), plus what was entered.
function AdjustmentLine({ items, subtotalCad, type, value, isUsd }) {
  if (!type) return null;
  const before = items.reduce((sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.cost_before_adjustment) || 0), 0);
  const delta = subtotalCad - before;
  const sign = (n) => (n < 0 ? '\u2212' : '+');
  const v = Number(value);
  const entered = type === 'percentage'
    ? ` (${sign(v)}${Math.abs(v)}%)`
    : (isUsd ? ` (${sign(v)}USD$${fmtMoney(Math.abs(v))} entered)` : '');
  return (
    <InlineStack align="end">
      <Text variant="bodySm" tone="subdued" as="span">
        Before adjustment CAD${fmtMoney(before)}{'\u00A0\u00A0\u00A0'}Adjustment {sign(delta)}CAD${fmtMoney(Math.abs(delta))}{entered}
      </Text>
    </InlineStack>
  );
}

const EFFECTIVE_COST_TOOLTIP_USD = `actual cost = invoice cost + adjustment + unit discount + converted to CAD`;
const EFFECTIVE_COST_TOOLTIP_CAD = `actual cost = invoice cost + adjustment + unit discount`;

const STATUS_PILLS = {
  pending: { label: 'Pending', tone: 'attention' },
  sent_to_store: { label: 'Sent to store', tone: 'info' },
  store_counted: { label: 'Store counted', tone: 'success' },
  committed: { label: 'committed', tone: 'success' },
  // Every invoice auto-archives on commit (item 9) — the archived pill
  // renders identically to the committed one.
  archived: { label: 'committed', tone: 'success' },
};

// Accepts "2026-09-01" (native date input) as-is; also tolerates a bare
// "MMDD" fallback (e.g. "0901") typed into the same field on a browser that
// doesn't render a real calendar for type="date" — interpreted as the
// current year.
function normalizeDateInput(val) {
  if (!val) return '';
  const v = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  if (/^\d{4}$/.test(v)) {
    const year = new Date().getFullYear();
    const mm = v.slice(0, 2);
    const dd = v.slice(2, 4);
    return `${year}-${mm}-${dd}`;
  }
  return v;
}

// Filename for Export PDF downloads (item 4): {PO number}_{supplier}_
// {receiving location}_{date}.pdf — supplier's spaces become "-", and date
// is the buyer's manually-entered Invoice Date (already normalized to
// YYYY-MM-DD by normalizeDateInput above) reformatted to yymmdd, yy being
// the last 2 digits of the year.
function buildExportFilename(poNumberPart, supplierName, locationVal, dateStr) {
  const supplierPart = (supplierName || '').trim().replace(/\s+/g, '-');
  let datePart = '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (m) datePart = `${m[1].slice(2)}${m[2]}${m[3]}`;
  return `${poNumberPart || 'invoice'}_${supplierPart}_${locationVal || ''}_${datePart}.pdf`;
}

function BuyerPOImportInvoice() {
  const navigate = useNavigate();
  const { invoiceId: invoiceIdParam } = useParams();
  // User group (2026-10-09): the Supplier dropdown only offers suppliers that
  // carry a type of the current group (or an unassigned type).
  const groupCtx = useGroupContext();

  const [invoiceId, setInvoiceId] = useState(invoiceIdParam ? Number(invoiceIdParam) : null);
  const [loading, setLoading] = useState(!!invoiceIdParam);
  // DD pills + grey PB pill next to the status pill (2026-10-21, Hera — claude/SCHEDULER_FEATURE_SPEC.md §7).
  const [ddRefresh, setDdRefresh] = useState(0); // refetch the header pills after a PB qty edit (2026-12-14)
  const dd = useDD({ poIds: invoiceId ? [invoiceId] : [], refresh: ddRefresh });
  // Back (top-left), 2026-09-29 Hera: an existing invoice opened from
  // Purchase Order List (URL /pending/:invoiceId) goes back to that list (and so does Discard, 2026-09-29); the
  // "Create New Purchase Order" wizard (/import) still goes back to Purchase
  // Orders (Discard too), even after processing creates an invoice id in state — so this
  // keys off the URL param, not the invoiceId state. Commit etc. keep
  // their own destinations.
  const backPath = invoiceIdParam ? '/buyer/po-receiving/commit-later' : '/buyer/po-receiving';
  const [error, setError] = useState('');
  const [processing, setProcessing] = useState(false);
  // `committing` covers only the brief gap between clicking Commit and the
  // server confirming the commit started (POST response). Once it has
  // started, `invoiceCommitting` — mirrored from the server via polling — is
  // what actually drives the progress UI, since the commit itself runs
  // server-side and must be visible to EVERY viewer (not just whoever
  // clicked), including one who reloads this page mid-commit.
  const [committing, setCommitting] = useState(false);
  const [invoiceCommitting, setInvoiceCommitting] = useState(false);
  // Persisted on po_invoices by runInvoiceCommit() when a background commit
  // fails partway through — see server/routes/poInvoices.js. Without this,
  // a failed commit leaves the invoice silently stuck at its pre-commit
  // status (e.g. still "Store counted") with no visible explanation at all,
  // since the commit itself runs server-side and the failure is nowhere
  // else surfaced to whoever opens this page afterward.
  const [commitError, setCommitError] = useState(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [sendingToStore, setSendingToStore] = useState(false);
  const [status, setStatus] = useState('pending');

  // Reference Name (item 7) — a free-text, optional field now shown as a
  // plain text box in Card 1 (between Location and Date), and mirrored in
  // the post-confirm summary row so it stays editable after confirming too
  // (same dual-placement pattern already used for Invoice Date below).
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [poNumber, setPoNumber] = useState(null);
  const [savingReference, setSavingReference] = useState(false);

  // Invoice date — the date printed on the supplier's invoice itself, not
  // when it was entered here. Native type="date" gives a calendar picker in
  // every modern browser; normalizeDateInput() tolerates a bare MMDD typed
  // fallback for anything that renders it as a plain text field.
  const [invoiceDate, setInvoiceDateState] = useState('');

  // PB qty (2026-10-20, Hera) — optional pallet / box count entered in Card 1
  // when the PO is created. pbMode 'P' = Pallet (default), 'B' = Box; pbQty is
  // a whole number (digits only) or ''. Saved with the invoice as "{n} P/B";
  // not shown again after the invoice exists.
  const [pbMode, setPbMode] = useState('P');
  const [pbQty, setPbQty] = useState('');
  // PB qty in the info strip after the PO exists (2026-12-14, Hera —
  // claude/PO_INFO_STRIP_PB_QTY.md): Purchasing can add / edit it until WH
  // received the PO. pbInfo = the invoice's own fields; pbEdit = the open editor.
  const [pbInfo, setPbInfo] = useState({ by: null, received: false, whSet: false, wh: null });
  const [pbEdit, setPbEdit] = useState(null); // { mode: 'P' | 'B', qty: '' } while editing
  const [savingPb, setSavingPb] = useState(false);
  const [savingDate, setSavingDate] = useState(false);

  // Card 2 (supplier / location)
  const [supplierQuery, setSupplierQuery] = useState('');
  const [supplierId, setSupplierId] = useState(null);
  const [allSuppliers, setAllSuppliers] = useState([]);
  const [supplierDropdownOpen, setSupplierDropdownOpen] = useState(false);
  const [supplierDropStyle, setSupplierDropStyle] = useState({});
  const supplierFieldRef = useRef(null);
  const [supplier, setSupplier] = useState(null); // { id, name, currency, fx_rate }
  const [location, setLocation] = useState('');
  const { names: locationNames } = useLocationMap();
  const [confirmed, setConfirmed] = useState(false);

  // Ship to HQ (2026-10-22, Hera): rules from Purchasing › Settings › Ship to
  // HQ. When the chosen supplier + location match a rule, Card 1 shows the
  // switch ("NOT shipping to HQ" / "Shipping to HQ") with the rule's value as
  // default; it is sent once when the PO is created (a PO NOT shipping to HQ
  // never enters WH › Receive Shipments). No match → no switch, normal PO.
  const [hqShipRules, setHqShipRules] = useState([]);
  const [shipToHq, setShipToHq] = useState(true);
  useEffect(() => {
    fetch('/api/po-settings/hq-ship-rules')
      .then(r => r.json())
      .then(d => setHqShipRules(Array.isArray(d && d.rules) ? d.rules : []))
      .catch(() => setHqShipRules([]));
  }, []);
  const hqShipRule = supplierId && location
    ? hqShipRules.find(r => Number(r.supplierId) === Number(supplierId) && (r.locations || []).includes(location))
    : null;
  useEffect(() => { setShipToHq(hqShipRule ? !!hqShipRule.shipToHq : true); }, [hqShipRule]);
  const shipToHqParam = hqShipRule ? shipToHq : undefined;

  const [editingFxRate, setEditingFxRate] = useState(false);
  const [fxRateInput, setFxRateInput] = useState('');

  // Card 3
  const [csvRows, setCsvRows] = useState([]);
  const [csvFileName, setCsvFileName] = useState('');
  // Informational, non-blocking notices from the last CSV parse (excluded
  // columns, rows skipped for missing quantity/code-or-SKU, cost fallback) —
  // shown as small text under the filename/row-count line. A hard rejection
  // (duplicated header, no quantity column, no Code/SKU column) goes through
  // the regular `error` Banner instead, since it blocks processing outright.
  const [csvNotices, setCsvNotices] = useState([]);
  const [adjustmentDraft, setAdjustmentDraft] = useState('');
  const [adjustmentSaved, setAdjustmentSaved] = useState(null);
  // The adjustment the server last applied (shown under the Subtotal, 2026-12-10)
  const [appliedAdjustment, setAppliedAdjustment] = useState(null); // { type, value } | null

  // Card 4 / result
  const [items, setItems] = useState([]);
  const [hasMissing, setHasMissing] = useState(false);
  const [hasCollision, setHasCollision] = useState(false);
  const [hasMissingCost, setHasMissingCost] = useState(false);
  // One-time notice from the last CSV process pass — rows whose given SKU
  // wasn't found in this supplier's SKU database at all got dropped before
  // ever becoming a line item. Not persisted anywhere server-side, so this
  // is only shown for the process that just ran; it's gone on reload.
  const [excludedSkus, setExcludedSkus] = useState([]);
  const [isPromotional, setIsPromotional] = useState(false);

  // Card 4 — inline editing / selection / add-item
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [editingItemId, setEditingItemId] = useState(null);
  const [editingField, setEditingField] = useState(null); // 'quantity' | 'cost' | 'name' | 'code' | 'sku'
  const [editQtyDraft, setEditQtyDraft] = useState('');
  const [editCostDraft, setEditCostDraft] = useState('');
  // SKU / Name / Supplier ID of a store-added "Extra" line (2026-11-25, Hera).
  const [editTextDraft, setEditTextDraft] = useState('');
  const [savingItemEdit, setSavingItemEdit] = useState(false);
  const [deletingItems, setDeletingItems] = useState(false);
  const [addItemModalOpen, setAddItemModalOpen] = useState(false);
  const [addItemQty, setAddItemQty] = useState('1');
  const [addItemCost, setAddItemCost] = useState('');
  const [addingItem, setAddingItem] = useState(false);
  // "Add Item" on a Store Counted invoice (2026-11-12, Hera): SKU + Quantity,
  // cost from the SKU's supplier metafield group — POST /pending/:id/items/by-sku.
  const [addSkuOpen, setAddSkuOpen] = useState(false);
  const [addSkuValue, setAddSkuValue] = useState('');
  const [addSkuQty, setAddSkuQty] = useState('1');
  const [addingSku, setAddingSku] = useState(false);
  const [addSkuError, setAddSkuError] = useState('');
  // The line item chosen from the search-results dropdown below — replaces
  // the old free-text "SKU or code" input in the add-item modal, since a
  // search result is already a resolved exact SKU. { code, sku, name }.
  const [selectedSearchResult, setSelectedSearchResult] = useState(null);

  // Card 2 — "search this supplier's SKU library" (search-and-add flow).
  // Lets the buyer add line items by search before/without ever uploading a
  // CSV, so an invoice can be built purely from manual search-adds.
  const [lineitemSearchQuery, setLineitemSearchQuery] = useState('');
  const [lineitemSearchResults, setLineitemSearchResults] = useState([]);
  const [lineitemSearchOpen, setLineitemSearchOpen] = useState(false);
  const [lineitemSearchStyle, setLineitemSearchStyle] = useState({});
  const lineitemSearchFieldRef = useRef(null);
  const [searchingLineitems, setSearchingLineitems] = useState(false);

  // Store count (buyer view of the manager's count, once counted) — shows
  // and edits the actual counted quantity itself, not a correction delta.
  const [editingStoreCountId, setEditingStoreCountId] = useState(null);
  const [storeCountDraft, setStoreCountDraft] = useState('');
  const [savingStoreCount, setSavingStoreCount] = useState(false);

  // Actions menu (merged Send to store / Commit later / Commit)
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);

  // Note
  const [noteModalOpen, setNoteModalOpen] = useState(false);
  const [buyerNote, setBuyerNote] = useState(null);
  const [buyerNoteAt, setBuyerNoteAt] = useState(null);
  const [managerNote, setManagerNote] = useState(null);
  const [managerNoteAt, setManagerNoteAt] = useState(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const csvInputRef = useRef(null);

  // Which stored cost field ('invoice_cost' | 'effective_cost') to compare
  // against Supplier cost for the highlight treatment — configured in
  // Settings, separately per supplier currency.
  const [costComparison, setCostComparison] = useState({ cad: 'invoice_cost', usd: 'invoice_cost' });

  useEffect(() => {
    fetch('/api/po-suppliers')
      .then(r => r.json())
      .then(data => setAllSuppliers(Array.isArray(data) ? data : []))
      .catch(() => {});
    fetch('/api/po-settings/cost-comparison')
      .then(r => r.json())
      .then(data => setCostComparison({ cad: data.cad || 'invoice_cost', usd: data.usd || 'invoice_cost' }))
      .catch(() => {});
  }, []);

  const applyInvoicePayload = (inv, its) => {
    setInvoiceId(inv.id);
    setInvoiceNumber(inv.invoice_number || '');
    setPoNumber(inv.po_number || null);
    setSupplierId(inv.supplier_id);
    setSupplierQuery(inv.supplier_name);
    setSupplier({ id: inv.supplier_id, name: inv.supplier_name, currency: inv.supplier_currency, fx_rate: inv.fx_rate });
    setLocation(inv.location);
    setConfirmed(true);
    setAdjustmentSaved(
      inv.adjustment_type
        ? (inv.adjustment_type === 'percentage' ? `${inv.adjustment_value}%` : `${inv.adjustment_value}`)
        : null
    );
    setAppliedAdjustment(inv.adjustment_type ? { type: inv.adjustment_type, value: inv.adjustment_value } : null);
    setPbInfo(pbInfoOf(inv)); // 2026-12-14
    setIsPromotional(inv.is_promotional);
    setInvoiceDateState(inv.invoice_date ? String(inv.invoice_date).slice(0, 10) : '');
    setStatus(inv.status || 'pending');
    setBuyerNote(inv.buyer_note || null);
    setBuyerNoteAt(inv.buyer_note_at || null);
    setManagerNote(inv.manager_note || null);
    setManagerNoteAt(inv.manager_note_at || null);
    setItems(its);
    setHasMissing(inv.has_missing_sku);
    setHasCollision(inv.has_sku_collision);
    setHasMissingCost(inv.has_missing_cost);
    setSelectedIds(new Set());
    setInvoiceCommitting(!!inv.committing);
    setCommitError(inv.commit_error || null);
  };

  // ── Load an existing pending invoice (quiet=true skips the full-page
  // loading spinner — used while polling for commit progress) ─────────────
  const loadInvoiceDetail = useCallback(async (id, quiet = false) => {
    try {
      const res = await fetch(`/api/po-invoices/pending/${id}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      applyInvoicePayload(data.invoice, data.items);
    } catch (e) {
      setError(e.message);
    } finally {
      if (!quiet) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!invoiceIdParam) return;
    loadInvoiceDetail(invoiceIdParam);
  }, [invoiceIdParam, loadInvoiceDetail]);

  // While a commit is in progress (whether this viewer started it, or it was
  // already running when this page loaded — e.g. someone else started it, or
  // this viewer navigated back to it), poll for live progress. The commit
  // itself runs server-side regardless of whether anyone is polling, which
  // is what makes "It is OK to leave this page" true.
  useEffect(() => {
    if (!invoiceCommitting || !invoiceId) return;
    const interval = setInterval(() => loadInvoiceDetail(invoiceId, true), 1500);
    return () => clearInterval(interval);
  }, [invoiceCommitting, invoiceId, loadInvoiceDetail]);

  // Once the background commit finishes (status flips to 'committed', or —
  // now that every commit auto-archives — straight to 'archived'), move on
  // to the committed-detail page — same destination the old synchronous
  // flow navigated to immediately after a successful commit.
  useEffect(() => {
    if ((status === 'committed' || status === 'archived') && invoiceId) {
      navigate(`/buyer/po-receiving/committed/${invoiceId}`, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, invoiceId]);

  // ── Discard-and-reprocess guard ─────────────────────────────────────────
  const guardEdit = useCallback((applyChange) => {
    if (items.length > 0) {
      if (!window.confirm('Editing this will discard the processed result. You will need to click "Process" again. Continue?')) {
        return;
      }
      setItems([]);
      setHasMissing(false);
      setHasCollision(false);
      setHasMissingCost(false);
    }
    applyChange();
  }, [items]);

  // ── Card: supplier dropdown ──────────────────────────────────────────────
  // Shows the full supplier list on open; typing filters that list locally
  // (2026-10-09, Hera: case-INsensitive prefix match — typing "A" narrows
  // to names starting with A, "AB" to names starting with AB; it used to be
  // a case-sensitive "contains" match). The dropdown is
  // rendered via a portal into document.body (positioned with
  // getBoundingClientRect, same pattern as MultiSelectDropdown) so it floats
  // above the Card instead of being clipped by it.
  const openSupplierDropdown = () => {
    if (supplierFieldRef.current) {
      const rect = supplierFieldRef.current.getBoundingClientRect();
      setSupplierDropStyle({
        position: 'fixed',
        top: rect.bottom + 4,
        left: rect.left,
        minWidth: rect.width,
        zIndex: 99999,
        background: 'white',
        border: '1px solid #e1e3e5',
        borderRadius: '8px',
        maxHeight: '260px',
        overflowY: 'auto',
        boxShadow: '0 4px 16px rgba(0,0,0,0.18)',
      });
    }
    setSupplierDropdownOpen(true);
  };

  useEffect(() => {
    if (!supplierDropdownOpen) return;
    const handleClick = (e) => {
      const field = supplierFieldRef.current;
      const drop = document.querySelector('[data-supplier-drop="true"]');
      if (field && !field.contains(e.target) && drop && !drop.contains(e.target)) {
        setSupplierDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [supplierDropdownOpen]);

  // (the group limit applies to the dropdown candidates only — allSuppliers
  // itself stays complete so an already-chosen supplier is always found)
  const groupSuppliers = allSuppliers.filter(s => groupCtx.typesVisible(s.types_carrying));
  const filteredSuppliers = supplierQuery
    ? groupSuppliers.filter(s => (s.name || '').toLowerCase().startsWith(supplierQuery.trimStart().toLowerCase()))
    : groupSuppliers;

  // ── Card 2: line-item search dropdown ───────────────────────────────────
  // Same portal-positioning + outside-click-close pattern as the supplier
  // dropdown above.
  const openLineitemSearchDropdown = () => {
    if (lineitemSearchFieldRef.current) {
      const rect = lineitemSearchFieldRef.current.getBoundingClientRect();
      setLineitemSearchStyle({
        position: 'fixed',
        top: rect.bottom + 4,
        left: rect.left,
        minWidth: rect.width,
        zIndex: 99999,
        background: 'white',
        border: '1px solid #e1e3e5',
        borderRadius: '8px',
        maxHeight: '260px',
        overflowY: 'auto',
        boxShadow: '0 4px 16px rgba(0,0,0,0.18)',
      });
    }
    setLineitemSearchOpen(true);
  };

  useEffect(() => {
    if (!lineitemSearchOpen) return;
    const handleClick = (e) => {
      const field = lineitemSearchFieldRef.current;
      const drop = document.querySelector('[data-lineitem-search-drop="true"]');
      if (field && !field.contains(e.target) && drop && !drop.contains(e.target)) {
        setLineitemSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [lineitemSearchOpen]);

  // SKU → Code → Name waterfall, delegated entirely to the backend (see
  // GET /api/po-suppliers/:id/lineitem-search). Only searches this
  // supplier's own SKU library — nothing to do with the CSV.
  const runLineitemSearch = async () => {
    if (!lineitemSearchQuery.trim() || !supplierId) return;
    setSearchingLineitems(true);
    setError('');
    try {
      const res = await fetch(`/api/po-suppliers/${supplierId}/lineitem-search?q=${encodeURIComponent(lineitemSearchQuery.trim())}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setLineitemSearchResults(Array.isArray(data) ? data : []);
      openLineitemSearchDropdown();
    } catch (e) {
      setError(e.message);
    } finally {
      setSearchingLineitems(false);
    }
  };

  const handleSupplierQueryChange = (val) => {
    guardEdit(() => {
      setSupplierQuery(val);
      setSupplierId(null);
      setSupplier(null);
      openSupplierDropdown();
    });
  };

  const selectSupplier = (s) => {
    setSupplierId(s.id);
    setSupplierQuery(s.name);
    setSupplier(s);
    setSupplierDropdownOpen(false);
    setFxRateInput(s.fx_rate || '');
  };

  const handleConfirm = () => {
    if (!supplierId || !location) return;
    setConfirmed(true);
  };

  // PB qty add / edit in the info strip (2026-12-14). Empty qty clears it.
  const savePb = async () => {
    if (!pbEdit || !invoiceId) return;
    setSavingPb(true);
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/pb`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: pbEdit.mode, qty: pbEdit.qty }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save the P / B qty');
      setPbInfo(pbInfoOf(data));
      setPbEdit(null);
      setDdRefresh(n => n + 1);
    } catch (e) {
      setError(e.message);
    } finally {
      setSavingPb(false);
    }
  };

  const saveSupplierFxRate = async () => {
    guardEdit(async () => {
      try {
        const res = await fetch(`/api/po-suppliers/${supplierId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ currency: supplier.currency, fxRate: fxRateInput }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setSupplier(data);
        setEditingFxRate(false);
      } catch (e) {
        setError(e.message);
      }
    });
  };

  // ── Invoice date ─────────────────────────────────────────────────────────
  const handleDateChange = async (val) => {
    const normalized = normalizeDateInput(val);
    setInvoiceDateState(normalized);
    if (!invoiceId) return; // not yet persisted — will go out with Start to process
    setSavingDate(true);
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoiceDate: normalized || null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
    } catch (e) {
      setError(e.message);
    } finally {
      setSavingDate(false);
    }
  };

  // ── Reference Name (item 7) — plain text box, lives in Card 1 between
  // Location and Date pre-confirm, and mirrored post-confirm ─────────────
  // Typing just updates local state; the value is persisted on blur (if an
  // invoice row already exists) or otherwise goes out with the initial
  // Process/search-add request, same as before.
  const handleReferenceChange = (val) => setInvoiceNumber(val);

  const saveReferenceOnBlur = async () => {
    if (!invoiceId) return; // not yet persisted — goes out with the create/process request
    setSavingReference(true);
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/reference`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ referenceNumber: invoiceNumber.trim() || null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setInvoiceNumber(data.invoice_number || '');
    } catch (e) {
      setError(e.message);
    } finally {
      setSavingReference(false);
    }
  };

  // ── Card 3: CSV upload / adjustment ─────────────────────────────────────
  // The CSV must always have a header row now — no more positional/no-header
  // support. Columns are matched to fields by header text (case-insensitive,
  // trimmed); any column whose header is blank, unrecognized, or a duplicate
  // of an already-used recognized header is excluded, with a notice. See
  // CSV_HEADER_ALIASES for the recognized set.
  const handleCsvUpload = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    guardEdit(() => {
      Papa.parse(file, {
        skipEmptyLines: true,
        complete: (result) => {
          const allRows = result.data;
          setCsvFileName(file.name);
          if (allRows.length === 0) {
            setCsvRows([]);
            setCsvNotices([]);
            setError('CSV is empty.');
            return;
          }

          const headerRow = allRows[0];
          const dataRows = allRows.slice(1);
          const normalize = (h) => (h || '').toString().trim().toLowerCase();

          // Map each recognized field to its (first) column index, tracking
          // exclusion notices for blank/unrecognized/duplicate headers as we
          // go. A duplicate of a recognized header is a hard rejection (see
          // below), not just an exclusion.
          const fieldToIndex = {};
          const columnNotices = [];
          let hasDuplicateHeader = false;

          headerRow.forEach((h, i) => {
            const colNum = i + 1;
            const norm = normalize(h);
            if (!norm) {
              const hasData = dataRows.some(row => (row[i] || '').toString().trim());
              if (hasData) columnNotices.push(`Column ${colNum} excluded: no header.`);
              return;
            }
            const field = CSV_HEADER_ALIASES[norm];
            if (!field) {
              columnNotices.push(`Column ${colNum} excluded: header not recognized.`);
              return;
            }
            if (fieldToIndex[field] !== undefined) {
              hasDuplicateHeader = true;
              return;
            }
            fieldToIndex[field] = i;
          });

          const rejectMessages = [];
          if (hasDuplicateHeader) rejectMessages.push('Processing failed: duplicated header');

          const quantityIdx = fieldToIndex.quantity;
          const anyQuantity = quantityIdx !== undefined
            && dataRows.some(row => (row[quantityIdx] || '').toString().trim());
          if (quantityIdx === undefined || !anyQuantity) {
            rejectMessages.push('processing failed: no quantity');
          }

          const codeIdx = fieldToIndex.code;
          const skuIdx = fieldToIndex.sku;
          if (codeIdx === undefined && skuIdx === undefined) {
            rejectMessages.push('processing failed: no Code or SKU column found');
          }

          if (rejectMessages.length > 0) {
            setCsvRows([]);
            setCsvNotices([]);
            setError(rejectMessages.join('\n'));
            return;
          }

          const nameIdx = fieldToIndex.name;
          const costIdx = fieldToIndex.cost;
          const discountIdx = fieldToIndex.unitDiscount;

          let someQuantityMissing = false;
          let someCodeSkuMissing = false;
          let someCostMissing = costIdx === undefined; // whole column absent → same fallback outcome as blank cells

          const parsed = [];
          for (const row of dataRows) {
            const rowHasAnyValue = row.some(c => (c || '').toString().trim());
            if (!rowHasAnyValue) continue;

            const quantity = (row[quantityIdx] || '').toString().trim();
            if (!quantity) { someQuantityMissing = true; continue; }

            const code = codeIdx !== undefined ? (row[codeIdx] || '').toString().trim() : '';
            const sku = skuIdx !== undefined ? (row[skuIdx] || '').toString().trim() : '';
            if (!code && !sku) { someCodeSkuMissing = true; continue; }

            const cost = costIdx !== undefined ? (row[costIdx] || '').toString().trim() : '';
            if (costIdx !== undefined && !cost) someCostMissing = true;

            parsed.push({
              code,
              sku,
              name: nameIdx !== undefined ? (row[nameIdx] || '').toString().trim() : '',
              quantity,
              cost,
              unitDiscount: discountIdx !== undefined ? (row[discountIdx] || '').toString().trim() : '',
            });
          }

          const notices = [...columnNotices];
          if (someCostMissing) notices.push('Missing cost will default to Supplier Cost.');
          if (someQuantityMissing) notices.push('some row(s) is skipped: no quantity');
          if (someCodeSkuMissing) notices.push('some row(s) is skipped: no Code or SKU');

          setCsvRows(parsed);
          setCsvNotices(notices);
          setError('');
        },
        error: () => setError('Failed to parse CSV'),
      });
    });
    e.target.value = '';
  };

  const handleSaveAdjustment = () => {
    if (!adjustmentDraft.trim()) return;
    guardEdit(() => {
      setAdjustmentSaved(adjustmentDraft.trim());
      setAdjustmentDraft('');
    });
  };

  const handleRemoveAdjustment = () => {
    guardEdit(() => setAdjustmentSaved(null));
  };

  const handleStartToProcess = async () => {
    if (csvRows.length === 0) { setError('Please upload a CSV first.'); return; }
    setProcessing(true);
    setError('');
    try {
      const res = await fetch('/api/po-invoices/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          invoiceId,
          invoiceNumber,
          supplierId,
          location,
          adjustment: adjustmentSaved,
          invoiceDate: invoiceDate || null,
          pbMode,
          pbQty,
          shipToHq: shipToHqParam,
          rows: csvRows,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setItems(data.items);
      setHasMissing(data.hasMissing);
      setHasCollision(data.hasCollision);
      setHasMissingCost(data.hasMissingCost);
      setExcludedSkus(data.excludedSkus || []);
      setPoNumber(data.invoice.po_number);
      setStatus(data.invoice.status || 'pending');
      setPbInfo(pbInfoOf(data.invoice)); // 2026-12-14
      setAppliedAdjustment(data.invoice.adjustment_type ? { type: data.invoice.adjustment_type, value: data.invoice.adjustment_value } : null); // 2026-12-10
      if (!invoiceId) {
        setInvoiceId(data.invoice.id);
        navigate(`/buyer/po-receiving/pending/${data.invoice.id}`, { replace: true });
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setProcessing(false);
    }
  };

  // ── Card 4: inline edit / delete / add ──────────────────────────────────
  const refreshAfterItemsChange = (data) => {
    setItems(data.items);
    setHasMissing(!!data.invoice.has_missing_sku);
    setHasCollision(!!data.invoice.has_sku_collision);
    setHasMissingCost(!!data.invoice.has_missing_cost);
  };

  // editingItemId/editingField together identify a single cell being edited
  // — clicking quantity only ever puts quantity into edit mode, clicking
  // cost only ever puts cost into edit mode, never both at once.
  const startEditQty = (item) => {
    setEditingItemId(item.id);
    setEditingField('quantity');
    setEditQtyDraft(String(item.quantity));
  };

  const startEditCost = (item) => {
    setEditingItemId(item.id);
    setEditingField('cost');
    setEditCostDraft(item.raw_cost !== null && item.raw_cost !== undefined ? String(item.raw_cost) : '');
  };

  const startEditText = (item, field) => {
    setEditingItemId(item.id);
    setEditingField(field);
    setEditTextDraft(item[field] || '');
  };

  const cancelEditItem = () => {
    setEditingItemId(null);
    setEditingField(null);
    setEditQtyDraft('');
    setEditCostDraft('');
    setEditTextDraft('');
  };

  const saveEditItem = async (itemId, field) => {
    setSavingItemEdit(true);
    setError('');
    try {
      const body = field === 'quantity'
        ? { quantity: editQtyDraft }
        : (field === 'name' || field === 'code' || field === 'sku')
          ? { [field]: editTextDraft }
          : { cost: editCostDraft === '' ? null : editCostDraft };
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/items/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      refreshAfterItemsChange(data);
      cancelEditItem();
    } catch (e) {
      setError(e.message);
    } finally {
      setSavingItemEdit(false);
    }
  };

  const toggleSelectItem = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedIds(prev => (prev.size === items.length ? new Set() : new Set(items.map(it => it.id))));
  };

  const handleDeleteSelected = async () => {
    if (selectedIds.size === 0) return;
    if (!window.confirm(`Delete ${selectedIds.size} selected line item(s)? This cannot be undone.`)) return;
    setDeletingItems(true);
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/items`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemIds: [...selectedIds] }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      refreshAfterItemsChange(data);
      setSelectedIds(new Set());
    } catch (e) {
      setError(e.message);
    } finally {
      setDeletingItems(false);
    }
  };

  // Opens the add-item modal for one chosen search result — result is
  // { code, sku, name } from GET .../lineitem-search.
  const openAddItemModal = (result) => {
    setSelectedSearchResult(result);
    setAddItemQty('1');
    setAddItemCost('');
    setLineitemSearchOpen(false);
    setAddItemModalOpen(true);
  };

  // Adds the chosen search result as a new line item. If no invoice exists
  // yet at all (buyer is search-adding before ever uploading a CSV), an
  // empty pending invoice shell is created first via POST /pending, then the
  // item is added to it — mirroring how handleStartToProcess creates the
  // invoice + navigates on first CSV process.
  const handleAddItem = async () => {
    if (!selectedSearchResult) return;
    setAddingItem(true);
    setError('');
    try {
      let targetInvoiceId = invoiceId;
      if (!targetInvoiceId) {
        const createRes = await fetch('/api/po-invoices/pending', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ invoiceNumber, supplierId, location, invoiceDate: invoiceDate || null, pbMode, pbQty, shipToHq: shipToHqParam }),
        });
        const createData = await createRes.json();
        if (!createRes.ok) throw new Error(createData.error);
        targetInvoiceId = createData.invoice.id;
        setInvoiceId(targetInvoiceId);
        setPoNumber(createData.invoice.po_number);
        setStatus(createData.invoice.status || 'pending');
        navigate(`/buyer/po-receiving/pending/${targetInvoiceId}`, { replace: true });
      }

      const res = await fetch(`/api/po-invoices/pending/${targetInvoiceId}/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codeOrSku: selectedSearchResult.sku, quantity: addItemQty, cost: addItemCost || null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      refreshAfterItemsChange(data);
      setAddItemModalOpen(false);
      setSelectedSearchResult(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setAddingItem(false);
    }
  };

  const openAddSku = () => { setAddSkuValue(''); setAddSkuQty('1'); setAddSkuError(''); setAddSkuOpen(true); };
  const handleAddBySku = async () => {
    if (!invoiceId || addingSku) return;
    setAddingSku(true);
    setAddSkuError('');
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/items/by-sku`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: addSkuValue.trim(), quantity: addSkuQty.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not add the item');
      refreshAfterItemsChange(data);
      setAddSkuOpen(false);
    } catch (e) {
      setAddSkuError(e.message);
    } finally {
      setAddingSku(false);
    }
  };

  // ── Store count (buyer-side view/edit) ───────────────────────────────────
  // Shows the manager's actual counted quantity as-is — quantity 10, counted
  // 9 shows "9", not a "-1" correction delta. Editing here saves that same
  // absolute number straight through to the manager's count endpoint.
  const startEditStoreCount = (item) => {
    setEditingStoreCountId(item.id);
    setStoreCountDraft(item.store_count !== null && item.store_count !== undefined ? String(item.store_count) : '');
  };

  const saveStoreCount = async (item) => {
    const absolute = parseInt(storeCountDraft, 10);
    if (isNaN(absolute) || absolute < 0) { setError('Invalid count'); return; }
    setSavingStoreCount(true);
    setError('');
    try {
      // Dedicated Buyer endpoint that REPLACES the count. This used to call
      // the manager's count endpoint, which is additive since multi-count
      // (2026-09-24) — editing 6 to 9 saved 15.
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/items/${item.id}/store-count`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: absolute }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setItems(prev => prev.map(it => (it.id === item.id ? { ...it, ...data } : it)));
      setEditingStoreCountId(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setSavingStoreCount(false);
    }
  };

  // ── Notes ────────────────────────────────────────────────────────────────
  const openNoteModal = () => {
    setNoteDraft('');
    setNoteModalOpen(true);
  };

  const saveBuyerNote = async () => {
    if (!noteDraft.trim()) return;
    setSavingNote(true);
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/notes/buyer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: noteDraft.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setBuyerNote(data.buyer_note);
      setBuyerNoteAt(data.buyer_note_at);
      setNoteDraft('');
    } catch (e) {
      setError(e.message);
    } finally {
      setSavingNote(false);
    }
  };

  const deleteBuyerNote = async () => {
    setSavingNote(true);
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/notes/buyer`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setBuyerNote(null);
      setBuyerNoteAt(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setSavingNote(false);
    }
  };

  // ── Commit / Commit later / Send to store ───────────────────────────────
  const persistPromotionalFlag = async (val) => {
    if (!invoiceId) return;
    await fetch(`/api/po-invoices/pending/${invoiceId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isPromotional: val }),
    });
  };

  const handleTogglePromotional = async (val) => {
    setIsPromotional(val);
    await persistPromotionalFlag(val);
  };

  const handleCommitLater = async () => {
    setActionsMenuOpen(false);
    await persistPromotionalFlag(isPromotional);
    navigate('/buyer/po-receiving/commit-later');
  };

  const handleSendToStore = async () => {
    setActionsMenuOpen(false);
    if (hasMissing) { window.alert('There are line item(s) missing SKU. Please resolve them before sending to store.'); return; }
    if (hasCollision) { window.alert('There are line item(s) with a SKU collision. Please resolve them before sending to store.'); return; }
    if (!window.confirm('Send this invoice to the store for counting? You will not be able to edit line items until the manager finishes counting.')) return;
    setSendingToStore(true);
    setError('');
    try {
      await persistPromotionalFlag(isPromotional);
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/send-to-store`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setStatus(data.status);
    } catch (e) {
      setError(e.message);
    } finally {
      setSendingToStore(false);
    }
  };

  const handleExportPdf = async () => {
    if (!invoiceId) return;
    setExportingPdf(true);
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/${invoiceId}/export-pdf`);
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = buildExportFilename(poNumber || invoiceNumber, supplier?.name, location, invoiceDate);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.message);
    } finally {
      setExportingPdf(false);
    }
  };

  // ── Top-right page action ────────────────────────────────────────────────
  // Its label, meaning, and even whether it appears at all depend on the
  // invoice's current status, per Hera's spec:
  //   - not yet processed, or 'pending' (Commit later): "Discard" — deletes
  //     the invoice outright (or, before Start to process has created a row
  //     at all, is just a plain navigate-away).
  //   - 'sent_to_store': "Cancel Store Task" — pulls it back without any
  //     store cooperation, reverting to 'pending' as if never sent, and
  //     discarding whatever counting the manager has already done.
  //   - 'store_counted': "Discard" — deletes the invoice outright, same as
  //     the pending case.
  //   - 'committed': no button at all (this page is left before that status
  //     is ever seen here — see handleCommitNow's navigate).
  const handleDiscard = async () => {
    if (!window.confirm('Discard this invoice? This will permanently delete it and cannot be undone.')) return;
    try {
      if (invoiceId) {
        const res = await fetch('/api/po-invoices/pending', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [invoiceId] }),
        });
        if (!res.ok) throw new Error('Failed to discard this invoice. Please try again.');
      }
      navigate(backPath);
    } catch (e) {
      setError(e.message);
    }
  };

  const handleCancelStoreTask = async () => {
    if (!window.confirm('Cancel this store task? The invoice will return to Commit Later, and any counting the manager has already entered will be discarded.')) return;
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/cancel-store-task`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setStatus(data.status);
      setItems(prev => prev.map(it => ({ ...it, store_count: null })));
    } catch (e) {
      setError(e.message);
    }
  };

  const handleCommitNow = async () => {
    setActionsMenuOpen(false);
    if (hasMissing) { window.alert('There are line item(s) missing SKU. Please resolve them before committing.'); return; }
    if (hasCollision) { window.alert('There are line item(s) with a SKU collision. Please resolve them before committing.'); return; }
    // The buyer can commit a 'sent_to_store' invoice at any time — it does
    // not have to wait for the manager's count. commitInvoice() on the
    // server falls back to the original invoice quantity for any line item
    // that hasn't been counted yet.
    setCommitting(true);
    setError('');
    setCommitError(null); // optimistic — the server also clears it when it re-acquires the lock
    try {
      await persistPromotionalFlag(isPromotional);
      // The commit itself now runs in the background on the server — this
      // request only starts it and returns immediately (see POST
      // /api/po-invoices/pending/:id/commit). Progress is picked up by the
      // polling effect above, driven off invoiceCommitting; the navigate to
      // the committed-detail page happens once polling shows status flip to
      // 'committed' (see the effect watching `status`).
      const res = await fetch(`/api/po-invoices/pending/${invoiceId}/commit`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      if (data.alreadyCommitted) {
        navigate(`/buyer/po-receiving/committed/${invoiceId}`);
        return;
      }
      setInvoiceCommitting(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setCommitting(false);
    }
  };

  if (loading) {
    return (
      <Page title="Create New Purchase Order" backAction={{ onAction: () => navigate(backPath) }}>
        <Layout><Layout.Section><InlineStack align="center"><Text tone="subdued">Loading...</Text></InlineStack></Layout.Section></Layout>
      </Page>
    );
  }

  const disabled = processing || committing || sendingToStore || invoiceCommitting;
  // Line items can only be edited/deleted/added-to while the invoice is
  // still 'pending' (not yet sent to the store for counting).
  const itemsEditable = status === 'pending';
  const showStoreCountColumn = status === 'sent_to_store' || status === 'store_counted';
  // 2026-11-25 (Hera): a line the store added while counting ("Extra",
  // added_by_store) stays editable for Purchasing — SKU, Name, Supplier ID,
  // Invoice Cost, Qty — until the invoice is committed.
  const extraEditable = (it) => !!it.added_by_store
    && ['pending', 'sent_to_store', 'store_counted'].includes(status) && !invoiceCommitting;

  const isUsdSupplier = supplier?.currency === 'USD';

  // Comparison only ever happens when BOTH Invoice cost and Supplier cost are
  // real values — a row with no CSV cost (fallback-derived, raw_cost null)
  // is never compared/highlighted, regardless of which field the Settings
  // page has configured for this currency to compare against.
  const isHighlighted = (it) => {
    if (it.raw_cost === null || it.raw_cost === undefined) return false;
    if (it.supplier_cost_raw === null || it.supplier_cost_raw === undefined) return false;
    const mode = isUsdSupplier ? costComparison.usd : costComparison.cad;
    const compareField = mode === 'effective_cost' ? it.effective_cost : it.raw_cost;
    if (compareField === null || compareField === undefined) return false;
    return Number(compareField).toFixed(2) !== Number(it.supplier_cost_raw).toFixed(2);
  };

  // A store-counted quantity that doesn't match the invoice quantity — only
  // meaningful once the Store count column is showing and this item has
  // actually been counted.
  // A store-added Extra line with no invoice Qty yet (0) is not a mismatch —
  // it has its own Extra pill.
  const isQtyMismatch = (it) => showStoreCountColumn
    && it.store_count !== null && it.store_count !== undefined
    && !(it.added_by_store && Number(it.quantity) === 0)
    && Number(it.store_count) !== Number(it.quantity);

  // Priority: missing SKU first, then a manually-added (search-add) row,
  // then a cost mismatch highlighted row, then a store-count mismatch row
  // (lower priority than cost — a row that's both stays sorted as a cost
  // mismatch), then everything else.
  // 2026-11-12: a row added with "Add Item" on a Store Counted invoice
  // (added_after_count) is pinned above everything else.
  // 2026-11-25: a line the store added (added_by_store, Extra) is pinned first.
  const sortedItems = [...items].sort((a, b) => {
    const storeDiff = (b.added_by_store ? 1 : 0) - (a.added_by_store ? 1 : 0);
    if (storeDiff !== 0) return storeDiff;
    const addedDiff = (b.added_after_count ? 1 : 0) - (a.added_after_count ? 1 : 0);
    if (addedDiff !== 0) return addedDiff;
    const missingDiff = (b.is_missing ? 1 : 0) - (a.is_missing ? 1 : 0);
    if (missingDiff !== 0) return missingDiff;
    const manualDiff = (b.added_manually ? 1 : 0) - (a.added_manually ? 1 : 0);
    if (manualDiff !== 0) return manualDiff;
    const costDiff = (isHighlighted(b) ? 1 : 0) - (isHighlighted(a) ? 1 : 0);
    if (costDiff !== 0) return costDiff;
    const qtyDiff = (isQtyMismatch(b) ? 1 : 0) - (isQtyMismatch(a) ? 1 : 0);
    if (qtyDiff !== 0) return qtyDiff;
    // Lowest-priority tiebreaker (item 8): alphabetical by Name, only once
    // every highlight/pin-to-top rule above is satisfied.
    return (a.name || '').localeCompare(b.name || '');
  });
  const subtotalCad = items.reduce((sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.effective_cost) || 0), 0);
  // USD subtotal (2026-10-16, Hera): the USD equivalent of the CAD subtotal
  // (CAD ÷ FX rate), so the two always correspond. Was: sum of quantity ×
  // Invoice Cost only, which showed 0.00 when Invoice Cost is empty (Supplier
  // Cost is then used for the math).
  const usdFx = Number(supplier?.fx_rate) || 0;
  const subtotalUsd = isUsdSupplier && usdFx > 0 ? subtotalCad / usdFx : null;
  // The Unit Discount column only shows when the CSV had one (some item has a value).
  const showUnitDiscount = items.some(it => String(it.unit_discount_raw ?? '').trim() !== '');

  // "Partially committed" (2026-10-06, Hera) — display-only, not a database
  // status: no commit is running right now, but some line items were already
  // committed to Shopify (the background commit died partway, e.g. network
  // error, or its lock was released manually). The real `status` is untouched
  // so every status-based behavior (action button config, filters) is
  // unchanged — only the pill and the banner below differ.
  const partiallyCommitted = !invoiceCommitting
    && status !== 'committed' && status !== 'archived'
    && items.some(i => i.committed);
  const pill = partiallyCommitted
    ? { label: 'Partially committed', tone: 'critical' }
    : (STATUS_PILLS[status] || STATUS_PILLS.pending);

  const headerActions = status === 'sent_to_store'
    ? [{ content: 'Cancel Store Task', destructive: true, onAction: handleCancelStoreTask, disabled }]
    : (status === 'committed' || status === 'archived')
      ? undefined
      : [{ content: 'Discard', destructive: true, onAction: handleDiscard, disabled }];

  return (
    <Page
      title={invoiceId ? (poNumber || invoiceNumber || 'Invoice') : 'Create New Purchase Order'}
      titleMetadata={invoiceId ? (
        <InlineStack gap="150" blockAlign="center" wrap>
          <Badge tone={pill.tone}>{pill.label}</Badge>
          <DDList entries={poEntries(dd, invoiceId)} />
          <PBGreyPill pb={poPb(dd, invoiceId)} />
        </InlineStack>
      ) : undefined}
      backAction={{ onAction: () => navigate(backPath) }}
      secondaryActions={headerActions}
    >
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            {error && (
              <Banner tone="critical" onDismiss={() => setError('')}>
                <div style={{ whiteSpace: 'pre-line' }}>{error}</div>
              </Banner>
            )}

            {/* Persisted failure from a past background commit attempt (see
                commitError state above) — distinct from `error`, which is
                only ever a local, this-page-session message. Dismissing this
                only hides it locally; it comes back on reload until a fresh
                commit attempt actually clears it server-side. */}
            {partiallyCommitted && (
              <Banner tone="critical">
                This invoice was not fully committed because of a network error. Please click Commit to continue committing. Line items that have already been committed will not be committed again.
              </Banner>
            )}

            {commitError && !invoiceCommitting && (
              <Banner tone="critical" onDismiss={() => setCommitError(null)}>
                <div style={{ whiteSpace: 'pre-line' }}>Commit failed: {commitError}</div>
              </Banner>
            )}

            {!invoiceId && items.length === 0 && (
              <Text tone="subdued" variant="bodySm">if you leave this page before processing, all input info will be discarded.</Text>
            )}
            {invoiceId && (
              <Text tone="subdued" variant="bodySm">
                {items.length > 0 ? 'if you leave this page, this invoice will be saved to Commit Later' : ''}
              </Text>
            )}

            {!confirmed ? (
              <Card>
                <BlockStack gap="200">
                  <InlineStack gap="400" wrap align="start" blockAlign="start">
                    <div ref={supplierFieldRef} style={{ minWidth: 220, position: 'relative' }}>
                      <TextField
                        label="Supplier"
                        value={supplierQuery}
                        onChange={handleSupplierQueryChange}
                        onFocus={openSupplierDropdown}
                        autoComplete="off"
                        disabled={disabled}
                      />
                      {supplierDropdownOpen && filteredSuppliers.length > 0 && ReactDOM.createPortal(
                        <div data-supplier-drop="true" style={supplierDropStyle}>
                          {filteredSuppliers.map(s => (
                            <div
                              key={s.id}
                              style={{ padding: '8px 12px', cursor: 'pointer' }}
                              onClick={() => selectSupplier(s)}
                            >
                              {s.name}
                            </div>
                          ))}
                        </div>,
                        document.body
                      )}
                    </div>

                    <div style={{ minWidth: 160 }}>
                      <div style={{ fontSize: '13px', color: '#6d7175', marginBottom: '4px', lineHeight: '1.4', fontWeight: '400' }}>Receiving Location</div>
                      <select
                        value={location}
                        onChange={(e) => setLocation(e.target.value)}
                        disabled={disabled}
                        style={{
                          width: '100%', height: '36px', padding: '0 10px',
                          border: '1px solid #c9cccf', borderRadius: '8px', fontSize: '14px',
                          boxSizing: 'border-box', background: 'white',
                        }}
                      >
                        <option value="">location</option>
                        {locationNames.map(l => <option key={l} value={l}>{l}</option>)}
                        {/* An existing invoice whose saved location is not (or not yet)
                            in the shared list still shows its real value instead of
                            the blank placeholder. */}
                        {location && !locationNames.includes(location) && (
                          <option key={location} value={location}>{location}</option>
                        )}
                      </select>
                    </div>

                    {/* PB qty: the label is a switch between Pallet and Box. */}
                    <div style={{ width: 110 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, minHeight: 20 }}>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={pbMode === 'B'}
                          aria-label="Switch between Pallet and Box"
                          disabled={disabled}
                          onClick={() => setPbMode(m => (m === 'P' ? 'B' : 'P'))}
                          style={{
                            width: 30, height: 16, borderRadius: 8, border: 'none', padding: 0, position: 'relative',
                            background: pbMode === 'B' ? '#303030' : '#8a8a8a', cursor: disabled ? 'default' : 'pointer', flex: '0 0 auto',
                          }}
                        >
                          <span style={{
                            position: 'absolute', top: 2, left: pbMode === 'B' ? 16 : 2, width: 12, height: 12,
                            borderRadius: '50%', background: 'white', transition: 'left 0.15s',
                          }} />
                        </button>
                        <span style={{ fontSize: '13px', color: '#303030', lineHeight: '1.4' }}>{pbMode === 'B' ? 'Box' : 'Pallet'}</span>
                      </div>
                      <TextField
                        label=""
                        labelHidden
                        value={pbQty}
                        onChange={(v) => setPbQty(String(v).replace(/\D/g, ''))}
                        inputMode="numeric"
                        autoComplete="off"
                        disabled={disabled}
                      />
                    </div>

                    <div style={{ minWidth: 180 }}>
                      <TextField
                        label="Invoice Number"
                        placeholder="optional"
                        value={invoiceNumber}
                        onChange={handleReferenceChange}
                        onBlur={saveReferenceOnBlur}
                        autoComplete="off"
                        disabled={disabled}
                      />
                    </div>

                    <div style={{ minWidth: 160 }}>
                      <TextField
                        label="Invoice Date"
                        type="date"
                        value={invoiceDate}
                        onChange={handleDateChange}
                        autoComplete="off"
                        disabled={disabled}
                      />
                    </div>

                  </InlineStack>

                  {/* Bottom row (2026-10-22, Hera): Ship to HQ switch on the left
                      (only when a rule matches), Confirm on the right — main
                      action buttons always sit on the right. Confirm used to be
                      the last item of the row above. */}
                  <InlineStack align="space-between" blockAlign="center" wrap>
                    <div>
                      {hqShipRule && (
                        <InlineStack gap="200" blockAlign="center">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={shipToHq}
                            aria-label="Shipping to HQ"
                            disabled={disabled}
                            onClick={() => setShipToHq(v => !v)}
                            style={{
                              width: 40, height: 22, borderRadius: 11, border: '2px solid #c9cccf', padding: 0, position: 'relative',
                              background: shipToHq ? '#303030' : '#f1f1f1', cursor: disabled ? 'default' : 'pointer', flex: '0 0 auto',
                            }}
                          >
                            <span style={{
                              position: 'absolute', top: 2, left: shipToHq ? 20 : 2, width: 14, height: 14,
                              borderRadius: '50%', background: shipToHq ? 'white' : '#303030', transition: 'left 0.15s',
                            }} />
                          </button>
                          <span style={{ fontSize: '13px', fontWeight: 600, color: '#303030' }}>
                            {shipToHq ? 'Shipping to HQ' : 'NOT shipping to HQ'}
                          </span>
                        </InlineStack>
                      )}
                    </div>
                    <Button variant="primary" onClick={handleConfirm} disabled={disabled || !supplierId || !location}>
                      Confirm
                    </Button>
                  </InlineStack>

                  {supplierQuery && filteredSuppliers.length === 0 && !supplierId && (
                    <Text tone="critical" variant="bodySm">
                      Supplier may not be added yet, add it and mapping its code with SKU first.
                    </Text>
                  )}
                </BlockStack>
              </Card>
            ) : (
              // Info strip after the PO exists — re-laid out 2026-12-14 (Hera,
              // claude/PO_INFO_STRIP_PB_QTY.md): Supplier + currency pill · FX
              // Rate (USD only, Edit as a text link) · Receiving · P/B qty (Add /
              // Edit until WH received it) · Invoice Number · Invoice Date (plain
              // text; still input boxes while the PO is Pending). Was one row
              // of Supplier / currency / rate / Edit button / "Receiving
              // Location: …" / two boxed fields.
              (() => {
                const pbBy = parsePbText(pbInfo.by);
                const pbWh = parsePbText(pbInfo.wh);
                const changedByWh = pbInfo.received && pbInfo.whSet && pbInfo.wh !== pbInfo.by;
                const unitOf = (p) => (p ? (p.mode === 'B' ? 'Box qty' : 'Pallet qty') : 'P/B qty');
                const pbLabel = pbEdit ? (pbEdit.mode === 'B' ? 'Box qty' : 'Pallet qty') : unitOf(changedByWh ? (pbWh || pbBy) : pbBy);
                const pbEditable = !pbInfo.received;
                const openPb = () => setPbEdit({ mode: pbBy ? pbBy.mode : 'P', qty: pbBy ? pbBy.qty : '' });
                return (
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', columnGap: 40, rowGap: 12 }}>
                    <InfoField label="Supplier">
                      <span style={{ fontWeight: 650, fontSize: 15 }}>{supplier.name}</span>
                      <span style={{ background: '#e3e3e3', borderRadius: 999, padding: '0 10px', fontSize: 13, lineHeight: '22px' }}>{supplier.currency}</span>
                    </InfoField>
                    {supplier.currency === 'USD' && (
                      <InfoField label="FX Rate">
                        {editingFxRate ? (
                          <>
                            <div style={{ width: 90 }}>
                              <TextField label="" labelHidden type="number" value={String(fxRateInput)} onChange={setFxRateInput} autoComplete="off" />
                            </div>
                            <LinkBtn onClick={saveSupplierFxRate}>Save</LinkBtn>
                            <LinkBtn onClick={() => setEditingFxRate(false)}>Cancel</LinkBtn>
                          </>
                        ) : (
                          <>
                            <span>{supplier.fx_rate}</span>
                            <LinkBtn onClick={() => setEditingFxRate(true)}>Edit</LinkBtn>
                          </>
                        )}
                      </InfoField>
                    )}
                    <InfoField label="Receiving">{location}</InfoField>
                    <InfoField label={pbLabel}>
                      {pbEdit ? (
                        <>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={pbEdit.mode === 'B'}
                            aria-label="Switch between Pallet and Box"
                            onClick={() => setPbEdit(p => ({ ...p, mode: p.mode === 'P' ? 'B' : 'P' }))}
                            style={{
                              width: 30, height: 16, borderRadius: 8, border: 'none', padding: 0, position: 'relative',
                              background: pbEdit.mode === 'B' ? '#303030' : '#8a8a8a', cursor: 'pointer', flex: '0 0 auto',
                            }}
                          >
                            <span style={{
                              position: 'absolute', top: 2, left: pbEdit.mode === 'B' ? 16 : 2, width: 12, height: 12,
                              borderRadius: '50%', background: 'white', transition: 'left 0.15s',
                            }} />
                          </button>
                          <span style={{ fontSize: 13 }}>{pbEdit.mode === 'B' ? 'Box' : 'Pallet'}</span>
                          <div style={{ width: 70 }}>
                            <TextField label="" labelHidden value={pbEdit.qty} inputMode="numeric" autoComplete="off"
                              onChange={(v) => setPbEdit(p => ({ ...p, qty: String(v).replace(/\D/g, '') }))} />
                          </div>
                          <LinkBtn onClick={savePb} disabled={savingPb}>{savingPb ? 'Saving...' : 'Save'}</LinkBtn>
                          <LinkBtn onClick={() => setPbEdit(null)} disabled={savingPb}>Cancel</LinkBtn>
                        </>
                      ) : changedByWh ? (
                        // WH received a different qty: Purchasing's struck through, then WH's
                        <>
                          {pbBy && <s style={{ color: '#8a8a8a' }}>{pbInfo.by}</s>}
                          <span>{pbWh ? pbInfo.wh : '—'}</span>
                          <span style={{ fontSize: 12, color: '#6d7175' }}>WH</span>
                        </>
                      ) : (
                        <>
                          {pbBy ? <span>{pbBy.qty}</span> : (!pbEditable && <span>—</span>)}
                          {pbEditable && <LinkBtn onClick={openPb} disabled={disabled}>{pbBy ? 'Edit' : 'Add'}</LinkBtn>}
                        </>
                      )}
                    </InfoField>
                    <div style={{ flex: 1, minWidth: 0 }} />
                    {itemsEditable ? (
                      <>
                        <div style={{ width: 160 }}>
                          <TextField
                            label="Invoice Number"
                            placeholder="optional"
                            value={invoiceNumber}
                            onChange={handleReferenceChange}
                            onBlur={saveReferenceOnBlur}
                            autoComplete="off"
                            disabled={disabled}
                          />
                          {savingReference && <Text tone="subdued" variant="bodySm">Saving...</Text>}
                        </div>
                        <div style={{ width: 150 }}>
                          <TextField
                            label="Invoice Date"
                            type="date"
                            value={invoiceDate}
                            onChange={handleDateChange}
                            autoComplete="off"
                            disabled={disabled}
                          />
                          {savingDate && <Text tone="subdued" variant="bodySm">Saving...</Text>}
                        </div>
                      </>
                    ) : (
                      <>
                        <InfoField label="Invoice Number">{invoiceNumber || '—'}</InfoField>
                        <InfoField label="Invoice Date">{invoiceDate ? (() => { const [y, m, d] = invoiceDate.split('-'); return `${m}/${d}/${y}`; })() : '—'}</InfoField>
                      </>
                    )}
                  </div>
                );
              })()
            )}

            {confirmed && itemsEditable && (
              <Card>
                {/* A 4-column grid (Upload CSV | filler | Add adjustment | Start to
                    process), 2 rows (labels, controls). Grid auto-sizes each row to
                    its tallest cell, so the label row and the control row line up
                    across all three columns even though "Start to process" has no
                    label of its own above it. */}
                <div style={{ display: 'grid', gridTemplateColumns: '20% 1fr 20% 20%', columnGap: '16px', rowGap: '8px' }}>
                  <div style={{ gridColumn: '1', gridRow: '1' }}>
                    <InfoTooltip text={CSV_FORMAT_TOOLTIP}>
                      <Text variant="bodySm">CSV Headers</Text>
                    </InfoTooltip>
                  </div>
                  <div style={{ gridColumn: '2', gridRow: '1' }}>
                    <InfoTooltip text={LINEITEM_SEARCH_TOOLTIP}>
                      <Text variant="bodySm">Search Logic</Text>
                    </InfoTooltip>
                  </div>
                  <div style={{ gridColumn: '3', gridRow: '1' }}>
                    <InfoTooltip text={ADJUSTMENT_TOOLTIP}>
                      <Text variant="bodySm">Adjustment</Text>
                    </InfoTooltip>
                  </div>

                  <div style={{ gridColumn: '1', gridRow: '2' }}>
                    <input
                      type="file"
                      accept=".csv"
                      ref={csvInputRef}
                      style={{ display: 'none' }}
                      onChange={handleCsvUpload}
                    />
                    <Button fullWidth onClick={() => csvInputRef.current.click()} disabled={disabled}>Upload CSV</Button>
                  </div>
                  <div style={{ gridColumn: '2', gridRow: '2' }}>
                    <div ref={lineitemSearchFieldRef} style={{ position: 'relative' }}>
                      <InlineStack gap="150" blockAlign="center" wrap={false}>
                        <div style={{ flex: 1 }}>
                          <TextField
                            label="" labelHidden
                            placeholder="SKU, Code or Name"
                            value={lineitemSearchQuery}
                            onChange={setLineitemSearchQuery}
                            autoComplete="off"
                            disabled={disabled || !supplierId}
                          />
                        </div>
                        <Button
                          onClick={runLineitemSearch}
                          loading={searchingLineitems}
                          disabled={disabled || !supplierId || !lineitemSearchQuery.trim()}
                        >
                          Search
                        </Button>
                      </InlineStack>
                    </div>
                    {lineitemSearchOpen && ReactDOM.createPortal(
                      <div data-lineitem-search-drop="true" style={lineitemSearchStyle}>
                        {lineitemSearchResults.length === 0 ? (
                          <div style={{ padding: '10px 12px', color: '#6d7175' }}>No matches</div>
                        ) : (
                          lineitemSearchResults.map(r => (
                            <div
                              key={`${r.code || ''}-${r.sku}`}
                              style={{
                                padding: '8px 12px', display: 'flex', justifyContent: 'space-between',
                                alignItems: 'center', gap: '12px', borderBottom: '1px solid #f1f2f3',
                              }}
                            >
                              <span>{r.sku} — {r.name || '(no name)'}</span>
                              <Button size="slim" onClick={() => openAddItemModal(r)} disabled={disabled}>+</Button>
                            </div>
                          ))
                        )}
                      </div>,
                      document.body
                    )}
                  </div>
                  <div style={{ gridColumn: '3', gridRow: '2' }}>
                    {adjustmentSaved ? (
                      <InlineStack gap="150" blockAlign="center">
                        <Text>{adjustmentSaved.endsWith('%') ? `${adjustmentSaved} added` : `$${adjustmentSaved} added`}</Text>
                        <span style={{ cursor: 'pointer', color: '#d72c0d' }} onClick={handleRemoveAdjustment}>×</span>
                      </InlineStack>
                    ) : (
                      <InlineStack gap="150" blockAlign="center">
                        <div style={{ flex: 1 }}>
                          <TextField label="" labelHidden placeholder={isUsdSupplier ? 'amount in USD' : 'amount'} value={adjustmentDraft} onChange={setAdjustmentDraft} autoComplete="off" disabled={disabled} />
                        </div>
                        {adjustmentDraft && <Button size="slim" onClick={handleSaveAdjustment}>Save</Button>}
                      </InlineStack>
                    )}
                  </div>
                  <div style={{ gridColumn: '4', gridRow: '2' }}>
                    <Button variant="primary" fullWidth onClick={handleStartToProcess} loading={processing} disabled={disabled}>
                      Process
                    </Button>
                  </div>
                </div>
              </Card>
            )}

            {(csvFileName || processing) && (
              <BlockStack gap="100">
                {csvFileName && <Text tone="subdued" variant="bodySm">{csvFileName} — {csvRows.length} row(s)</Text>}
                {csvNotices.map((n, i) => (
                  <Text key={i} tone="subdued" variant="bodySm">{n}</Text>
                ))}
                {processing && <Text tone="subdued" variant="bodySm">Processing…</Text>}
              </BlockStack>
            )}

            {excludedSkus.length > 0 && (
              <Text tone="critical" variant="bodySm">
                Excluded SKU {excludedSkus.join(', ')}: not found in supplier database
              </Text>
            )}

            {items.length > 0 && (
              <InlineStack align="space-between" blockAlign="center" wrap>
                <InlineStack gap="400" blockAlign="center">
                  <InfoTooltip text={COMMITTING_RULE_TOOLTIP}>
                    <Text variant="bodySm" tone="subdued">Committing rule</Text>
                  </InfoTooltip>
                  {hasMissing && (
                    <InfoTooltip text={MISSING_SKU_TOOLTIP}>
                      <Text tone="critical" variant="bodySm">There is(are) lineitem(s) missing SKU</Text>
                    </InfoTooltip>
                  )}
                  {hasCollision && (
                    <InfoTooltip text={COLLISION_TOOLTIP}>
                      <Text tone="critical" variant="bodySm">There is(are) lineitem(s) with a SKU collision</Text>
                    </InfoTooltip>
                  )}
                  {hasMissingCost && (
                    <InfoTooltip text={MISSING_COST_TOOLTIP}>
                      <Text tone="critical" variant="bodySm">There is(are) lineitem(s) missing cost</Text>
                    </InfoTooltip>
                  )}
                </InlineStack>
                <InlineStack gap="300" blockAlign="center">
                  {itemsEditable && (
                    <InfoTooltip text="When checked, only inventory will be committed, cost field will not be updated, and also this cost will be excluded from the supplier's average cost calculation.">
                      <Checkbox label="Promotional PO" checked={isPromotional} onChange={handleTogglePromotional} />
                    </InfoTooltip>
                  )}
                  <Button onClick={openNoteModal}>
                    Note{(buyerNote || managerNote) ? ' •' : ''}
                  </Button>
                  <Button onClick={handleExportPdf} loading={exportingPdf} disabled={exportingPdf}>Export PDF</Button>
                  {status === 'sent_to_store' && (
                    <Text tone="subdued" variant="bodySm">Waiting for the store to count this invoice.</Text>
                  )}
                  {status === 'store_counted' && !invoiceCommitting && (
                    <Button onClick={openAddSku} disabled={committing}>Add Item</Button>
                  )}
                  {invoiceCommitting ? (
                    <BlockStack gap="100">
                      <Button disabled loading>
                        {`Committing ${items.filter(i => i.committed).length} / ${items.length}`}
                      </Button>
                      <Text variant="bodySm" tone="subdued">It is OK to leave this page</Text>
                    </BlockStack>
                  ) : (() => {
                    // The merged action button's default (main) action and
                    // its collapsed dropdown options both depend on the
                    // invoice's current status — per Hera's spec:
                    //   pending        → default Send to store, dropdown [Commit later, Commit]
                    //   sent_to_store  → default Commit later,  dropdown [Commit]
                    //   store_counted  → default Commit,        dropdown [Commit later]
                    // 2026-10 (Hera): the "Commit later" button is no longer
                    // offered on the invoice detail page. Now:
                    //   pending        → default Send to store, dropdown [Commit]
                    //   sent_to_store  → Commit (single button, no dropdown)
                    //   store_counted  → Commit (single button, no dropdown)
                    // (the commit_later entry and handleCommitLater are kept
                    // below, just not listed in CONFIG.) A status with an
                    // empty dropdown renders a plain button without the arrow.
                    const ACTIONS = {
                      send_to_store: { content: 'Send to store', onAction: handleSendToStore, loading: sendingToStore },
                      commit_later: { content: 'Commit later', onAction: handleCommitLater },
                      commit: { content: 'Commit', onAction: handleCommitNow, loading: committing },
                    };
                    const CONFIG = {
                      pending: { default: 'send_to_store', dropdown: ['commit'] },
                      sent_to_store: { default: 'commit', dropdown: [] },
                      store_counted: { default: 'commit', dropdown: [] },
                    };
                    const config = CONFIG[status] || CONFIG.pending;
                    const defaultAction = ACTIONS[config.default];
                    const dropdownActions = config.dropdown.map(key => ACTIONS[key]);
                    if (dropdownActions.length === 0) {
                      return (
                        <Button variant="primary" onClick={defaultAction.onAction} loading={defaultAction.loading} disabled={disabled}>
                          {defaultAction.content}
                        </Button>
                      );
                    }
                    return (
                      <Popover
                        active={actionsMenuOpen}
                        onClose={() => setActionsMenuOpen(false)}
                        activator={
                          <ButtonGroup variant="segmented">
                            <Button variant="primary" onClick={defaultAction.onAction} loading={defaultAction.loading}>
                              {defaultAction.content}
                            </Button>
                            <Button variant="primary" onClick={() => setActionsMenuOpen(v => !v)} disclosure disabled={disabled} />
                          </ButtonGroup>
                        }
                      >
                        <ActionList
                          items={dropdownActions.map(a => ({
                            content: a.content,
                            onAction: () => { setActionsMenuOpen(false); a.onAction(); },
                          }))}
                        />
                      </Popover>
                    );
                  })()}
                </InlineStack>
              </InlineStack>
            )}

            {itemsEditable && items.length > 0 && (
              <InlineStack gap="200" blockAlign="center">
                <Button
                  tone="critical"
                  onClick={handleDeleteSelected}
                  disabled={selectedIds.size === 0 || deletingItems}
                  loading={deletingItems}
                >
                  Delete selected{selectedIds.size > 0 ? ` (${selectedIds.size})` : ''}
                </Button>
              </InlineStack>
            )}

            {items.length > 0 && (
              <Card>
                <BlockStack gap="200">
                  <InlineStack align="end">
                    <Text variant="bodyMd" as="span">
                      Subtotal{subtotalUsd !== null ? ` USD$${fmtMoney(subtotalUsd)}` : ''}
                      {'\u00A0\u00A0\u00A0'}
                      <span style={{ fontWeight: 700 }}>CAD${fmtMoney(subtotalCad)}</span>
                    </Text>
                  </InlineStack>
                  <AdjustmentLine items={items} subtotalCad={subtotalCad} isUsd={isUsdSupplier}
                    type={appliedAdjustment && appliedAdjustment.type} value={appliedAdjustment && appliedAdjustment.value} />
                  {/* Store line-item notes (2026-10-22): hover a row with a note → its text. */}
                  <LineNoteHover>
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                      <thead>
                        <tr style={{ borderBottom: '2px solid #e1e3e5' }}>
                          {itemsEditable && (
                            <th style={{ padding: '8px 6px' }}>
                              <input type="checkbox" checked={items.length > 0 && selectedIds.size === items.length} onChange={toggleSelectAll} />
                            </th>
                          )}
                          {/* Column order (2026-10-21, Hera): SKU, Name, Supplier ID (was
                              Product ID), Invoice Cost, [Unit Discount], Actual Cost (was
                              Effective Cost), List Cost (was Supplier Cost), Qty, Store Count. */}
                          {['SKU', 'Name', 'Supplier ID'].map(h => (
                            <th key={h} style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>{h}</th>
                          ))}
                          <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Invoice Cost</th>
                          {showUnitDiscount && (
                            <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Unit Discount</th>
                          )}
                          <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>
                            <InfoTooltip text={isUsdSupplier ? EFFECTIVE_COST_TOOLTIP_USD : EFFECTIVE_COST_TOOLTIP_CAD}>
                              Actual Cost
                            </InfoTooltip>
                          </th>
                          <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>List Cost</th>
                          <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Qty</th>
                          {showStoreCountColumn && (
                            <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Store Count</th>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {sortedItems.map((it, i) => {
                          const highlighted = isHighlighted(it);
                          const compareMode = isUsdSupplier ? costComparison.usd : costComparison.cad;
                          const hasRawCost = it.raw_cost !== null && it.raw_cost !== undefined;
                          const hasEffectiveCost = it.effective_cost !== null && it.effective_cost !== undefined;
                          // USD supplier only: strike through, next to effective cost, what
                          // the invoice cost would be with no discount/adjustment applied —
                          // just converted straight to CAD — whenever discount/adjustment
                          // actually changed the number. Not shown for CAD suppliers, since
                          // Invoice cost is already displayed right next to it in that case.
                          const rawCostCad = isUsdSupplier && hasRawCost ? Number(it.raw_cost) * Number(supplier?.fx_rate || 1) : null;
                          const showStrike = isUsdSupplier && rawCostCad !== null && hasEffectiveCost
                            && rawCostCad.toFixed(2) !== Number(it.effective_cost).toFixed(2);
                          const isEditingQty = editingItemId === it.id && editingField === 'quantity';
                          const isEditingCost = editingItemId === it.id && editingField === 'cost';
                          // (not for a store-added Extra line — its original 0 means "not on the invoice")
                          const qtyEdited = !it.added_by_store && it.quantity_original !== null && it.quantity_original !== undefined
                            && Number(it.quantity_original) !== Number(it.quantity);
                          const costEdited = it.raw_cost_original !== null && it.raw_cost_original !== undefined
                            && hasRawCost && Number(it.raw_cost_original) !== Number(it.raw_cost);
                          const qtyMismatch = isQtyMismatch(it);
                          // Cost mismatch (yellow) always wins when a row is both —
                          // the store-count mismatch still gets its red bold value,
                          // just not the row-wide highlight color.
                          // 2026-11-12: a row added with "Add Item" (Store Counted) gets a
                          // light blue, ahead of the other highlights.
                          const rowBackground = it.added_after_count ? '#eaf4ff' : (highlighted ? '#fff8e1' : (qtyMismatch ? '#fdeceb' : undefined));
                          return (
                            <tr key={it.id} data-line-note={it.line_note || undefined} style={{ borderBottom: '1px solid #f1f1f1', background: rowBackground }}>
                              {itemsEditable && (
                                <td style={{ padding: '10px 6px' }}>
                                  <input type="checkbox" checked={selectedIds.has(it.id)} onChange={() => toggleSelectItem(it.id)} />
                                </td>
                              )}
                              {/* Name rendered before Product ID (it.code) to match the
                                  swapped header order above. */}
                              {/* 2026-11-25: SKU of a store-added Extra line is editable too. */}
                              {['sku', 'name', 'code'].map(field => (field === 'sku' && !(editingItemId === it.id && editingField === 'sku') && !extraEditable(it)) ? (
                              <td key={field} style={{ padding: '10px' }}>
                                {it.is_missing ? (
                                  <InlineStack gap="100" blockAlign="center">
                                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#d72c0d', display: 'inline-block' }} />
                                    <Text tone="critical">missing</Text>
                                  </InlineStack>
                                ) : it.sku}
                              </td>
                              ) : (
                                <td key={field} style={{ padding: '10px' }}>
                                  {editingItemId === it.id && editingField === field ? (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}>
                                      <input
                                        type="text"
                                        value={editTextDraft}
                                        onChange={(e) => setEditTextDraft(e.target.value)}
                                        onKeyDown={(e) => { if (e.key === 'Enter' && !savingItemEdit) saveEditItem(it.id, field); }}
                                        autoFocus
                                        style={{
                                          width: field === 'name' ? '14em' : (field === 'sku' ? '9em' : '7em'), padding: '4px 6px', fontSize: '13px',
                                          border: '1px solid #c9cccf', borderRadius: '6px', boxSizing: 'content-box',
                                        }}
                                      />
                                      <button
                                        onClick={() => saveEditItem(it.id, field)}
                                        disabled={savingItemEdit}
                                        title="Save"
                                        style={{
                                          width: '22px', height: '22px', padding: 0, lineHeight: 1,
                                          border: '1px solid #008060', borderRadius: '4px', background: '#e3f1df',
                                          color: '#008060', cursor: savingItemEdit ? 'default' : 'pointer', fontWeight: 700,
                                        }}
                                      >✓</button>
                                      <button
                                        onClick={cancelEditItem}
                                        disabled={savingItemEdit}
                                        title="Cancel"
                                        style={{
                                          width: '22px', height: '22px', padding: 0, lineHeight: 1,
                                          border: '1px solid #c9cccf', borderRadius: '4px', background: 'white',
                                          color: '#6d7175', cursor: savingItemEdit ? 'default' : 'pointer', fontWeight: 700,
                                        }}
                                      >✕</button>
                                    </span>
                                  ) : extraEditable(it) ? (
                                    // Store-added Extra line: click to fill in (2026-11-25).
                                    <span style={{ cursor: 'pointer' }} onClick={() => startEditText(it, field)}>
                                      {it[field] || <span style={{ color: '#8c9196' }}>—</span>}
                                    </span>
                                  ) : it[field]}
                                </td>
                              ))}
                              <td style={{ padding: '10px', fontWeight: highlighted && compareMode === 'invoice_cost' ? 'bold' : undefined }}>
                                {isEditingCost ? (
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}>
                                    <input
                                      type="number"
                                      value={editCostDraft}
                                      onChange={(e) => setEditCostDraft(e.target.value)}
                                      placeholder="—"
                                      autoFocus
                                      style={{
                                        width: '4.5em', padding: '4px 6px', fontSize: '13px',
                                        border: '1px solid #c9cccf', borderRadius: '6px', boxSizing: 'content-box',
                                      }}
                                    />
                                    <button
                                      onClick={() => saveEditItem(it.id, 'cost')}
                                      disabled={savingItemEdit}
                                      title="Save"
                                      style={{
                                        width: '22px', height: '22px', padding: 0, lineHeight: 1,
                                        border: '1px solid #008060', borderRadius: '4px', background: '#e3f1df',
                                        color: '#008060', cursor: savingItemEdit ? 'default' : 'pointer', fontWeight: 700,
                                      }}
                                    >✓</button>
                                    <button
                                      onClick={cancelEditItem}
                                      disabled={savingItemEdit}
                                      title="Cancel"
                                      style={{
                                        width: '22px', height: '22px', padding: 0, lineHeight: 1,
                                        border: '1px solid #c9cccf', borderRadius: '4px', background: 'white',
                                        color: '#6d7175', cursor: savingItemEdit ? 'default' : 'pointer', fontWeight: 700,
                                      }}
                                    >✕</button>
                                  </span>
                                ) : (itemsEditable || extraEditable(it)) ? (
                                  <span style={{ cursor: 'pointer' }} onClick={() => startEditCost(it)}>
                                    {costEdited && (
                                      <span style={{ textDecoration: 'line-through', color: '#8c9196', fontSize: '11px', marginRight: '6px' }}>
                                        {Number(it.raw_cost_original).toFixed(2)}
                                      </span>
                                    )}
                                    {hasRawCost ? Number(it.raw_cost).toFixed(2) : '—'}
                                  </span>
                                ) : (
                                  <>
                                    {costEdited && (
                                      <span style={{ textDecoration: 'line-through', color: '#8c9196', fontSize: '11px', marginRight: '6px' }}>
                                        {Number(it.raw_cost_original).toFixed(2)}
                                      </span>
                                    )}
                                    {hasRawCost ? Number(it.raw_cost).toFixed(2) : '—'}
                                  </>
                                )}
                              </td>
                              {showUnitDiscount && (
                                <td style={{ padding: '10px' }}>{String(it.unit_discount_raw ?? '').trim() || '—'}</td>
                              )}
                              <td style={{ padding: '10px', fontWeight: highlighted && compareMode === 'effective_cost' ? 'bold' : undefined }}>
                                {!hasEffectiveCost ? (
                                  <Text tone="critical">missing</Text>
                                ) : (
                                  <>
                                    {showStrike && (
                                      <span style={{ textDecoration: 'line-through', color: '#8c9196', fontSize: '11px', marginRight: '6px' }}>
                                        {rawCostCad.toFixed(2)}
                                      </span>
                                    )}
                                    {Number(it.effective_cost).toFixed(2)}
                                  </>
                                )}
                              </td>
                              <td style={{ padding: '10px', fontWeight: highlighted ? 'bold' : undefined }}>
                                {it.supplier_cost_raw !== null && it.supplier_cost_raw !== undefined ? Number(it.supplier_cost_raw).toFixed(2) : '—'}
                              </td>
                              <td style={{ padding: '10px' }}>
                                {isEditingQty ? (
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}>
                                    <input
                                      type="number"
                                      value={editQtyDraft}
                                      onChange={(e) => setEditQtyDraft(e.target.value)}
                                      autoFocus
                                      style={{
                                        width: '3.5em', padding: '4px 6px', fontSize: '13px',
                                        border: '1px solid #c9cccf', borderRadius: '6px', boxSizing: 'content-box',
                                      }}
                                    />
                                    <button
                                      onClick={() => saveEditItem(it.id, 'quantity')}
                                      disabled={savingItemEdit}
                                      title="Save"
                                      style={{
                                        width: '22px', height: '22px', padding: 0, lineHeight: 1,
                                        border: '1px solid #008060', borderRadius: '4px', background: '#e3f1df',
                                        color: '#008060', cursor: savingItemEdit ? 'default' : 'pointer', fontWeight: 700,
                                      }}
                                    >✓</button>
                                    <button
                                      onClick={cancelEditItem}
                                      disabled={savingItemEdit}
                                      title="Cancel"
                                      style={{
                                        width: '22px', height: '22px', padding: 0, lineHeight: 1,
                                        border: '1px solid #c9cccf', borderRadius: '4px', background: 'white',
                                        color: '#6d7175', cursor: savingItemEdit ? 'default' : 'pointer', fontWeight: 700,
                                      }}
                                    >✕</button>
                                  </span>
                                ) : (itemsEditable || extraEditable(it)) ? (
                                  <span style={{ cursor: 'pointer' }} onClick={() => startEditQty(it)}>
                                    {qtyEdited && (
                                      <span style={{ textDecoration: 'line-through', color: '#8c9196', fontSize: '11px', marginRight: '6px' }}>
                                        {it.quantity_original}
                                      </span>
                                    )}
                                    {it.quantity}
                                  </span>
                                ) : (
                                  <>
                                    {qtyEdited && (
                                      <span style={{ textDecoration: 'line-through', color: '#8c9196', fontSize: '11px', marginRight: '6px' }}>
                                        {it.quantity_original}
                                      </span>
                                    )}
                                    {it.quantity}
                                  </>
                                )}
                              </td>
                              {showStoreCountColumn && (
                                <td style={{ padding: '10px' }}>
                                  {editingStoreCountId === it.id ? (
                                    <InlineStack gap="100" blockAlign="center">
                                      <div style={{ width: 60 }}>
                                        <TextField label="" labelHidden type="number" value={storeCountDraft} onChange={setStoreCountDraft} autoComplete="off" />
                                      </div>
                                      <Button size="slim" onClick={() => saveStoreCount(it)} loading={savingStoreCount}>Save</Button>
                                      <Button size="slim" onClick={() => setEditingStoreCountId(null)} disabled={savingStoreCount}>Cancel</Button>
                                    </InlineStack>
                                  ) : (it.store_count === null || it.store_count === undefined) ? (
                                    <Text tone="subdued">not counted yet</Text>
                                  ) : (
                                    <span
                                      style={{
                                        cursor: 'pointer',
                                        color: qtyMismatch ? '#d72c0d' : undefined,
                                        fontWeight: qtyMismatch ? 700 : undefined,
                                      }}
                                      onClick={() => startEditStoreCount(it)}
                                    >
                                      {it.store_count}
                                    </span>
                                  )}
                                  {it.added_by_store && (
                                    // 2026-11-25 (Hera): the store added this line itself.
                                    <span style={{ marginLeft: '6px' }}>
                                      <Tooltip content="This item was not included, store manually added it.">
                                        <span style={{
                                          display: 'inline-block', padding: '1px 8px', borderRadius: '999px',
                                          background: '#ffd79d', color: '#4f4700', fontSize: '12px', fontWeight: 600,
                                          lineHeight: '18px', whiteSpace: 'nowrap', cursor: 'default',
                                        }}>Extra</span>
                                      </Tooltip>
                                    </span>
                                  )}
                                  <LineNoteIcon note={it.line_note} />
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  </LineNoteHover>
                </BlockStack>
              </Card>
            )}
          </BlockStack>
        </Layout.Section>
      </Layout>

      {/* Add-item modal — opened by clicking "+" on a search result row above.
          The SKU is already resolved by the search, so it's shown read-only
          here instead of the old free-text "SKU or code" input. */}
      <Modal
        open={addItemModalOpen}
        onClose={() => { setAddItemModalOpen(false); setSelectedSearchResult(null); }}
        title="Add a line item"
        primaryAction={{ content: 'Add', onAction: handleAddItem, loading: addingItem }}
        secondaryActions={[{ content: 'Cancel', onAction: () => { setAddItemModalOpen(false); setSelectedSearchResult(null); } }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <TextField
              label="SKU"
              value={selectedSearchResult ? `${selectedSearchResult.sku} — ${selectedSearchResult.name || '(no name)'}` : ''}
              disabled
              autoComplete="off"
            />
            <TextField label="Quantity" type="number" value={addItemQty} onChange={setAddItemQty} autoComplete="off" />
            <TextField label="Cost (blank = use Supplier cost)" type="number" value={addItemCost} onChange={setAddItemCost} autoComplete="off" />
          </BlockStack>
        </Modal.Section>
      </Modal>

      {/* Add Item modal — Store Counted invoices only (2026-11-12, Hera). */}
      <Modal
        open={addSkuOpen}
        onClose={() => setAddSkuOpen(false)}
        title="Add Item"
        primaryAction={{ content: 'Add', onAction: handleAddBySku, loading: addingSku, disabled: !addSkuValue.trim() || !addSkuQty.trim() }}
        secondaryActions={[{ content: 'Cancel', onAction: () => setAddSkuOpen(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <TextField label="SKU" value={addSkuValue} onChange={setAddSkuValue} autoComplete="off" autoFocus />
            <TextField label="Quantity" type="number" min={1} value={addSkuQty} onChange={setAddSkuQty} autoComplete="off" />
            <Text variant="bodySm" tone="subdued">{`Cost comes from this SKU's ${supplier?.name || 'supplier'} metafield. The quantity is also its Store Count.`}</Text>
            {addSkuError && <Text variant="bodySm" tone="critical">{addSkuError}</Text>}
          </BlockStack>
        </Modal.Section>
      </Modal>

      {/* Note modal — buyer note editable/deletable (one at a time), manager
          note shown read-only as a reply, per the 1-note-each rule enforced
          server-side. */}
      <Modal
        open={noteModalOpen}
        onClose={() => setNoteModalOpen(false)}
        title="Note"
        secondaryActions={[{ content: 'Close', onAction: () => setNoteModalOpen(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            {buyerNote ? (
              <BlockStack gap="100">
                <Text variant="bodySm" tone="subdued">Your note{buyerNoteAt ? ` — ${new Date(buyerNoteAt).toLocaleString()}` : ''}</Text>
                <Text>{buyerNote}</Text>
                <div>
                  <Button size="slim" tone="critical" onClick={deleteBuyerNote} loading={savingNote}>Delete</Button>
                </div>
              </BlockStack>
            ) : (
              <BlockStack gap="200">
                <TextField label="Add a note" value={noteDraft} onChange={setNoteDraft} multiline={3} autoComplete="off" />
                <div>
                  <Button size="slim" onClick={saveBuyerNote} loading={savingNote} disabled={!noteDraft.trim()}>Save note</Button>
                </div>
              </BlockStack>
            )}
            {managerNote && (
              <BlockStack gap="100">
                <Text variant="bodySm" tone="subdued">Manager reply{managerNoteAt ? ` — ${new Date(managerNoteAt).toLocaleString()}` : ''}</Text>
                <Text>{managerNote}</Text>
              </BlockStack>
            )}
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}

export default BuyerPOImportInvoice;
