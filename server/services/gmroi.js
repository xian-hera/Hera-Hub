// Purchasing › GMROI (2026-12-07, Hera — claude/GMROI_SPEC.md).
//
// GMROI = gross profit of the period ÷ average inventory at cost of the period
// (average of every day's end-of-day value), shown annualised (× 365 ÷ days).
// Company-wide only (no location split). Data from 2026-03-01 (the stores
// moved to Shopify in Feb 2026); the 2026-02-28 inventory is the opening.
//
// SYNC (jobs/gmroiScheduler.js: 04:20 Toronto daily + shortly after boot)
//   1. Variant attributes (all product statuses): type, vendor, main supplier
//      (= the 1st supplier-name metafield of PO Settings, fallback
//      custom.supplier_a_name), custom.discontinued, display fields.
//      A new gmroi_attr_seg row only when a grouping attribute changed.
//   2. Every day after the last synced one up to yesterday, in order:
//      ShopifyQL `inventory` (end-of-day units + value per variant) and
//      `sales` (net sales, COGS, gross profit, items per variant). Paged by
//      5000 rows (LIMIT/OFFSET). Each day is written in ONE transaction
//      together with the progress marker, so a restart resumes at the next
//      day. The first run back-fills from 2026-02-28 (~2000 ShopifyQL calls,
//      takes a while — the page shows the progress).
//   Needs the read_reports scope.
//
// READ: computePeriod(from, to) builds per-variant numbers for a period and
// the period before it (same length), cached for 15 min (cleared by a sync).
// The routes group them department → supplier → SKU.

const { pool } = require('../database/init');
const { gql } = require('./shopifyGql');
const { getSetting, setSetting } = require('./productData');

const TZ = 'America/Toronto';
const DATA_START = '2026-03-01';
const OPENING_DAY = '2026-02-28';
const PAGE = 5000;
const STATE_KEY = 'gmroi_sync_state';
const SETTINGS_KEY = 'gmroi_settings';
const UNASSIGNED = { key: 'unassigned', name: 'Unassigned' };
const UNKNOWN_SUPPLIER = 'Unknown supplier';

