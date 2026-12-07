// Purchasing › GMROI (2026-12-07, Hera — claude/GMROI_SPEC.md).
//
// One table, three levels: Department (= user group) → Supplier (main
// supplier metafield) → SKU (loaded when a supplier is opened). Company-wide
// numbers only. GMROI = gross profit ÷ average inventory at cost, annualised.
// Sorting a column sorts every level's rows among themselves; the Total row
// stays on top. Server: routes/gmroi.js, services/gmroi.js.
//
// Filters (2026-12-07 rev. 2, Hera):
//   Period · Department (starts on the user's own group; ALL / no group →
//   every department) · Type (only the types of the chosen departments) ·
//   Supplier (Supplier management's suppliers carrying one of the chosen
//   types, + "Unknown supplier"; none ticked = ALL) · Discontinued
//   (Include / Exclude / Only DC) · SKU min. avg. inventory · Find SKU.
//   The Vendor filter was removed. Every column header and the min.
//   inventory field explain themselves on hover. The table is at most
//   1700 px wide, centred.
// Row highlight (2026-12-07, Hera): clicking a row (any level, also in Find
// SKU) highlights it so the eye keeps the line across the many columns;
// clicking it again — or another row — moves / clears the highlight.
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Page, Layout, Card, BlockStack, InlineStack, Text, Select, TextField, Banner, Button, Tooltip,
} from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import MultiSelectDropdown from '../../components/MultiSelectDropdown';
import FullBleed from '../../components/FullBleed';
import { getGroupChoice } from '../../userGroup';

const SUBDUED = '#616161';
const RED = '#d72c0d';
const GREEN = '#008060';
const SKU_PAGE = 100;
const UNASSIGNED_KEY = 'unassigned';
const TABLE_MAX_WIDTH = 1700;
const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();

// ── dates ────────────────────────────────────────────────────────────────────
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, 12));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
const maxDate = (a, b) => (a > b ? a : b);

const PRESETS = [
  { label: 'Last 7 days', value: '7' },
  { label: 'Last 28 days', value: '28' },
  { label: 'Last 90 days', value: '90' },
  { label: 'Month to date', value: 'mtd' },
  { label: 'Custom', value: 'custom' },
];

function presetRange(preset, dataFrom, dataTo) {
  if (!dataTo) return null;
  if (preset === 'mtd') return { from: maxDate(`${dataTo.slice(0, 7)}-01`, dataFrom), to: dataTo };
  const n = parseInt(preset, 10);
  if (!n) return null;
  return { from: maxDate(addDays(dataTo, -(n - 1)), dataFrom), to: dataTo };
}

// ── formatting ───────────────────────────────────────────────────────────────
const money = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', maximumFractionDigits: 0 });
const fmtMoney = (v) => (v === null || v === undefined ? '—' : money.format(v));
const fmtPct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const fmtInt = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-CA'));
const fmtRatio = (v) => (v === null || v === undefined ? '—' : v.toFixed(2));
const fmtChange = (v) => {
  if (v === null || v === undefined) return '—';
  if (Math.abs(v) < 0.005) return '0.00';
  return `${v > 0 ? '▲' : '▼'} ${Math.abs(v).toFixed(2)}`;
};

// Header hover texts (2026-12-07, Hera: every column explains itself).
const COLUMNS = [
  { key: 'name', label: 'Name', align: 'left',
    tip: 'Department (user group) → Supplier (the SKU’s main supplier, Supplier A) → SKU. Click ▸ to open a row.' },
  { key: 'netSales', label: 'Net sales', fmt: fmtMoney,
    tip: 'Sales in the period after discounts and returns, without taxes and shipping (Shopify “Net sales”).' },
  { key: 'grossProfit', label: 'Gross profit', fmt: fmtMoney,
    tip: 'Net sales − cost of goods sold. The cost is the cost per item at the moment of the sale (Shopify “Gross profit”). Freight and duties are not included.' },
  { key: 'gmPct', label: 'GM %', fmt: fmtPct,
    tip: 'Gross margin = Gross profit ÷ Net sales.' },
  { key: 'avgInv', label: 'Avg. inventory', fmt: fmtMoney,
    tip: 'Average inventory at cost: every day’s end-of-day inventory (units × cost per item, all locations), added up and divided by the number of days in the period.' },
  { key: 'endInv', label: 'End inventory', fmt: fmtMoney,
    tip: 'Inventory at cost (units × cost per item, all locations) at the end of the last day of the period.' },
  { key: 'gmroi', label: 'GMROI', fmt: fmtRatio,
    tip: 'Gross profit ÷ Avg. inventory, annualised (× 365 ÷ days in the period), so periods of any length compare. 2.00 = every $1 of inventory earns $2 of gross profit a year. Hover a value for the figure of the period itself.' },
  { key: 'gmroiChange', label: 'vs prev.', fmt: fmtChange,
    tip: 'GMROI minus the GMROI of the period of the same length just before (dates under the filters). “—” when that period starts before 2026-03-01.' },
  { key: 'invShare', label: 'Inv. share', fmt: fmtPct,
    tip: 'This row’s Avg. inventory ÷ the Avg. inventory of the row it belongs to (department of the total, supplier of its department, SKU of its supplier).' },
  { key: 'gpShare', label: 'GP share', fmt: fmtPct,
    tip: 'This row’s Gross profit ÷ the Gross profit of the row it belongs to (department of the total, supplier of its department, SKU of its supplier).' },
  { key: 'units', label: 'Units sold', fmt: fmtInt,
    tip: 'Units sold in the period minus units returned (Shopify “Net items sold”).' },
  { key: 'daysOfInv', label: 'Days of inv.', fmt: fmtInt,
    tip: 'End inventory ÷ average daily cost of goods sold in the period: how many days the stock lasts at the period’s selling pace.' },
  { key: 'dcShare', label: 'DC share', fmt: fmtPct,
    tip: 'Share of the End inventory (at cost) that is discontinued (custom.discontinued = true).' },
];

