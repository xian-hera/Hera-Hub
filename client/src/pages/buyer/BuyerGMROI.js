// Purchasing › GMROI (2026-12-07, Hera — claude/GMROI_SPEC.md).
//
// One table, three levels: Type (product type) → Supplier (supplier rule,
// services/gmroi.js) → SKU (loaded when a supplier is opened). The Total row
// stays on top; sorting a column sorts every level's rows among themselves
// (by the current period's value). Server: routes/gmroi.js, services/gmroi.js.
//
// rev. 4 (2026-12-08, buyer feedback):
//   Columns: Net Sales · Gross Profit · Gross Margin · Average Inventory ·
//   GMROI · In-Stock Rate · Inventory Turn (days) · Dusty Stock · DC % of
//   Type · DC % of All. Every cell shows the current period, the compare
//   period and the change: % change for $ / ratio / days columns, change in
//   points for % columns. Green = better, red = worse, black = small change
//   (within ±2 % / ±0.5 pts). Dusty Stock is always "as of the last synced
//   day", so it has no compare. On SKU rows Dusty Stock is Yes / No.
//   Filters: Period (Month / Quarter / Year to Date, Custom — never today) ·
//   Compare (vs Recent, vs Last Year, Custom start; default vs Last Year
//   once a year of data exists, else vs Recent) · Location (Online = online
//   sales, no stock of its own; HQ counted since 2026-12-09, not in In-Stock) · Type · Supplier · Reg/DC (ALL / REG / DC)
//   · SKU min. avg. inventory · Find SKU.
// Kept from earlier revisions: hover help on headers and fields, fixed-width
// filter boxes, 1700 px max table width, row highlight on click, chevrons,
// supplier-conflict banner and badge.
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Page, Layout, Card, BlockStack, InlineStack, Text, Select, TextField, Banner, Button, Tooltip,
} from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import MultiSelectDropdown from '../../components/MultiSelectDropdown';
import FullBleed from '../../components/FullBleed';

const SUBDUED = '#616161';
const RED = '#d72c0d';
const GREEN = '#008060';
const SKU_PAGE = 100;
const TABLE_MAX_WIDTH = 1700;
const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();

// ── dates ────────────────────────────────────────────────────────────────────
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, 12));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000) + 1;
const maxDate = (a, b) => (a > b ? a : b);
const minDate = (a, b) => (a < b ? a : b);
const torontoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
function minusYear(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dd = m === 2 && d === 29 ? 28 : d;
  return `${y - 1}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}
const fmtDay = (iso) => {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${d}, ${y}`;
};

const PERIODS = [
  { label: 'Month to Date', value: 'mtd' },
  { label: 'Quarter to Date', value: 'qtd' },
  { label: 'Year to Date', value: 'ytd' },
  { label: 'Custom', value: 'custom' },
];
const COMPARES = [
  { label: 'vs Recent', value: 'recent' },
  { label: 'vs Last Year', value: 'lastyear' },
  { label: 'Custom', value: 'custom' },
];