// ── dates ────────────────────────────────────────────────────────────────────
function torontoToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d, 12));
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
function daysBetween(a, b) { // inclusive
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000) + 1;
}
function isIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`));
}

const lc = (s) => String(s == null ? '' : s).trim().toLowerCase();
const toCents = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n * 100) : 0; };
const toInt = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };
const numericId = (gid) => { const m = String(gid || '').match(/(\d+)$/); return m ? m[1] : null; };

// ── state / settings ─────────────────────────────────────────────────────────
async function getState() { return (await getSetting(STATE_KEY, {})) || {}; }

async function loadGroups() {
  const r = await pool.query('SELECT id, name, types FROM user_groups ORDER BY LOWER(name) ASC, id ASC');
  return r.rows;
}

// { excludedGroupId, thresholds } with the default excluded group = the one
// named "Hide" (case-insensitive) when none was chosen yet.
async function getSettings(groups) {
  const v = (await getSetting(SETTINGS_KEY, {})) || {};
  const gs = groups || await loadGroups();
  let excludedGroupId = v.excludedGroupId === undefined ? undefined : v.excludedGroupId;
  if (excludedGroupId === undefined) {
    const hide = gs.find(g => lc(g.name) === 'hide');
    excludedGroupId = hide ? hide.id : null;
  }
  if (excludedGroupId !== null && !gs.some(g => g.id === excludedGroupId)) excludedGroupId = null;
  const thresholds = v.thresholds && typeof v.thresholds === 'object' ? v.thresholds : {};
  return { excludedGroupId, thresholds };
}

async function saveSettings(body) {
  const groups = await loadGroups();
  const out = {};
  if (body.excludedGroupId === null || body.excludedGroupId === '' || body.excludedGroupId === 'none') out.excludedGroupId = null;
  else {
    const id = parseInt(body.excludedGroupId, 10);
    if (!groups.some(g => g.id === id)) throw new Error('Unknown group.');
    out.excludedGroupId = id;
  }
  out.thresholds = {};
  const th = body.thresholds && typeof body.thresholds === 'object' ? body.thresholds : {};
  for (const [k, t] of Object.entries(th)) {
    const num = (x) => (x === '' || x === null || x === undefined ? null : Number(x));
    const low = num(t && t.low);
    const high = num(t && t.high);
    if ((low !== null && !Number.isFinite(low)) || (high !== null && !Number.isFinite(high))) throw new Error('Thresholds must be numbers.');
    if (low !== null && high !== null && low > high) throw new Error('"Red below" must not be higher than "Green from".');
    if (low !== null || high !== null) out.thresholds[k] = { low, high };
  }
  await setSetting(SETTINGS_KEY, out);
  clearCache();
  return getSettings(groups);
}

// ── ShopifyQL ────────────────────────────────────────────────────────────────
// Shopify limits how many reports may run per minute and answers "Rate
// limited. Please retry later." (2026-12-07, first back-fill stopped on it).
// So: at least `gapMs` between two ShopifyQL calls, and on a rate limit wait
// (30 s, 60 s, 90 s … up to 10 tries) and slow down for the rest of the run.
const MIN_GAP_MS = 1500;
const MAX_GAP_MS = 8000;
let gapMs = MIN_GAP_MS;
let lastCallAt = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const isRateLimit = (msg) => /rate.?limit|throttl|retry later|too many/i.test(String(msg || ''));

async function shopifyqlOnce(q) {
  const data = await gql(
    `query($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } } }`,
    { q }
  );
  const r = data && data.shopifyqlQuery;
  if (!r) throw new Error('ShopifyQL returned nothing (is the read_reports scope approved?)');
  if (r.parseErrors && r.parseErrors.length) throw new Error(`ShopifyQL: ${r.parseErrors.join('; ')}`);
  return (r.tableData && r.tableData.rows) || [];
}

async function shopifyql(q) {
  for (let attempt = 1; ; attempt++) {
    const wait = lastCallAt + gapMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    try {
      return await shopifyqlOnce(q);
    } catch (e) {
      if (!isRateLimit(e.message) || attempt >= 10) throw e;
      gapMs = Math.min(MAX_GAP_MS, gapMs + 1000);
      const pause = 30000 * attempt;
      setStatus({ phase: `Shopify rate limit — waiting ${Math.round(pause / 1000)} s` });
      console.log(`[gmroi] rate limited, waiting ${pause / 1000}s (gap now ${gapMs} ms)`);
      await sleep(pause);
      setStatus({ phase: 'Reading sales and inventory' });
    }
  }
}

async function fetchAllRows(base) {
  const out = [];
  for (let off = 0; ; off += PAGE) {
    const rows = await shopifyql(`${base} LIMIT ${PAGE} OFFSET ${off}`);
    for (const r of rows) out.push(r);
    if (rows.length < PAGE) break;
  }
  return out;
}

// ── sync status (in memory, shown on the page) ───────────────────────────────
let running = false;
const status = { running: false, phase: null, day: null, startedAt: null, finishedAt: null, error: null };

function setStatus(p) { Object.assign(status, p); }

// ── 1. variant attributes ────────────────────────────────────────────────────
// Supplier rule (2026-12-07 rev. 2, Hera — replaces the first, type-less
// PK / EBD / ASUNG pair rules). Supplier A / B / C = the variant metafields
// custom.supplier_a_name / _b_name / _c_name. "Several suppliers" = 2 or 3
// DIFFERENT names filled (names compare without case / surrounding spaces;
// the same name in two fields counts once).
//   • 0 suppliers → Unknown supplier; 1 supplier → that supplier.
//   • several suppliers, by product type:
//       HAIR & SKIN CARE (2 or 3 suppliers):
//         EBD GROUP INC and ASUNG TRADING INC both among them → Supplier C,
//         otherwise → Supplier B
//       MAKEUP (2 or 3 suppliers)               → Supplier A
//       TOOLS & ACCESSORIES (exactly 2 filled)  → Supplier B
//   • anything else — another type, TOOLS & ACCESSORIES with 3 filled, or
//     the field the rule picks is empty — is a CONFLICT: counted under the
//     first filled field (normally A) and listed in Settings.
const SUPPLIER_FIELDS = ['a', 'b', 'c'];
const SUPPLIER_RULES = [
  { type: 'HAIR & SKIN CARE', when: '2 or 3 suppliers, EBD GROUP INC and ASUNG TRADING INC among them', pick: 'c' },
  { type: 'HAIR & SKIN CARE', when: '2 or 3 suppliers, otherwise', pick: 'b' },
  { type: 'MAKEUP', when: '2 or 3 suppliers', pick: 'a' },
  { type: 'TOOLS & ACCESSORIES', when: 'exactly 2 suppliers', pick: 'b' },
];
const upper = (s) => String(s == null ? '' : s).trim().toUpperCase();

function resolveSupplier(vals, productType) {
  const filled = SUPPLIER_FIELDS.filter(k => vals[k]);
  if (!filled.length) return { supplier: null, conflict: null };
  const first = vals[filled[0]];
  const distinct = [...new Set(filled.map(k => upper(vals[k])))];
  if (distinct.length === 1) return { supplier: first, conflict: null };

  const type = upper(productType);
  let pick = null;
  if (type === 'HAIR & SKIN CARE') {
    pick = distinct.includes('EBD GROUP INC') && distinct.includes('ASUNG TRADING INC') ? 'c' : 'b';
  } else if (type === 'MAKEUP') {
    pick = 'a';
  } else if (type === 'TOOLS & ACCESSORIES') {
    if (filled.length !== 2) return { supplier: first, conflict: 'Tools & Accessories with 3 suppliers (the rule needs exactly 2)' };
    pick = 'b';
  } else {
    return { supplier: first, conflict: `No supplier rule for type ${productType || '(no type)'}` };
  }
  if (vals[pick]) return { supplier: vals[pick], conflict: null };
  return { supplier: first, conflict: `The rule picks Supplier ${pick.toUpperCase()}, which is empty` };
}

async function syncAttributes(day) {
  const query = `query($cursor: String) {
    productVariants(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id sku barcode title
        cname: metafield(namespace: "custom", key: "name") { value }
        dc: metafield(namespace: "custom", key: "discontinued") { value }
        supA: metafield(namespace: "custom", key: "supplier_a_name") { value }
        supB: metafield(namespace: "custom", key: "supplier_b_name") { value }
        supC: metafield(namespace: "custom", key: "supplier_c_name") { value }
        product { id title productType vendor status }
      }
    }
  }`;

  // latest grouping attributes per variant
  const latest = new Map();
  const r = await pool.query(
    `SELECT DISTINCT ON (variant_id) variant_id, product_type, vendor, supplier, discontinued
       FROM gmroi_attr_seg ORDER BY variant_id, start_day DESC`
  );
  for (const x of r.rows) latest.set(String(x.variant_id), x);

  let cursor = null;
  let count = 0;
  for (;;) {
    const data = await gql(query, { cursor });
    const page = data && data.productVariants;
    if (!page) break;
    const vRows = { id: [], pid: [], sku: [], barcode: [], cname: [], ptitle: [], vtitle: [], pstatus: [], sa: [], sb: [], sc: [], conflict: [] };
    const aRows = { id: [], type: [], vendor: [], supplier: [], dc: [] };
    for (const v of page.nodes) {
      const id = numericId(v.id);
      if (!id) continue;
      const p = v.product || {};
      const raw = {
        a: String((v.supA && v.supA.value) || '').trim() || null,
        b: String((v.supB && v.supB.value) || '').trim() || null,
        c: String((v.supC && v.supC.value) || '').trim() || null,
      };
      const type = String(p.productType || '').trim() || null;
      const { supplier, conflict } = resolveSupplier(raw, type);
      const vendor = String(p.vendor || '').trim() || null;
      const dc = lc(v.dc && v.dc.value) === 'true';
      vRows.id.push(id); vRows.pid.push(numericId(p.id)); vRows.sku.push(v.sku || null); vRows.barcode.push(v.barcode || null);
      vRows.cname.push((v.cname && v.cname.value) || null); vRows.ptitle.push(p.title || null);
      vRows.vtitle.push(v.title || null); vRows.pstatus.push(p.status || null);
      vRows.sa.push(raw.a); vRows.sb.push(raw.b); vRows.sc.push(raw.c); vRows.conflict.push(conflict);
      const old = latest.get(id);
      if (!old || old.product_type !== type || old.vendor !== vendor || old.supplier !== supplier || !!old.discontinued !== dc) {
        aRows.id.push(id); aRows.type.push(type); aRows.vendor.push(vendor); aRows.supplier.push(supplier); aRows.dc.push(dc);
        latest.set(id, { product_type: type, vendor, supplier, discontinued: dc });
      }
      count++;
    }
    if (vRows.id.length) {
      await pool.query(
        `INSERT INTO gmroi_variants (variant_id, product_id, sku, barcode, custom_name, product_title, variant_title, product_status,
                                     supplier_a, supplier_b, supplier_c, supplier_conflict, updated_at)
         SELECT *, NOW() FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
                                     $9::text[], $10::text[], $11::text[], $12::text[])
         ON CONFLICT (variant_id) DO UPDATE SET product_id = EXCLUDED.product_id, sku = EXCLUDED.sku, barcode = EXCLUDED.barcode,
           custom_name = EXCLUDED.custom_name, product_title = EXCLUDED.product_title, variant_title = EXCLUDED.variant_title,
           product_status = EXCLUDED.product_status, supplier_a = EXCLUDED.supplier_a, supplier_b = EXCLUDED.supplier_b,
           supplier_c = EXCLUDED.supplier_c, supplier_conflict = EXCLUDED.supplier_conflict, updated_at = NOW()`,
        [vRows.id, vRows.pid, vRows.sku, vRows.barcode, vRows.cname, vRows.ptitle, vRows.vtitle, vRows.pstatus,
          vRows.sa, vRows.sb, vRows.sc, vRows.conflict]
      );
    }
    if (aRows.id.length) {
      await pool.query(
        `INSERT INTO gmroi_attr_seg (variant_id, start_day, product_type, vendor, supplier, discontinued)
         SELECT u.id, $1::date, u.t, u.v, u.s, u.d FROM unnest($2::bigint[], $3::text[], $4::text[], $5::text[], $6::boolean[]) AS u(id, t, v, s, d)
         ON CONFLICT (variant_id, start_day) DO UPDATE SET product_type = EXCLUDED.product_type, vendor = EXCLUDED.vendor,
           supplier = EXCLUDED.supplier, discontinued = EXCLUDED.discontinued`,
        [day, aRows.id, aRows.type, aRows.vendor, aRows.supplier, aRows.dc]
      );
    }
    setStatus({ phase: `Reading products (${count})` });
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return count;
}

// ── 2. one day of inventory + sales ──────────────────────────────────────────
async function loadOpenSegments() {
  const r = await pool.query('SELECT variant_id, units, value_cents FROM gmroi_inv_seg WHERE end_day IS NULL');
  const m = new Map();
  for (const x of r.rows) m.set(String(x.variant_id), { units: Number(x.units), value: Number(x.value_cents) });
  return m;
}

async function syncDay(day, open) {
  const inv = await fetchAllRows(
    `FROM inventory SHOW ending_inventory_units, ending_inventory_value GROUP BY product_variant_id ` +
    `HAVING ending_inventory_units != 0 SINCE ${day} UNTIL ${day} ORDER BY product_variant_id ASC`
  );
  const sales = day >= DATA_START ? await fetchAllRows(
    `FROM sales SHOW net_sales, cost_of_goods_sold, gross_profit, net_items_sold GROUP BY product_variant_id ` +
    `SINCE ${day} UNTIL ${day} ORDER BY product_variant_id ASC`
  ) : [];

  // inventory → segment changes
  const seen = new Map();
  for (const row of inv) {
    const id = row.product_variant_id == null ? null : String(row.product_variant_id);
    if (!id || !/^\d+$/.test(id)) continue;
    const prev = seen.get(id);
    const units = toInt(row.ending_inventory_units) + (prev ? prev.units : 0);
    const value = toCents(row.ending_inventory_value) + (prev ? prev.value : 0);
    seen.set(id, { units, value });
  }
  const close = [];
  const ins = { id: [], units: [], value: [] };
  for (const [id, cur] of seen) {
    const o = open.get(id);
    if (o && o.units === cur.units && o.value === cur.value) continue;
    if (o) close.push(id);
    ins.id.push(id); ins.units.push(cur.units); ins.value.push(cur.value);
  }
  for (const id of open.keys()) if (!seen.has(id)) close.push(id);

  // sales rows
  const s = { id: [], ns: [], cogs: [], gp: [], units: [] };
  const sIdx = new Map();
  for (const row of sales) {
    const id = row.product_variant_id == null ? null : String(row.product_variant_id);
    if (!id || !/^\d+$/.test(id)) continue;
    const ns = toCents(row.net_sales); const cogs = toCents(row.cost_of_goods_sold);
    const gp = toCents(row.gross_profit); const u = toInt(row.net_items_sold);
    if (!ns && !cogs && !gp && !u) continue;
    if (sIdx.has(id)) {
      const i = sIdx.get(id);
      s.ns[i] += ns; s.cogs[i] += cogs; s.gp[i] += gp; s.units[i] += u;
    } else {
      sIdx.set(id, s.id.length);
      s.id.push(id); s.ns.push(ns); s.cogs.push(cogs); s.gp.push(gp); s.units.push(u);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (close.length) {
      await client.query(
        `UPDATE gmroi_inv_seg SET end_day = $1::date WHERE end_day IS NULL AND variant_id = ANY($2::bigint[])`,
        [addDays(day, -1), close]
      );
    }
    if (ins.id.length) {
      await client.query(
        `INSERT INTO gmroi_inv_seg (variant_id, start_day, end_day, units, value_cents)
         SELECT u.id, $1::date, NULL, u.n, u.v FROM unnest($2::bigint[], $3::int[], $4::bigint[]) AS u(id, n, v)
         ON CONFLICT (variant_id, start_day) DO UPDATE SET end_day = NULL, units = EXCLUDED.units, value_cents = EXCLUDED.value_cents`,
        [day, ins.id, ins.units, ins.value]
      );
    }
    await client.query('DELETE FROM gmroi_sales_daily WHERE day = $1::date', [day]);
    if (s.id.length) {
      await client.query(
        `INSERT INTO gmroi_sales_daily (day, variant_id, net_sales_cents, cogs_cents, gp_cents, units)
         SELECT $1::date, u.id, u.ns, u.c, u.g, u.n FROM unnest($2::bigint[], $3::bigint[], $4::bigint[], $5::bigint[], $6::int[]) AS u(id, ns, c, g, n)`,
        [day, s.id, s.ns, s.cogs, s.gp, s.units]
      );
    }
    const state = (await client.query(`SELECT value FROM app_settings WHERE key = $1`, [STATE_KEY])).rows[0];
    const next = { ...((state && state.value) || {}), lastDay: day };
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [STATE_KEY, JSON.stringify(next)]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  // the in-memory open segments now match the database
  for (const id of close) open.delete(id);
  ins.id.forEach((id, i) => open.set(id, { units: ins.units[i], value: ins.value[i] }));
}

// Bump when the way attributes are read changes, so the next run re-reads
// the products the same day (2 = supplier rule, 3 = supplier rule by type,
// 2026-12-07).
const ATTR_VERSION = 3;

async function runSync(reason, opts = {}) {
  if (running) return { skipped: true };
  running = true;
  gapMs = MIN_GAP_MS;
  setStatus({ running: true, phase: 'Starting', day: null, startedAt: new Date().toISOString(), error: null });
  console.log(`[gmroi] sync start (${reason})`);
  try {
    const today = torontoToday();
    let state = await getState();
    if (state.attrDay !== today || state.attrVersion !== ATTR_VERSION || opts.forceAttrs) {
      setStatus({ phase: 'Reading products' });
      const n = await syncAttributes(today);
      state = await getState();
      await setSetting(STATE_KEY, { ...state, attrDay: today, attrVersion: ATTR_VERSION });
      clearCache();
      console.log(`[gmroi] attributes: ${n} variants`);
    }
    const yesterday = addDays(today, -1);
    state = await getState();
    let day = state.lastDay ? addDays(state.lastDay, 1) : OPENING_DAY;
    if (day <= yesterday) {
      const open = await loadOpenSegments();
      while (day <= yesterday) {
        setStatus({ phase: 'Reading sales and inventory', day });
        await syncDay(day, open);
        clearCache();
        day = addDays(day, 1);
      }
    }
    setStatus({ phase: null, day: null, finishedAt: new Date().toISOString() });
    console.log('[gmroi] sync done');
    return { ok: true };
  } catch (e) {
    console.error('[gmroi] sync failed:', e.message);
    setStatus({ error: e.message, finishedAt: new Date().toISOString() });
    return { error: e.message };
  } finally {
    running = false;
    setStatus({ running: false });
  }
}

async function getStatus() {
  const state = await getState();
  return {
    ...status,
    lastDay: state.lastDay || null,
    attrDay: state.attrDay || null,
    dataFrom: DATA_START,
    dataTo: state.lastDay && state.lastDay >= DATA_START ? state.lastDay : null,
    backfillFrom: OPENING_DAY,
  };
}

// ── read: per-variant numbers of a period ────────────────────────────────────
const cache = new Map(); // key → { at, data }
const CACHE_MS = 15 * 60 * 1000;
function clearCache() { cache.clear(); }

async function salesAgg(from, to) {
  const r = await pool.query(
    `SELECT variant_id, SUM(net_sales_cents) AS ns, SUM(cogs_cents) AS cogs, SUM(gp_cents) AS gp, SUM(units) AS units
       FROM gmroi_sales_daily WHERE day BETWEEN $1::date AND $2::date GROUP BY variant_id`,
    [from, to]
  );
  return r.rows;
}

// Σ over the days of the period of the end-of-day value (cents × days).
async function valueDays(from, to) {
  const r = await pool.query(
    `SELECT variant_id,
            SUM(value_cents::numeric * ((LEAST(COALESCE(end_day, $2::date), $2::date) - GREATEST(start_day, $1::date)) + 1)) AS vd
       FROM gmroi_inv_seg
      WHERE start_day <= $2::date AND (end_day IS NULL OR end_day >= $1::date)
      GROUP BY variant_id`,
    [from, to]
  );
  return r.rows;
}

async function endingAt(day) {
  const r = await pool.query(
    `SELECT variant_id, units, value_cents FROM gmroi_inv_seg
      WHERE start_day <= $1::date AND (end_day IS NULL OR end_day >= $1::date)`,
    [day]
  );
  return r.rows;
}

// Grouping attributes as of `day`: the latest row on or before it, else the
// first row there is (variants first seen after `day`).
async function attrsAt(day) {
  const r = await pool.query(
    `SELECT DISTINCT ON (variant_id) variant_id, product_type, vendor, supplier, discontinued
       FROM gmroi_attr_seg
      ORDER BY variant_id, (start_day <= $1::date) DESC,
               CASE WHEN start_day <= $1::date THEN start_day END DESC NULLS LAST, start_day ASC`,
    [day]
  );
  const m = new Map();
  for (const x of r.rows) m.set(String(x.variant_id), x);
  return m;
}

// → { from, to, days, prevFrom, prevTo, prevDays, variants: Map id → v }
//   v = { ns, cogs, gp, units, vd, endUnits, endVal, prevGp, prevVd, type, vendor, supplier, dc }  (cents)
async function computePeriod(from, to) {
  const key = `${from}|${to}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const days = daysBetween(from, to);
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(from, -days);
  const hasPrev = prevFrom >= DATA_START;

  const [s, vd, end, attrs, ps, pvd] = await Promise.all([
    salesAgg(from, to), valueDays(from, to), endingAt(to), attrsAt(to),
    hasPrev ? salesAgg(prevFrom, prevTo) : Promise.resolve([]),
    hasPrev ? valueDays(prevFrom, prevTo) : Promise.resolve([]),
  ]);

  const variants = new Map();
  const get = (id) => {
    const k = String(id);
    let v = variants.get(k);
    if (!v) {
      v = { ns: 0, cogs: 0, gp: 0, units: 0, vd: 0, endUnits: 0, endVal: 0, prevGp: 0, prevVd: 0 };
      variants.set(k, v);
    }
    return v;
  };
  for (const x of s) { const v = get(x.variant_id); v.ns = Number(x.ns); v.cogs = Number(x.cogs); v.gp = Number(x.gp); v.units = Number(x.units); }
  for (const x of vd) get(x.variant_id).vd = Number(x.vd);
  for (const x of end) { const v = get(x.variant_id); v.endUnits = Number(x.units); v.endVal = Number(x.value_cents); }
  for (const x of ps) get(x.variant_id).prevGp = Number(x.gp);
  for (const x of pvd) get(x.variant_id).prevVd = Number(x.vd);
  for (const [id, v] of variants) {
    const a = attrs.get(id);
    v.type = a ? a.product_type : null;
    v.vendor = a ? a.vendor : null;
    v.supplier = a ? a.supplier : null;
    v.dc = !!(a && a.discontinued);
  }

  const data = { from, to, days, prevFrom: hasPrev ? prevFrom : null, prevTo: hasPrev ? prevTo : null, prevDays: hasPrev ? days : null, variants };
  cache.set(key, { at: Date.now(), data });
  return data;
}