const MIN_INV_TIP = 'Hides SKUs whose Avg. inventory (at cost) in the period is below this amount. '
  + 'Only the SKU rows are hidden — department and supplier rows still count every SKU. '
  + 'Use it to skip small SKUs whose GMROI jumps around. Empty = show every SKU.';

function sortRows(rows, sort) {
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort.key === 'name') return dir * String(a.name || '').localeCompare(String(b.name || ''));
    const x = a[sort.key];
    const y = b[sort.key];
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

// Multi-select button text that never changes the box width (2026-12-07,
// Hera: the Department box grew and wrapped the row as more were ticked).
const countDisplay = (emptyLabel) => (selected, allValues) => {
  if (!selected.length) return emptyLabel;
  if (selected.length === allValues.length) return 'ALL';
  return `${selected.length} selected`;
};

const th = { padding: '8px 10px', fontSize: 12, fontWeight: 600, color: SUBDUED, borderBottom: '1px solid #e1e3e5', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none', background: '#f7f7f7' };
const td = { padding: '7px 10px', fontSize: 13, borderBottom: '1px solid #f1f1f1', whiteSpace: 'nowrap' };
const BOX = { background: 'white', borderRadius: 12, boxShadow: '0 1px 0 rgba(0,0,0,0.07), 0 0 0 1px rgba(0,0,0,0.08)', overflowX: 'auto' };
const toggleBtn = { border: 'none', background: 'none', cursor: 'pointer', padding: 0, width: 18, fontSize: 12, color: SUBDUED };
const smallBtnStyle = { fontSize: 13, padding: '5px 12px', borderRadius: 8, minHeight: 32, border: '1px solid #c9cccf', background: 'white', cursor: 'pointer' };
const dcBadge = { marginLeft: 6, fontSize: 11, padding: '1px 6px', borderRadius: 8, background: '#fde8e8', color: RED };
const hintLabel = { borderBottom: '1px dotted #8a8a8a', cursor: 'help' };
const HIGHLIGHT = '#dbeafe'; // clicked row

function HeaderRow({ sort, onSort }) {
  return (
    <tr>
      {COLUMNS.map(c => (
        <th key={c.key} onClick={() => onSort(c.key)}
          style={{ ...th, textAlign: c.align === 'left' ? 'left' : 'right', paddingLeft: c.key === 'name' ? 32 : 10 }}>
          <Tooltip content={c.tip} dismissOnMouseOut preferredPosition="above" width="wide">
            <span style={hintLabel}>{c.label}</span>
          </Tooltip>
          {sort.key === c.key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
        </th>
      ))}
    </tr>
  );
}

function BuyerGMROI() {
  const navigate = useNavigate();
  const [meta, setMeta] = useState(null);
  const [metaError, setMetaError] = useState('');
  const [preset, setPreset] = useState('28');
  const [range, setRange] = useState(null); // { from, to }
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [depts, setDepts] = useState(null);   // selected department keys
  const [types, setTypes] = useState(null);   // selected types (null = all of the departments)
  const [suppliers, setSuppliers] = useState([]); // selected supplier names ([] = ALL)
  const [dc, setDc] = useState('all');
  const [minInvText, setMinInvText] = useState('');
  const [minInv, setMinInv] = useState(0);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(() => new Set());
  const [skuData, setSkuData] = useState({}); // supplierKey → { loading, rows, error, shown }
  const [sort, setSort] = useState({ key: 'avgInv', dir: 'desc' });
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
  const noType = (meta && meta.noType) || '__none__';

  // ── Department ─────────────────────────────────────────────────────────────
  const deptOptions = useMemo(() => {
    if (!meta) return [];
    return [...meta.departments.map(d => ({ value: d.key, label: d.name })), { value: UNASSIGNED_KEY, label: 'Unassigned' }];
  }, [meta]);

  useEffect(() => {
    if (!meta || depts !== null) return;
    const choice = getGroupChoice();
    const mine = typeof choice === 'number' ? meta.departments.find(d => d.id === choice) : null;
    setDepts(mine ? [mine.key] : deptOptions.map(o => o.value));
  }, [meta, depts, deptOptions]);

  // ── Type (only the chosen departments' types) ─────────────────────────────
  const typeOptions = useMemo(() => {
    if (!meta || !depts) return [];
    const out = [];
    const seen = new Set();
    const add = (t) => {
      const k = t === noType ? noType : lc(t);
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push({ value: t, label: t === noType ? '(No type)' : t });
    };
    for (const d of meta.departments) if (depts.includes(d.key)) (d.types || []).forEach(add);
    if (depts.includes(UNASSIGNED_KEY)) (meta.unassignedTypes || []).forEach(add);
    return out;
  }, [meta, depts, noType]);
  const typeOptionsKey = typeOptions.map(o => o.value).join('|');

  // a department change selects all of the new departments' types
  useEffect(() => { setTypes(null); }, [typeOptionsKey]);
  const selectedTypes = useMemo(
    () => (types === null ? typeOptions.map(o => o.value) : types),
    [types, typeOptions]
  );
  const allTypes = selectedTypes.length === typeOptions.length;

  // ── Supplier (carrying one of the chosen types) ────────────────────────────
  const supplierOptions = useMemo(() => {
    if (!meta) return [];
    const ts = new Set(selectedTypes.map(t => (t === noType ? noType : lc(t))));
    return (meta.suppliers || [])
      .filter(s => s.types === null || (s.types || []).some(t => ts.has(lc(t))))
      .map(s => ({ value: s.name, label: s.name }));
  }, [meta, selectedTypes, noType]);
  const supplierOptionsKey = supplierOptions.map(o => o.value).join('|');

  // drop ticked suppliers that are no longer offered
  useEffect(() => {
    setSuppliers(sel => {
      const ok = new Set(supplierOptions.map(o => o.value));
      const next = sel.filter(s => ok.has(s));
      return next.length === sel.length ? sel : next;
    });
  }, [supplierOptionsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Period ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!dataTo) return;
    if (preset === 'custom') {
      if (!customFrom || !customTo) {
        const r = presetRange('28', dataFrom, dataTo);
        setCustomFrom(r.from);
        setCustomTo(r.to);
        setRange(r);
      }
      return;
    }
    setRange(presetRange(preset, dataFrom, dataTo));
  }, [preset, dataFrom, dataTo]); // eslint-disable-line react-hooks/exhaustive-deps

  const applyCustom = () => {
    if (!customFrom || !customTo) return setError('Choose a start and an end date.');
    if (customFrom > customTo) return setError('The start date is after the end date.');
    setError('');
    setRange({ from: maxDate(customFrom, dataFrom), to: customTo > dataTo ? dataTo : customTo });
  };

  // shared query (period + Type + Supplier + DC); Department is added per call
  const filterQuery = useMemo(() => {
    const p = new URLSearchParams();
    if (range) { p.set('from', range.from); p.set('to', range.to); }
    if (!allTypes) p.set('types', JSON.stringify(selectedTypes));
    if (suppliers.length) p.set('suppliers', JSON.stringify(suppliers));
    p.set('dc', dc);
    return p;
  }, [range, allTypes, selectedTypes, suppliers, dc]);
  const filterKey = filterQuery.toString();

  const nothingChosen = depts !== null && (!depts.length || !selectedTypes.length);

  // ── summary ────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!range || depts === null) return;
    if (nothingChosen) { setSummary(null); return; }
    const id = ++reqId.current;
    const p = new URLSearchParams(filterQuery);
    p.set('depts', depts.join(','));
    setLoading(true);
    setError('');
    setSkuData({});
    fetch(`/api/gmroi/summary?${p.toString()}`)
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Could not load the numbers.'); return d; })
      .then(d => { if (id === reqId.current) setSummary(d); })
      .catch(e => { if (id === reqId.current) { setSummary(null); setError(e.message); } })
      .finally(() => { if (id === reqId.current) setLoading(false); });
  }, [range, depts, filterKey, nothingChosen]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── SKUs of one supplier ───────────────────────────────────────────────────
  const loadSkus = useCallback((dept, sup) => {
    const key = sup.key;
    setSkuData(s => ({ ...s, [key]: { loading: true, rows: null, error: '', shown: SKU_PAGE } }));
    const p = new URLSearchParams(filterQuery);
    p.set('dept', dept.key);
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
    for (const d of summary.departments) {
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

  // ── Find SKU (2026-12-07, Hera: "how do I see one SKU's GMROI?") ──────────
  useEffect(() => {
    if (!searchQ || !range) { setSearch(null); return; }
    const id = ++searchId.current;
    setSearch(s => ({ ...(s || {}), loading: true, error: '' }));
    const p = new URLSearchParams({ from: range.from, to: range.to, q: searchQ });
    fetch(`/api/gmroi/search?${p.toString()}`)
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Search failed.'); return d; })
      .then(d => { if (id === searchId.current) setSearch({ loading: false, rows: d.rows, more: d.more, error: '' }); })
      .catch(e => { if (id === searchId.current) setSearch({ loading: false, rows: [], error: e.message }); });
  }, [searchQ, range]);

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

  // props of a clickable, highlightable row
  const rowProps = (key, base = {}) => ({
    onClick: () => setActiveRow(a => (a === key ? null : key)),
    style: {
      ...base,
      cursor: 'pointer',
      ...(activeRow === key ? { background: HIGHLIGHT } : {}),
    },
  });

  // ── rows ───────────────────────────────────────────────────────────────────
  const renderCells = (row, level, opts = {}) => COLUMNS.map((c) => {
    if (c.key === 'name') {
      return (
        <td key={c.key} style={{ ...td, paddingLeft: 10 + level * 22, fontWeight: level === 0 ? 650 : level === 1 ? 600 : 400, whiteSpace: 'normal', minWidth: 220 }}>
          <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 4 }}>
            {opts.toggle ? (
              <button type="button" style={toggleBtn} onClick={opts.toggle} aria-label={opts.open ? 'Collapse' : 'Expand'}>
                {opts.open ? '▾' : '▸'}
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
    const v = row[c.key];
    let color;
    if (c.key === 'gmroi') color = gmroiColor(v, opts.th);
    if (c.key === 'gmroiChange' && v !== null && v !== undefined && Math.abs(v) >= 0.005) color = v > 0 ? GREEN : RED;
    const title = c.key === 'gmroi' && row.gmroiRaw !== null && row.gmroiRaw !== undefined
      ? `For the period itself (not annualised): ${row.gmroiRaw.toFixed(3)}` : undefined;
    return (
      <td key={c.key} title={title} style={{ ...td, textAlign: 'right', color, fontWeight: c.key === 'gmroi' ? 650 : undefined }}>
        {c.fmt(v)}
      </td>
    );
  });

  const skuLabel = (k) => (
    <span>
      {k.name}
      {k.discontinued ? <span style={dcBadge}>DC</span> : null}
    </span>
  );

  const body = [];
  if (summary) {
    body.push(
      <tr key="total" {...rowProps('total', { background: '#fafafa' })}>
        {renderCells(summary.total, 0, { label: 'Total' })}
      </tr>
    );
    for (const d of sortRows(summary.departments, sort)) {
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
              {renderCells(k, 2, { th: dTh, label: skuLabel(k), sub: [k.barcode, k.type].filter(Boolean).join(' · ') })}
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
                    The first update reads every day from {st.backfillFrom} to yesterday from Shopify. This can take an hour or more;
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
                      <Select label="Period" options={PRESETS} value={preset} onChange={setPreset} />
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
                    <div style={{ width: 170 }}>
                      <MultiSelectDropdown label="Department" options={deptOptions} selected={depts || []} onChange={setDepts}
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
                    <div style={{ width: 160 }}>
                      <Select label="Discontinued" value={dc} onChange={setDc}
                        options={[{ label: 'Include DC', value: 'all' }, { label: 'Exclude DC', value: 'exclude' }, { label: 'Only DC', value: 'only' }]} />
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
                          <Tooltip content="Find one SKU by barcode, SKU or name and see its numbers for the chosen period. Searches every department and ignores the other filters. Press Enter." dismissOnMouseOut width="wide">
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
                    {range ? `${range.from} – ${range.to}` : ''}
                    {summary && summary.prevFrom ? ` · compared with ${summary.prevFrom} – ${summary.prevTo}` : ''}
                    {` · data up to ${dataTo} · GMROI is annualised · costs exclude freight and duties · Hide group types not counted`}
                  </Text>
                </BlockStack>
              </Card>
            )}

            {nothingChosen && dataTo && <Banner tone="info">Choose at least one department and one type.</Banner>}
            {error && <Banner tone="critical">{error}</Banner>}
          </BlockStack>
        </Layout.Section>
      </Layout>

      {dataTo && (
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
                              label: skuLabel(k),
                              sub: [k.barcode, `${k.deptName} › ${k.supplier}`].filter(Boolean).join(' · '),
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

              {!nothingChosen && (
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
              )}
            </div>
          </FullBleed>
        </div>
      )}
    </Page>
  );
}

export default BuyerGMROI;