// Period start for MTD / QTD / YTD from TODAY (Toronto); it ends on the last
// synced day (yesterday). Today itself is never included, so on the 1st of a
// month (quarter, year) there is nothing yet → { empty: true }.
function presetRange(preset, dataFrom, dataTo) {
  const today = torontoToday();
  const [y, m] = today.split('-').map(Number);
  let start;
  if (preset === 'mtd') start = `${y}-${String(m).padStart(2, '0')}-01`;
  else if (preset === 'qtd') start = `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
  else start = `${y}-01-01`;
  const end = minDate(addDays(today, -1), dataTo);
  if (start > end) return { empty: true, start };
  return { from: maxDate(start, dataFrom), to: end };
}

function compareRange(mode, range, customStart) {
  if (!range || range.empty) return null;
  const len = daysBetween(range.from, range.to);
  if (mode === 'recent') { const cto = addDays(range.from, -1); return { from: addDays(cto, -(len - 1)), to: cto }; }
  if (mode === 'lastyear') { const from = minusYear(range.from); return { from, to: addDays(from, len - 1) }; }
  if (!customStart) return null;
  return { from: customStart, to: addDays(customStart, len - 1) };
}

// ── formatting ───────────────────────────────────────────────────────────────
const money = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 });
const fmtMoney = (v) => (v === null || v === undefined ? '—' : money.format(v));
const fmtPct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const fmtRatio = (v) => (v === null || v === undefined ? '—' : v.toFixed(2));
const fmtDays = (v) => (v === null || v === undefined ? '—' : `${Math.round(v).toLocaleString('en-CA')} d`);
const fmtInt = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-CA'));

// kind: 'money' | 'pct' | 'ratio' | 'days'; better: 'up' | 'down' | null
// (2026-12-08, buyer: green = good, red = bad, black = small change)
const COLUMNS = [
  { key: 'name', label: 'Name', align: 'left',
    tip: 'Type → Supplier → SKU. Supplier = the SKU’s supplier after the supplier rule (Settings › Supplier rule). Click the small arrow before a name to open the row (arrow down) or close it (arrow up).' },
  { key: 'netSales', label: 'Net Sales', kind: 'money', better: 'up',
    tip: 'Sales after discounts and returns, without taxes and shipping (Shopify “Net sales”), at the chosen locations.' },
  { key: 'grossProfit', label: 'Gross Profit', kind: 'money', better: 'up',
    tip: 'Net Sales − cost of goods sold. The cost is the cost per item at the moment of the sale. Freight and duties are not included.' },
  { key: 'grossMargin', label: 'Gross Margin', kind: 'pct', better: 'up',
    tip: 'Gross Profit ÷ Net Sales.' },
  { key: 'avgInventory', label: 'Average Inventory', kind: 'money', better: 'down',
    tip: 'Average stock at cost: every day’s end-of-day stock (units × cost per item) at the chosen locations (HQ included), added up and divided by the number of days.' },
  { key: 'gmroi', label: 'GMROI', kind: 'ratio', better: 'up',
    tip: 'Gross Profit ÷ Average Inventory, annualised (× 365 ÷ days), so periods of any length compare. 2.00 = every $1 of stock earns $2 of gross profit a year. Hover a value for the figure of the period itself.' },
  { key: 'inStock', label: 'In-Stock Rate', kind: 'pct', better: 'up',
    tip: 'Average in-stock share of the row’s top 20 % SKUs by units sold. Each SKU: store-days with stock ÷ all store-days, over the chosen stores that carry it (e.g. 10 stores × 30 days, one store empty all along = 270 ÷ 300 = 90 %). HQ (warehouse) and Online are not stores and don’t count here. On a SKU row: that SKU’s own share.' },
  { key: 'turnDays', label: 'Inventory Turn (days)', kind: 'days', better: 'down',
    tip: 'How many days the stock lasts at the period’s selling pace: Average Inventory ÷ average daily cost of goods sold (= 365 ÷ annualised turns). Lower is better.' },
  { key: 'dusty', label: 'Dusty Stock', kind: 'pct', better: null,
    tip: 'Share of today’s stock value (at the chosen locations, HQ included) that sold nothing in the last 90 days. Items first stocked less than 90 days ago are never dusty. Always as of the last synced day — the period does not change it, so there is no compare. On a SKU row: Yes / No.' },
  { key: 'dcType', label: 'DC % of Type', kind: 'pct', better: 'down',
    tip: 'Share of the row’s end-of-period stock value that is discontinued (Type row: of the whole type; Supplier / SKU row: of its own stock).' },
  { key: 'dcAll', label: 'DC % of All', kind: 'pct', better: 'down',
    tip: 'The row’s discontinued stock value ÷ ALL discontinued stock value (every type except the Hide group, at the chosen locations), at the end of the period. The Type and Supplier filters don’t change this total.' },
];

const MIN_INV_TIP = 'Hides SKUs whose Average Inventory (at cost) in the period is below this amount. '
  + 'Only the SKU rows are hidden — type and supplier rows still count every SKU. '
  + 'Use it to skip small SKUs whose numbers jump around. Empty = show every SKU.';

function fmtValue(kind, v) {
  if (kind === 'money') return fmtMoney(v);
  if (kind === 'pct') return fmtPct(v);
  if (kind === 'days') return fmtDays(v);
  return fmtRatio(v);
}
// change: points for pct columns, % for the others
function fmtChange(kind, d) {
  if (d === null || d === undefined) return null;
  const arrow = d > 0 ? '↑ ' : d < 0 ? '↓ ' : '';
  if (kind === 'pct') return `${arrow}${Math.abs(d * 100).toFixed(1)} pts`;
  return `${arrow}${Math.abs(d * 100).toFixed(1)}%`;
}
function changeColor(col, d) {
  if (d === null || d === undefined || !col.better) return undefined;
  const small = col.kind === 'pct' ? Math.abs(d) < 0.005 : Math.abs(d) < 0.02;
  if (small) return '#303030';
  const good = col.better === 'up' ? d > 0 : d < 0;
  return good ? GREEN : RED;
}

const cur = (row, key) => (row.metrics && row.metrics[key] ? row.metrics[key][0] : null);
function sortRows(rows, sort) {
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort.key === 'name') return dir * String(a.name || '').localeCompare(String(b.name || ''));
    const x = cur(a, sort.key);
    const y = cur(b, sort.key);
    const xn = x === null || x === undefined;
    const yn = y === null || y === undefined;
    if (xn && yn) return 0;
    if (xn) return 1; // empty values always last
    if (yn) return -1;
    return dir * (x - y);
  });
}

function gmroiColor(v, th) {
  if (v === null || v === undefined || !th) return undefined;
  if (th.low !== null && th.low !== undefined && v < th.low) return RED;
  if (th.high !== null && th.high !== undefined && v >= th.high) return GREEN;
  return undefined;
}

// Multi-select button text that never changes the box width.
const countDisplay = (emptyLabel) => (selected, allValues) => {
  if (!selected.length) return emptyLabel;
  if (selected.length === allValues.length) return 'ALL';
  return `${selected.length} selected`;
};

const th = { padding: '8px 10px', fontSize: 12, fontWeight: 600, color: SUBDUED, borderBottom: '1px solid #e1e3e5', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none', background: '#f7f7f7', verticalAlign: 'bottom' };
const td = { padding: '7px 10px', fontSize: 13, borderBottom: '1px solid #f1f1f1', whiteSpace: 'nowrap', verticalAlign: 'top' };
const BOX = { background: 'white', borderRadius: 12, boxShadow: '0 1px 0 rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.08)', overflowX: 'auto' };
const toggleBtn = { border: 'none', background: 'none', cursor: 'pointer', padding: 0, width: 18, height: 18, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: SUBDUED };
const smallBtnStyle = { fontSize: 13, padding: '5px 12px', borderRadius: 8, minHeight: 32, border: '1px solid #c9cccf', background: 'white', cursor: 'pointer' };
const dcBadge = { marginLeft: 6, fontSize: 11, padding: '1px 6px', borderRadius: 8, background: '#fde8e8', color: RED };
const conflictBadge = { marginLeft: 6, fontSize: 11, padding: '1px 6px', borderRadius: 8, background: '#fff1c2', color: '#8a6100' };
const hintLabel = { borderBottom: '1px dotted #8a8a8a', cursor: 'help' };
const HIGHLIGHT = '#dbeafe'; // clicked row

// Open / close chevron: points down = can open, up = can close.
function Chevron({ open }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" style={{ display: 'block' }}>
      <path d={open ? 'M2.5 7.5 L6 4 L9.5 7.5' : 'M2.5 4.5 L6 8 L9.5 4.5'}
        fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function HeaderRow({ sort, onSort }) {
  return (
    <tr>
      {COLUMNS.map(c => (
        <th key={c.key} onClick={() => onSort(c.key)}
          style={{ ...th, textAlign: c.align === 'left' ? 'left' : 'right', paddingLeft: c.key === 'name' ? 32 : 10 }}>
          <Tooltip content={c.tip} dismissOnMouseOut preferredPosition="above" width="wide">
            <span style={hintLabel}>{c.label}</span>
          </Tooltip>
          {sort.key === c.key ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}
        </th>
      ))}
    </tr>
  );
}

function BuyerGMROI() {
  const navigate = useNavigate();
  const [meta, setMeta] = useState(null);
  const [metaError, setMetaError] = useState('');
  const [preset, setPreset] = useState('mtd');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [customRange, setCustomRange] = useState(null);
  const [compare, setCompare] = useState(null); // null until the default is chosen
  const [compareStartText, setCompareStartText] = useState('');
  const [compareStart, setCompareStart] = useState('');
  const [locs, setLocs] = useState(null);     // ticked location ids (null = every location)
  const [types, setTypes] = useState(null);   // ticked type keys (null = every type)
  const [suppliers, setSuppliers] = useState([]); // ticked supplier names ([] = ALL)
  const [dc, setDc] = useState('all');
  const [minInvText, setMinInvText] = useState('');
  const [minInv, setMinInv] = useState(0);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(() => new Set());
  const [skuData, setSkuData] = useState({}); // supplierKey → { loading, rows, error, shown }
  const [sort, setSort] = useState({ key: 'netSales', dir: 'desc' });
  const [searchText, setSearchText] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [search, setSearch] = useState(null); // { loading, rows, error, more }
  const [activeRow, setActiveRow] = useState(null); // key of the highlighted row
  const reqId = useRef(0);
  const searchId = useRef(0);

  // ── meta (+ poll while the sync runs) ──────────────────────────────────────
  const loadMeta = useCallback(async () => {
    try {
      const r = await fetch('/api/gmroi/meta');
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not load GMROI.');
      setMeta(d);
      setMetaError('');
      return d;
    } catch (e) {
      setMetaError(e.message);
      return null;
    }
  }, []);

  useEffect(() => { loadMeta(); }, [loadMeta]);

  useEffect(() => {
    if (!meta || !meta.status || !meta.status.running) return undefined;
    const t = setTimeout(loadMeta, 10000);
    return () => clearTimeout(t);
  }, [meta, loadMeta]);

  const dataFrom = meta && meta.status ? meta.status.dataFrom : null;
  const dataTo = meta && meta.status ? meta.status.dataTo : null;

  // ── Period ─────────────────────────────────────────────────────────────────
  const range = useMemo(() => {
    if (!dataTo) return null;
    if (preset === 'custom') return customRange;
    return presetRange(preset, dataFrom, dataTo);
  }, [preset, customRange, dataFrom, dataTo]);

  useEffect(() => {
    if (preset !== 'custom' || customRange || !dataTo) return;
    const r = presetRange('mtd', dataFrom, dataTo);
    const from = r.empty ? maxDate(addDays(dataTo, -6), dataFrom) : r.from;
    setCustomFrom(from); setCustomTo(dataTo); setCustomRange({ from, to: dataTo });
  }, [preset, customRange, dataFrom, dataTo]);

  const applyCustom = () => {
    if (!customFrom || !customTo) return setError('Choose a start and an end date.');
    if (customFrom > customTo) return setError('The start date is after the end date.');
    setError('');
    setCustomRange({ from: maxDate(customFrom, dataFrom), to: minDate(customTo, dataTo) });
  };

  // ── Compare (default: vs Last Year once a year of data exists) ────────────
  useEffect(() => {
    if (compare !== null || !range || range.empty || !dataFrom) return;
    setCompare(minusYear(range.from) >= dataFrom ? 'lastyear' : 'recent');
  }, [compare, range, dataFrom]);

  const applyCompareStart = () => {
    if (!compareStartText) return setError('Choose the first day of the compare period.');
    setError('');
    setCompareStart(compareStartText);
  };
  const cRange = useMemo(() => (compare ? compareRange(compare, range, compareStart) : null), [compare, range, compareStart]);
  const compareTooLate = !!(cRange && dataTo && cRange.to > dataTo);

  // ── Location ───────────────────────────────────────────────────────────────
  const locOptions = useMemo(
    () => ((meta && meta.locations) || []).map(l => ({ value: l.id, label: l.online ? 'Online' : l.name })),
    [meta]
  );
  const selectedLocs = useMemo(() => (locs === null ? locOptions.map(o => o.value) : locs), [locs, locOptions]);
  const allLocs = selectedLocs.length === locOptions.length;

  // ── Type (every type, all ticked by default) ──────────────────────────────
  const typeOptions = useMemo(
    () => ((meta && meta.types) || []).map(t => ({ value: t.key, label: t.name })),
    [meta]
  );
  const selectedTypes = useMemo(
    () => (types === null ? typeOptions.map(o => o.value) : types),
    [types, typeOptions]
  );
  const allTypes = selectedTypes.length === typeOptions.length;

  // ── Supplier (carrying one of the chosen types) ────────────────────────────
  const supplierOptions = useMemo(() => {
    if (!meta) return [];
    const ts = new Set(selectedTypes);
    return (meta.suppliers || [])
      .filter(s => s.types === null || (s.types || []).some(t => ts.has(lc(t))))
      .map(s => ({ value: s.name, label: s.name }));
  }, [meta, selectedTypes]);
  const supplierOptionsKey = supplierOptions.map(o => o.value).join('|');

  // drop ticked suppliers that are no longer offered
  useEffect(() => {
    setSuppliers(sel => {
      const ok = new Set(supplierOptions.map(o => o.value));
      const next = sel.filter(s => ok.has(s));
      return next.length === sel.length ? sel : next;
    });
  }, [supplierOptionsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // shared query: period, compare, locations, Type, Supplier, Reg/DC
  const ready = !!(range && !range.empty && compare !== null);
  const filterQuery = useMemo(() => {
    const p = new URLSearchParams();
    if (range && !range.empty) { p.set('from', range.from); p.set('to', range.to); }
    if (cRange && !compareTooLate) { p.set('cfrom', cRange.from); p.set('cto', cRange.to); }
    if (!allLocs) p.set('locs', selectedLocs.join(','));
    if (!allTypes) p.set('types', JSON.stringify(selectedTypes));
    if (suppliers.length) p.set('suppliers', JSON.stringify(suppliers));
    p.set('dc', dc);
    return p;
  }, [range, cRange, compareTooLate, allLocs, selectedLocs, allTypes, selectedTypes, suppliers, dc]);
  const filterKey = filterQuery.toString();

  const nothingChosen = !!meta && (!selectedTypes.length || !selectedLocs.length);

  // ── summary ────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!ready) return;
    if (nothingChosen) { setSummary(null); return; }
    const id = ++reqId.current;
    setLoading(true);
    setError('');
    setSkuData({});
    fetch(`/api/gmroi/summary?${filterKey}`)
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Could not load the numbers.'); return d; })
      .then(d => { if (id === reqId.current) setSummary(d); })
      .catch(e => { if (id === reqId.current) { setSummary(null); setError(e.message); } })
      .finally(() => { if (id === reqId.current) setLoading(false); });
  }, [ready, filterKey, nothingChosen]);

  // ── SKUs of one supplier ───────────────────────────────────────────────────
  const loadSkus = useCallback((typeRow, sup) => {
    const key = sup.key;
    setSkuData(s => ({ ...s, [key]: { loading: true, rows: null, error: '', shown: SKU_PAGE } }));
    const p = new URLSearchParams(filterQuery);
    p.set('type', typeRow.key);
    p.set('supplier', sup.name);
    if (minInv > 0) p.set('minInv', String(minInv));
    fetch(`/api/gmroi/skus?${p.toString()}`)
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Could not load the SKUs.'); return d; })
      .then(d => setSkuData(s => ({ ...s, [key]: { loading: false, rows: d.rows, error: '', shown: SKU_PAGE } })))
      .catch(e => setSkuData(s => ({ ...s, [key]: { loading: false, rows: null, error: e.message, shown: SKU_PAGE } })));
  }, [filterQuery, minInv]);

  // re-load the open suppliers' SKUs after a filter change
  useEffect(() => {
    if (!summary) return;
    for (const d of summary.types) {
      for (const s of d.suppliers) {
        if (expanded.has(s.key) && !skuData[s.key]) loadSkus(d, s);
      }
    }
  }, [summary, minInv]); // eslint-disable-line react-hooks/exhaustive-deps

  const applyMinInv = () => {
    const n = Number(minInvText);
    const next = Number.isFinite(n) && n > 0 ? n : 0;
    if (next === minInv) return;
    setMinInv(next);
    setSkuData({}); // the effect above loads the open suppliers again
  };

  // ── Find SKU ───────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!searchQ || !ready) { setSearch(null); return; }
    const id = ++searchId.current;
    setSearch(s => ({ ...(s || {}), loading: true, error: '' }));
    const p = new URLSearchParams(filterQuery);
    p.set('q', searchQ);
    fetch(`/api/gmroi/search?${p.toString()}`)
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Search failed.'); return d; })
      .then(d => { if (id === searchId.current) setSearch({ loading: false, rows: d.rows, more: d.more, error: '' }); })
      .catch(e => { if (id === searchId.current) setSearch({ loading: false, rows: [], error: e.message }); });
  }, [searchQ, ready, filterKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const runSearch = () => setSearchQ(searchText.trim());
  const clearSearch = () => { setSearchText(''); setSearchQ(''); };

  const toggle = (key, onOpen) => {
    const opening = !expanded.has(key);
    setExpanded(prev => {
      const next = new Set(prev);
      if (opening) next.add(key); else next.delete(key);
      return next;
    });
    if (opening && onOpen) onOpen();
  };

  const onSort = (key) => {
    setSort(s => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  };

  const thresholds = (meta && meta.settings && meta.settings.thresholds) || {};
  const hasCompare = !!(summary && summary.cfrom);

  // props of a clickable, highlightable row
  const rowProps = (key, base = {}) => ({
    onClick: () => setActiveRow(a => (a === key ? null : key)),
    style: { ...base, cursor: 'pointer', ...(activeRow === key ? { background: HIGHLIGHT } : {}) },
  });

  // ── cells: current / compare / change ─────────────────────────────────────
  const renderCells = (row, level, opts = {}) => COLUMNS.map((c) => {
    if (c.key === 'name') {
      return (
        <td key={c.key} style={{ ...td, paddingLeft: 10 + level * 22, fontWeight: level === 0 ? 650 : level === 1 ? 600 : 400, whiteSpace: 'normal', minWidth: 220 }}>
          <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 4 }}>
            {opts.toggle ? (
              <button type="button" style={toggleBtn} onClick={opts.toggle} aria-label={opts.open ? 'Collapse' : 'Expand'}>
                <Chevron open={opts.open} />
              </button>
            ) : <span style={{ width: 18, display: 'inline-block' }} />}
            <span>
              {opts.label || row.name}
              {opts.sub ? <span style={{ display: 'block', fontSize: 12, color: SUBDUED, fontWeight: 400 }}>{opts.sub}</span> : null}
            </span>
          </span>
        </td>
      );
    }
    const m = (row.metrics && row.metrics[c.key]) || [null, null, null];
    const [v, p, d] = m;
    let main = fmtValue(c.kind, v);
    if (c.key === 'dusty' && opts.sku) main = v === null ? '—' : v ? 'Yes' : 'No';
    const mainColor = c.key === 'gmroi' ? gmroiColor(v, opts.th) : (c.key === 'dusty' && opts.sku && v ? RED : undefined);
    const title = c.key === 'gmroi' && row.gmroiRaw !== null && row.gmroiRaw !== undefined
      ? `For the period itself (not annualised): ${row.gmroiRaw.toFixed(3)}` : undefined;
    const showCompare = hasCompare && c.key !== 'dusty';
    const chg = fmtChange(c.kind, d);
    return (
      <td key={c.key} title={title} style={{ ...td, textAlign: 'right' }}>
        <div style={{ color: mainColor, fontWeight: c.key === 'gmroi' ? 650 : undefined }}>{main}</div>
        {showCompare && (
          <div style={{ fontSize: 12, lineHeight: '16px', marginTop: 2 }}>
            <span style={{ color: SUBDUED }}>{fmtValue(c.kind, p)}</span>
            {chg && <span style={{ color: changeColor(c, d), marginLeft: 6 }}>{chg}</span>}
          </div>
        )}
      </td>
    );
  });

  const skuLabel = (k) => (
    <span>
      {k.name}
      {k.discontinued ? <span style={dcBadge}>DC</span> : null}
      {k.supplierConflict ? <span style={conflictBadge} title={`Supplier conflict: ${k.supplierConflict}`}>Supplier?</span> : null}
    </span>
  );

  const body = [];
  if (summary) {
    body.push(
      <tr key="total" {...rowProps('total', { background: '#fafafa' })}>
        {renderCells(summary.total, 0, { label: 'Total' })}
      </tr>
    );
    for (const d of sortRows(summary.types, sort)) {
      const dOpen = expanded.has(d.key);
      const dTh = d.groupId ? thresholds[d.groupId] : null;
      body.push(
        <tr key={d.key} {...rowProps(d.key)}>
          {renderCells(d, 0, { toggle: () => toggle(d.key), open: dOpen, th: dTh, sub: `${d.suppliers.length} suppliers` })}
        </tr>
      );
      if (!dOpen) continue;
      for (const s of sortRows(d.suppliers, sort)) {
        const sOpen = expanded.has(s.key);
        body.push(
          <tr key={s.key} {...rowProps(s.key)}>
            {renderCells(s, 1, {
              toggle: () => toggle(s.key, () => { if (!skuData[s.key]) loadSkus(d, s); }),
              open: sOpen, th: dTh, sub: `${fmtInt(s.skuCount)} SKUs`,
              label: s.unknown ? <span style={{ fontStyle: 'italic' }}>{s.name}</span> : s.name,
            })}
          </tr>
        );
        if (!sOpen) continue;
        const sd = skuData[s.key];
        if (!sd || sd.loading) {
          body.push(<tr key={`${s.key}-l`}><td colSpan={COLUMNS.length} style={{ ...td, paddingLeft: 76 }}><Text tone="subdued">Loading...</Text></td></tr>);
          continue;
        }
        if (sd.error) {
          body.push(<tr key={`${s.key}-e`}><td colSpan={COLUMNS.length} style={{ ...td, paddingLeft: 76, color: RED }}>{sd.error}</td></tr>);
          continue;
        }
        const rows = sortRows(sd.rows, sort);
        if (!rows.length) {
          body.push(<tr key={`${s.key}-n`}><td colSpan={COLUMNS.length} style={{ ...td, paddingLeft: 76, color: SUBDUED }}>No SKUs match the filters.</td></tr>);
          continue;
        }
        for (const k of rows.slice(0, sd.shown)) {
          body.push(
            <tr key={`${s.key}|${k.key}`} {...rowProps(`${s.key}|${k.key}`)}>
              {renderCells(k, 2, { th: dTh, sku: true, label: skuLabel(k), sub: [k.barcode, k.type].filter(Boolean).join(' · ') })}
            </tr>
          );
        }
        if (rows.length > sd.shown) {
          body.push(
            <tr key={`${s.key}-m`}>
              <td colSpan={COLUMNS.length} style={{ ...td, paddingLeft: 76 }}>
                <button type="button" style={smallBtnStyle}
                  onClick={() => setSkuData(x => ({ ...x, [s.key]: { ...x[s.key], shown: x[s.key].shown + SKU_PAGE } }))}>
                  Show {Math.min(SKU_PAGE, rows.length - sd.shown)} more of {rows.length - sd.shown}
                </button>
              </td>
            </tr>
          );
        }
      }
    }
  }

  // ── page ───────────────────────────────────────────────────────────────────
  const st = meta && meta.status;
  const notReady = meta && !dataTo;
  const onlyOnline = selectedLocs.length > 0 && selectedLocs.every(id => id === '0');
  let compareNote = '';
  if (summary && ready) {
    if (summary.cfrom) compareNote = ` · compared with ${fmtDay(summary.cfrom)} – ${fmtDay(summary.cto)}`;
    else if (compareTooLate) compareNote = ' · the compare period runs past the last synced day — no compare';
    else if (cRange) compareNote = ` · no data for the compare period (${fmtDay(cRange.from)} – ${fmtDay(cRange.to)}; data starts ${fmtDay(dataFrom)})`;
  }

  return (
    <Page
      title="GMROI"
      backAction={{ onAction: () => navigate('/buyer') }}
      secondaryActions={[{ content: 'Settings', onAction: () => navigate('/buyer/gmroi/settings') }]}
    >
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            {metaError && <Banner tone="critical">{metaError}</Banner>}
            {st && st.error && (
              <Banner tone="warning" title="The last data update failed">
                <p>{st.error}</p>
              </Banner>
            )}
            {!meta && !metaError && <Text tone="subdued">Loading...</Text>}

            {notReady && (
              <Card>
                <BlockStack gap="200">
                  <Text variant="headingMd" as="h2">Preparing the data</Text>
                  <Text as="p">
                    The first update reads every day from {st.backfillFrom} to yesterday from Shopify, per location. This takes a few hours;
                    the page fills in when it is done.
                  </Text>
                  <Text tone="subdued" as="p">
                    {st.running
                      ? `Now: ${st.phase || 'working'}${st.day ? ` — ${st.day}` : ''}`
                      : 'Not running right now — it starts by itself shortly after the server starts and every night at 04:20, or from Settings → Update now.'}
                  </Text>
                </BlockStack>
              </Card>
            )}

            {dataTo && (
              <Card>
                <BlockStack gap="300">
                  <InlineStack gap="300" blockAlign="end" wrap>
                    <div style={{ width: 170 }}>
                      <Select label="Period" options={PERIODS} value={preset} onChange={setPreset} />
                    </div>
                    {preset === 'custom' && (
                      <>
                        <div style={{ width: 160 }}>
                          <TextField label="From" type="date" value={customFrom} onChange={setCustomFrom} min={dataFrom} max={dataTo} autoComplete="off" />
                        </div>
                        <div style={{ width: 160 }}>
                          <TextField label="To" type="date" value={customTo} onChange={setCustomTo} min={dataFrom} max={dataTo} autoComplete="off" />
                        </div>
                        <Button onClick={applyCustom}>Apply</Button>
                      </>
                    )}
                    <div style={{ width: 160 }}>
                      <Select label="Compare" options={COMPARES} value={compare || 'recent'} onChange={setCompare} />
                    </div>
                    {compare === 'custom' && (
                      <>
                        <div style={{ width: 160 }}>
                          <TextField
                            label={(
                              <Tooltip content="First day of the compare period. It always has the same number of days as the period." dismissOnMouseOut width="wide">
                                <span style={hintLabel}>Compare from</span>
                              </Tooltip>
                            )}
                            type="date" value={compareStartText} onChange={setCompareStartText} min={dataFrom} max={dataTo} autoComplete="off"
                          />
                        </div>
                        <Button onClick={applyCompareStart}>Apply</Button>
                      </>
                    )}
                    <div style={{ width: 170 }}>
                      <MultiSelectDropdown label="Location" options={locOptions} selected={selectedLocs} onChange={setLocs}
                        placeholder="None" showSelectAll formatDisplay={countDisplay('None')} />
                    </div>
                    <div style={{ width: 170 }}>
                      <MultiSelectDropdown label="Type" options={typeOptions} selected={selectedTypes} onChange={setTypes}
                        placeholder="None" showSelectAll formatDisplay={countDisplay('None')} />
                    </div>
                    <div style={{ width: 200 }}>
                      <MultiSelectDropdown label="Supplier" options={supplierOptions} selected={suppliers} onChange={setSuppliers}
                        placeholder="ALL" formatDisplay={countDisplay('ALL')} />
                    </div>
                    <div style={{ width: 120 }}>
                      <Select label="Reg/DC" value={dc} onChange={setDc}
                        options={[{ label: 'ALL', value: 'all' }, { label: 'REG', value: 'exclude' }, { label: 'DC', value: 'only' }]} />
                    </div>
                  </InlineStack>
                  <InlineStack gap="300" blockAlign="end" wrap>
                    <div style={{ width: 190 }}>
                      <TextField
                        label={(
                          <Tooltip content={MIN_INV_TIP} dismissOnMouseOut width="wide">
                            <span style={hintLabel}>SKU min. avg. inventory</span>
                          </Tooltip>
                        )}
                        type="number" prefix="$" value={minInvText} onChange={setMinInvText}
                        onBlur={applyMinInv} autoComplete="off"
                      />
                    </div>
                    <div style={{ width: 320 }} onKeyDown={(e) => { if (e.key === 'Enter') runSearch(); }}>
                      <TextField
                        label={(
                          <Tooltip content="Find one SKU by barcode, SKU or name and see its numbers for the chosen period, compare and locations. Searches every type and ignores the Type, Supplier and Reg/DC filters. Press Enter." dismissOnMouseOut width="wide">
                            <span style={hintLabel}>Find SKU</span>
                          </Tooltip>
                        )}
                        placeholder="Barcode, SKU or name"
                        value={searchText} onChange={setSearchText} autoComplete="off"
                        clearButton onClearButtonClick={clearSearch}
                        connectedRight={<Button onClick={runSearch}>Search</Button>}
                      />
                    </div>
                  </InlineStack>
                  <Text tone="subdued" as="p" variant="bodySm">
                    {range && !range.empty ? `${fmtDay(range.from)} – ${fmtDay(range.to)}` : ''}
                    {compareNote}
                    {` · data up to ${fmtDay(dataTo)} · Dusty Stock as of ${fmtDay(dataTo)} · GMROI is annualised · costs exclude freight and duties · Hide group types not counted`}
                  </Text>
                </BlockStack>
              </Card>
            )}

            {range && range.empty && (
              <Banner tone="info">
                No full day yet in this {preset === 'mtd' ? 'month' : preset === 'qtd' ? 'quarter' : 'year'} — today is never counted. Come back tomorrow or choose another period.
              </Banner>
            )}
            {nothingChosen && dataTo && <Banner tone="info">Choose at least one location and one type.</Banner>}
            {onlyOnline && dataTo && <Banner tone="info">Online has no stock of its own (online orders ship from MTL10), so the stock columns stay empty with only Online chosen.</Banner>}
            {meta && meta.conflictCount > 0 && (
              <Banner tone="warning" title={`${meta.conflictCount} SKU${meta.conflictCount === 1 ? ' has' : 's have'} more than one supplier and no supplier rule fits`}
                action={{ content: 'See the list', onAction: () => navigate('/buyer/gmroi/settings') }}>
                <p>They are counted under their first supplier (normally Supplier A) until the metafields are fixed.</p>
              </Banner>
            )}
            {error && <Banner tone="critical">{error}</Banner>}
          </BlockStack>
        </Layout.Section>
      </Layout>

      {dataTo && ready && !nothingChosen && (
        <div style={{ marginTop: 16 }}>
          <FullBleed>
            <div style={{ maxWidth: TABLE_MAX_WIDTH, margin: '0 auto' }}>
              {search && (
                <div style={{ ...BOX, marginBottom: 16 }}>
                  <div style={{ padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid #e1e3e5' }}>
                    <Text variant="headingSm" as="h3">Find SKU: “{searchQ}”</Text>
                    <button type="button" style={smallBtnStyle} onClick={clearSearch}>Close</button>
                  </div>
                  {search.loading && !search.rows ? (
                    <div style={{ padding: 12 }}><Text tone="subdued">Loading...</Text></div>
                  ) : search.error ? (
                    <div style={{ padding: 12, color: RED }}>{search.error}</div>
                  ) : !search.rows.length ? (
                    <div style={{ padding: 12, color: SUBDUED }}>No SKU found.</div>
                  ) : (
                    <table style={{ width: '100%', borderCollapse: 'collapse', opacity: search.loading ? 0.5 : 1 }}>
                      <thead><HeaderRow sort={sort} onSort={onSort} /></thead>
                      <tbody>
                        {sortRows(search.rows, sort).map(k => (
                          <tr key={k.key} {...rowProps(`search|${k.key}`)}>
                            {renderCells(k, 0, {
                              th: k.groupId ? thresholds[k.groupId] : null,
                              sku: true,
                              label: skuLabel(k),
                              sub: [k.barcode, `${k.typeName} › ${k.supplier}`].filter(Boolean).join(' · '),
                            })}
                          </tr>
                        ))}
                        {search.more && (
                          <tr><td colSpan={COLUMNS.length} style={{ ...td, color: SUBDUED }}>Showing the first {search.rows.length} — type more to narrow it down.</td></tr>
                        )}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              <div style={BOX}>
                {loading && !summary ? (
                  <div style={{ padding: 16 }}><Text tone="subdued">Loading...</Text></div>
                ) : summary ? (
                  <table style={{ width: '100%', borderCollapse: 'collapse', opacity: loading ? 0.5 : 1 }}>
                    <thead><HeaderRow sort={sort} onSort={onSort} /></thead>
                    <tbody>{body}</tbody>
                  </table>
                ) : null}
              </div>
            </div>
          </FullBleed>
        </div>
      )}
    </Page>
  );
}

export default BuyerGMROI;