// ── grouping ─────────────────────────────────────────────────────────────────
// Departments = user groups except the excluded one; the excluded group's
// types are left out entirely; types in no group → "Unassigned".
async function departmentContext() {
  const groups = await loadGroups();
  const settings = await getSettings(groups);
  const excludedTypes = new Set();
  const typeToDept = new Map();
  const departments = [];
  for (const g of groups) {
    if (g.id === settings.excludedGroupId) {
      (g.types || []).forEach(t => excludedTypes.add(lc(t)));
    } else {
      departments.push({ key: `g${g.id}`, id: g.id, name: g.name, types: g.types || [] });
      (g.types || []).forEach(t => typeToDept.set(lc(t), `g${g.id}`));
    }
  }
  return { groups, settings, departments, excludedTypes, typeToDept };
}

function emptyAgg() {
  return { ns: 0, cogs: 0, gp: 0, units: 0, vd: 0, endUnits: 0, endVal: 0, dcEnd: 0, prevGp: 0, prevVd: 0, skuCount: 0 };
}
function addTo(a, v) {
  a.ns += v.ns; a.cogs += v.cogs; a.gp += v.gp; a.units += v.units; a.vd += v.vd;
  a.endUnits += v.endUnits; a.endVal += v.endVal; if (v.dc) a.dcEnd += v.endVal;
  a.prevGp += v.prevGp; a.prevVd += v.prevVd; a.skuCount += 1;
}

const r2 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);

// Money in dollars. GMROI annualised; gmroiRaw = for the period itself.
function finalize(a, p, parent) {
  const avgInv = a.vd / p.days / 100;
  const gp = a.gp / 100;
  const gmroiRaw = avgInv > 0 ? gp / avgInv : null;
  const gmroi = gmroiRaw === null ? null : gmroiRaw * 365 / p.days;
  let prevGmroi = null;
  if (p.prevDays) {
    const prevAvg = a.prevVd / p.prevDays / 100;
    prevGmroi = prevAvg > 0 ? (a.prevGp / 100) / prevAvg * 365 / p.prevDays : null;
  }
  const out = {
    netSales: r2(a.ns / 100),
    grossProfit: r2(gp),
    gmPct: a.ns ? r4(a.gp / a.ns) : null,
    avgInv: r2(avgInv),
    endInv: r2(a.endVal / 100),
    endUnits: a.endUnits,
    gmroi: r4(gmroi),
    gmroiRaw: r4(gmroiRaw),
    prevGmroi: r4(prevGmroi),
    gmroiChange: gmroi !== null && prevGmroi !== null ? r4(gmroi - prevGmroi) : null,
    units: a.units,
    daysOfInv: a.cogs > 0 ? Math.round(a.endVal / (a.cogs / p.days)) : null,
    dcShare: a.endVal > 0 ? r4(a.dcEnd / a.endVal) : null,
    skuCount: a.skuCount,
    invShare: null,
    gpShare: null,
  };
  if (parent) {
    out.invShare = parent.vd > 0 ? r4(a.vd / parent.vd) : null;
    out.gpShare = parent.gp > 0 ? r4(a.gp / parent.gp) : null;
  }
  return out;
}

// filters: { vendors: [], types: [], suppliers: [], dc: 'all'|'only'|'exclude', depts: [] (summary only; empty = all) }
// (2026-12-07, Hera: the page filters Department → Type → Supplier instead
// of Vendor; the vendors filter is still accepted here but the page no longer
// sends it.) types / suppliers are lower-case; empty = no limit.
// NO_TYPE stands for a SKU without a product type.
const NO_TYPE = '__none__';
function passes(v, f) {
  if (f.dc === 'only' && !v.dc) return false;
  if (f.dc === 'exclude' && v.dc) return false;
  if (f.vendors && f.vendors.length && !f.vendors.includes(v.vendor || '')) return false;
  if (f.types && f.types.length && !f.types.includes(lc(v.type) || NO_TYPE)) return false;
  if (f.suppliers && f.suppliers.length && !f.suppliers.includes(lc(supplierKey(v)))) return false;
  return true;
}

function deptKeyOf(v, ctx) {
  const t = lc(v.type);
  if (t && ctx.excludedTypes.has(t)) return null;
  return (t && ctx.typeToDept.get(t)) || UNASSIGNED.key;
}

const supplierKey = (v) => v.supplier || UNKNOWN_SUPPLIER;

// Level 1 = product type (2026-12-07 rev. 3, Hera: no Department level —
// Type → Supplier → SKU). typeKey = lower-case type, NO_TYPE when empty.
// groupId = the user group (department) the type belongs to, for colours.
const typeKeyOf = (v) => lc(v.type) || NO_TYPE;
function typeGroupId(typeKey, ctx) {
  const dk = ctx.typeToDept.get(typeKey);
  const d = dk ? ctx.departments.find(x => x.key === dk) : null;
  return d ? d.id : null;
}

async function summary(from, to, filters) {
  const p = await computePeriod(from, to);
  const ctx = await departmentContext();
  const total = emptyAgg();
  const types = new Map(); // typeKey → { name, agg, sup: Map }
  for (const v of p.variants.values()) {
    const dk = deptKeyOf(v, ctx);
    if (!dk || !passes(v, filters)) continue;
    if (filters.depts && filters.depts.length && !filters.depts.includes(dk)) continue;
    if (!v.vd && !v.ns && !v.gp && !v.endVal && !v.units) continue;
    addTo(total, v);
    const tk = typeKeyOf(v);
    if (!types.has(tk)) types.set(tk, { name: v.type ? String(v.type).trim() : '(No type)', agg: emptyAgg(), sup: new Map() });
    const t = types.get(tk);
    addTo(t.agg, v);
    // suppliers group without case ("EBD GROUP INC" = "ebd group inc"); the
    // first spelling seen is shown
    const sk = lc(supplierKey(v));
    if (!t.sup.has(sk)) t.sup.set(sk, { name: supplierKey(v), agg: emptyAgg() });
    addTo(t.sup.get(sk).agg, v);
  }
  const out = [];
  for (const [key, t] of types) {
    out.push({
      key,
      groupId: typeGroupId(key, ctx),
      name: t.name,
      ...finalize(t.agg, p, total),
      suppliers: [...t.sup.entries()].map(([sk, x]) => ({
        key: `${key}|${sk}`, name: x.name, unknown: x.name === UNKNOWN_SUPPLIER, ...finalize(x.agg, p, t.agg),
      })),
    });
  }
  return {
    from: p.from, to: p.to, days: p.days, prevFrom: p.prevFrom, prevTo: p.prevTo,
    total: finalize(total, p, null),
    types: out,
  };
}

async function skus(from, to, typeKey, supplierName, filters, minAvgInv) {
  const p = await computePeriod(from, to);
  const ctx = await departmentContext();
  const parent = emptyAgg();
  const list = [];
  for (const [id, v] of p.variants) {
    if (!deptKeyOf(v, ctx) || typeKeyOf(v) !== typeKey || lc(supplierKey(v)) !== lc(supplierName) || !passes(v, filters)) continue;
    if (!v.vd && !v.ns && !v.gp && !v.endVal && !v.units) continue;
    addTo(parent, v);
    list.push([id, v]);
  }
  const ids = list.map(([id]) => id);
  const info = new Map();
  if (ids.length) {
    const r = await pool.query(
      `SELECT variant_id, product_id, sku, barcode, custom_name, product_title, variant_title, product_status, supplier_conflict
         FROM gmroi_variants WHERE variant_id = ANY($1::bigint[])`,
      [ids]
    );
    for (const x of r.rows) info.set(String(x.variant_id), x);
  }
  const out = [];
  for (const [id, v] of list) {
    const one = emptyAgg();
    addTo(one, v);
    const f = finalize(one, p, parent);
    if (minAvgInv && (f.avgInv || 0) < minAvgInv) continue;
    const i = info.get(id) || {};
    const title = i.variant_title && i.variant_title !== 'Default Title' ? `${i.product_title || ''} - ${i.variant_title}` : i.product_title;
    out.push({
      key: `v${id}`, variantId: id, productId: i.product_id ? String(i.product_id) : null,
      name: i.custom_name || title || `Variant ${id}`,
      barcode: i.barcode || null, sku: i.sku || null, vendor: v.vendor, type: v.type,
      discontinued: v.dc, status: i.product_status || null, supplierConflict: i.supplier_conflict || null,
      ...f,
    });
  }
  return { from: p.from, to: p.to, days: p.days, rows: out };
}

// Find SKUs by barcode / SKU / name (2026-12-07, Hera: "how do I see one
// SKU's GMROI?"). Searches every type (only the excluded group's types are
// left out) and ignores the page filters except the period. Shares are
// against the SKU's own supplier row in its type. Max 50 results.
async function search(from, to, q) {
  const term = String(q || '').trim();
  if (!term) return { rows: [] };
  const like = `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const r = await pool.query(
    `SELECT variant_id, product_id, sku, barcode, custom_name, product_title, variant_title, product_status, supplier_conflict
       FROM gmroi_variants
      WHERE barcode ILIKE $1 OR sku ILIKE $1 OR custom_name ILIKE $1 OR product_title ILIKE $1
      ORDER BY (barcode = $2 OR sku = $2) DESC, custom_name NULLS LAST
      LIMIT 200`,
    [like, term]
  );
  const p = await computePeriod(from, to);
  const ctx = await departmentContext();
  const hits = [];
  for (const i of r.rows) {
    const id = String(i.variant_id);
    const v = p.variants.get(id);
    if (!v) continue;
    const dk = deptKeyOf(v, ctx);
    if (!dk) continue;
    hits.push({ id, v, i, tk: typeKeyOf(v) });
    if (hits.length >= 50) break;
  }
  // supplier rows of the hits, inside their type (for the shares)
  const parents = new Map();
  for (const h of hits) parents.set(`${h.tk}|${lc(supplierKey(h.v))}`, emptyAgg());
  for (const v of p.variants.values()) {
    if (!deptKeyOf(v, ctx)) continue;
    const a = parents.get(`${typeKeyOf(v)}|${lc(supplierKey(v))}`);
    if (a) addTo(a, v);
  }
  const rows = hits.map(({ id, v, i, tk }) => {
    const one = emptyAgg();
    addTo(one, v);
    const title = i.variant_title && i.variant_title !== 'Default Title' ? `${i.product_title || ''} - ${i.variant_title}` : i.product_title;
    return {
      key: `s${id}`, variantId: id, productId: i.product_id ? String(i.product_id) : null,
      name: i.custom_name || title || `Variant ${id}`,
      barcode: i.barcode || null, sku: i.sku || null, vendor: v.vendor, type: v.type,
      discontinued: v.dc, status: i.product_status || null,
      typeKey: tk, typeName: v.type ? String(v.type).trim() : '(No type)', groupId: typeGroupId(tk, ctx),
      supplier: supplierKey(v), supplierConflict: i.supplier_conflict || null,
      ...finalize(one, p, parents.get(`${tk}|${lc(supplierKey(v))}`)),
    };
  });
  return { from: p.from, to: p.to, days: p.days, rows, more: r.rows.length >= 200 };
}

// Suppliers for the filter = Purchase Order › Supplier management
// (po_suppliers: name + types carrying), plus "Unknown supplier" (SKUs with
// no main supplier). The page shows only the suppliers carrying one of the
// selected types. (2026-12-07, Hera)
async function suppliers() {
  const r = await pool.query('SELECT name, types_carrying FROM po_suppliers ORDER BY LOWER(name)');
  return [
    ...r.rows.map(x => ({ name: x.name, types: x.types_carrying || [] })),
    { name: UNKNOWN_SUPPLIER, types: null }, // null = any type
  ];
}

// Type filter choices (2026-12-07 rev. 3): every product type in the data
// (latest attributes) except the excluded group's, + NO_TYPE when some SKUs
// have no type. Every type is ticked by default for every user.
async function allTypes(ctx) {
  const r = await pool.query(
    `SELECT DISTINCT product_type FROM (
       SELECT DISTINCT ON (variant_id) product_type FROM gmroi_attr_seg ORDER BY variant_id, start_day DESC
     ) x ORDER BY product_type NULLS LAST`
  );
  const out = [];
  const seen = new Set();
  for (const x of r.rows) {
    const t = lc(x.product_type);
    const k = t || NO_TYPE;
    if (seen.has(k) || (t && ctx.excludedTypes.has(t))) continue;
    seen.add(k);
    out.push({ key: k, name: t ? String(x.product_type).trim() : '(No type)', groupId: t ? typeGroupId(t, ctx) : null });
  }
  return out;
}

// SKUs with 2+ different suppliers that no rule fits (2026-12-07, Hera:
// "show them"). The excluded group's types are left out.
async function supplierConflicts(ctx) {
  const r = await pool.query(
    `SELECT v.variant_id, v.barcode, v.sku, v.custom_name, v.product_title, v.variant_title, v.product_status,
            v.supplier_a, v.supplier_b, v.supplier_c, v.supplier_conflict, a.product_type, a.supplier, a.discontinued
       FROM gmroi_variants v
       LEFT JOIN LATERAL (
         SELECT product_type, supplier, discontinued FROM gmroi_attr_seg s
          WHERE s.variant_id = v.variant_id ORDER BY start_day DESC LIMIT 1
       ) a ON TRUE
      WHERE v.supplier_conflict IS NOT NULL
      ORDER BY a.product_type NULLS LAST, v.custom_name NULLS LAST`
  );
  return r.rows
    .filter(x => !ctx.excludedTypes.has(lc(x.product_type)))
    .map(x => {
      const title = x.variant_title && x.variant_title !== 'Default Title' ? `${x.product_title || ''} - ${x.variant_title}` : x.product_title;
      return {
        variantId: String(x.variant_id), barcode: x.barcode, sku: x.sku, name: x.custom_name || title || `Variant ${x.variant_id}`,
        type: x.product_type, status: x.product_status, discontinued: !!x.discontinued,
        a: x.supplier_a, b: x.supplier_b, c: x.supplier_c, reason: x.supplier_conflict, countedUnder: x.supplier || UNKNOWN_SUPPLIER,
      };
    });
}

async function vendors() {
  const r = await pool.query(
    `SELECT DISTINCT vendor FROM (
       SELECT DISTINCT ON (variant_id) vendor FROM gmroi_attr_seg ORDER BY variant_id, start_day DESC
     ) x WHERE vendor IS NOT NULL ORDER BY vendor`
  );
  return r.rows.map(x => x.vendor);
}

module.exports = {
  DATA_START, OPENING_DAY, UNKNOWN_SUPPLIER,
  torontoToday, addDays, daysBetween, isIsoDate,
  runSync, getStatus, getSettings, saveSettings, loadGroups, departmentContext,
  computePeriod, summary, skus, vendors, suppliers, allTypes, supplierConflicts, search, clearCache, NO_TYPE,
  SUPPLIER_RULES, _resolveSupplier: resolveSupplier,
  // for tests
  _finalize: finalize, _emptyAgg: emptyAgg, _addTo: addTo,
};
