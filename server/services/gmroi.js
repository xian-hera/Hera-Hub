// Purchasing › GMROI (2026-12-07, Hera — claude/GMROI_SPEC.md).
//
// GMROI = gross profit of the period ÷ average inventory at cost of the period
// (average of every day's end-of-day value), shown annualised (× 365 ÷ days).
// Data from 2026-03-01 (the stores moved to Shopify in Feb 2026); the
// 2026-02-28 inventory is the opening.
//
// rev. 4 (2026-12-08, buyer feedback): PER LOCATION. Every number can be
// limited to chosen locations. Locations = Shopify locations, except
//   • HQ — first left out entirely (Hera 2026-12-08); since 2026-12-09
//     (buyer) HQ IS counted: it is a location of its own in the filter and
//     its stock counts in every stock column — but not in the In-Stock Rate,
//     which only looks at stores (HQ is the warehouse). HQ history for the
//     days synced before that is loaded once by a separate HQ-only back-fill;
//   • OTT(BACKUP) (old OTT01, retired 2026-11) — merged into today's OTT01;
//   • "Online" (pos_location_id 0) = online sales; it has no stock of its own
//     (online ships from MTL10 stock, but the buyer chose NOT to count online
//     sales as MTL10), so with only Online picked the stock columns are empty.
// Columns (per row, each for the period AND the compare period, + change):
//   Net Sales · Gross Profit · Gross Margin · Average Inventory · GMROI ·
//   In-Stock Rate · Inventory Turn (days) · Dusty Stock · DC % of Type ·
//   DC % of All   — definitions in computeRow() below.
//
// SYNC (jobs/gmroiScheduler.js: 04:20 Toronto daily + shortly after boot)
//   1. Variant attributes (all product statuses): type, vendor, supplier
//      (supplier rule by type, see resolveSupplier), custom.discontinued,
//      display fields — a new gmroi_attr_seg row only when one changed. Also
//      the Shopify location list (gmroi_locations).
//   2. Every day after the last synced one up to yesterday, in order:
//      ShopifyQL `inventory_by_location` (end-of-day units + value per
//      variant per location, ~150k rows a day) and `sales` by
//      pos_location_id (net sales, COGS, gross profit, items). Paged by
//      50 000 rows. Each day is written in ONE transaction with the progress
//      marker (lastLocDay), so a restart resumes at the next day. The first
//      run back-fills from 2026-02-28 (~1 400 ShopifyQL calls).
//   The company-level tables of rev. 1–3 (gmroi_sales_daily, gmroi_inv_seg)
//   are no longer written or read; they stay in the database untouched.
//   Needs the read_reports scope.

const { pool } = require('../database/init');
const { gql } = require('./shopifyGql');
const { getSetting, setSetting } = require('./productData');

const TZ = 'America/Toronto';
const DATA_START = '2026-03-01';
const OPENING_DAY = '2026-02-28';
const PAGE = 50000; // rows per ShopifyQL call (50 000 works, 2026-12-08)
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

// ── locations ────────────────────────────────────────────────────────────────
// Online sales come with pos_location_id 0. HQ is left out; OTT(BACKUP) is
// counted as OTT01 (same store after the 2026-11 merge,
// claude/OTT_LOCATION_RENAME_2026-11.md).
const ONLINE_ID = '0';
const LOCATION_MERGE = { '35241689161': '107682038070' }; // OTT(BACKUP) → OTT01
// Locations left out entirely (by name). Was ['hq'] until 2026-12-09 —
// emptied when the buyer asked for HQ stock to be counted.
const LOCATION_SKIP_NAMES = [];
// Locations that are not stores: never part of the In-Stock Rate (2026-12-09).
const IN_STOCK_EXCLUDE_NAMES = ['hq'];

async function syncLocations() {
  const data = await gql(`query { locations(first: 100, includeInactive: true) { nodes { id name isActive } } }`, {});
  const nodes = (data && data.locations && data.locations.nodes) || [];
  for (const n of nodes) {
    const id = numericId(n.id);
    if (!id) continue;
    await pool.query(
      `INSERT INTO gmroi_locations (location_id, name, active, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (location_id) DO UPDATE SET name = EXCLUDED.name, active = EXCLUDED.active, updated_at = NOW()`,
      [id, n.name, !!n.isActive]
    );
  }
  return nodes.length;
}

async function locationRules() {
  const r = await pool.query('SELECT location_id, name FROM gmroi_locations');
  const skip = new Set();
  const notStore = new Set();
  for (const x of r.rows) {
    if (LOCATION_SKIP_NAMES.includes(lc(x.name))) skip.add(String(x.location_id));
    if (IN_STOCK_EXCLUDE_NAMES.includes(lc(x.name))) notStore.add(String(x.location_id));
  }
  return { skip, notStore };
}

// raw Shopify location id → the id we store under, or null to leave out
function mapLocation(raw, rules) {
  const id = raw === null || raw === undefined || raw === '' ? ONLINE_ID : String(raw);
  if (rules.skip.has(id)) return null;
  return LOCATION_MERGE[id] || id;
}

// Locations for the filter: every stored location except the left-out and
// merged ones, + Online.
async function locations() {
  const rules = await locationRules();
  const r = await pool.query('SELECT location_id, name, active FROM gmroi_locations ORDER BY name');
  const out = [];
  for (const x of r.rows) {
    const id = String(x.location_id);
    if (rules.skip.has(id) || LOCATION_MERGE[id]) continue;
    out.push({ id, name: x.name, active: x.active });
  }
  out.push({ id: ONLINE_ID, name: 'Online', active: true, online: true });
  return out;
}

// ── 2. one day of inventory + sales, per location ───────────────────────────
const segKey = (v, l) => `${v}|${l}`;

async function loadOpenLocSegments() {
  const r = await pool.query('SELECT variant_id, location_id, units, value_cents FROM gmroi_inv_loc_seg WHERE end_day IS NULL');
  const m = new Map();
  for (const x of r.rows) m.set(segKey(x.variant_id, x.location_id), { units: Number(x.units), value: Number(x.value_cents) });
  return m;
}

// opts.onlyLoc (a Shopify location id): read and write that location only,
// with its own progress key (HQ back-fill, 2026-12-09). `open` must then hold
// that location's open segments only.
async function syncLocDay(day, open, rules, opts = {}) {
  const only = opts.onlyLoc ? String(opts.onlyLoc) : null;
  if (only && !/^\d+$/.test(only)) throw new Error('Bad location id');
  const progressKey = opts.progressKey || 'lastLocDay';
  const inv = await fetchAllRows(
    `FROM inventory_by_location SHOW ending_inventory_units_at_location, ending_inventory_value_at_location ` +
    `GROUP BY product_variant_id, inventory_location_id ${only ? `WHERE inventory_location_id = ${only} ` : ''}` +
    `HAVING ending_inventory_units_at_location != 0 ` +
    `SINCE ${day} UNTIL ${day} ORDER BY product_variant_id, inventory_location_id ASC`
  );
  const sales = day >= DATA_START ? await fetchAllRows(
    `FROM sales SHOW net_sales, cost_of_goods_sold, gross_profit, net_items_sold GROUP BY product_variant_id, pos_location_id ` +
    `${only ? `WHERE pos_location_id = ${only} ` : ''}` +
    `SINCE ${day} UNTIL ${day} ORDER BY product_variant_id, pos_location_id ASC`
  ) : [];

  // inventory → segment changes (merged locations add up)
  const seen = new Map();
  for (const row of inv) {
    const v = row.product_variant_id == null ? null : String(row.product_variant_id);
    if (!v || !/^\d+$/.test(v)) continue;
    const l = mapLocation(row.inventory_location_id, rules);
    if (l === null || l === ONLINE_ID) continue;
    const k = segKey(v, l);
    const prev = seen.get(k);
    seen.set(k, {
      v, l,
      units: toInt(row.ending_inventory_units_at_location) + (prev ? prev.units : 0),
      value: toCents(row.ending_inventory_value_at_location) + (prev ? prev.value : 0),
    });
  }
  const close = { v: [], l: [] };
  const ins = { v: [], l: [], units: [], value: [] };
  for (const [k, cur] of seen) {
    const o = open.get(k);
    if (o && o.units === cur.units && o.value === cur.value) continue;
    if (o) { close.v.push(cur.v); close.l.push(cur.l); }
    ins.v.push(cur.v); ins.l.push(cur.l); ins.units.push(cur.units); ins.value.push(cur.value);
  }
  for (const k of open.keys()) {
    if (seen.has(k)) continue;
    const [v, l] = k.split('|');
    close.v.push(v); close.l.push(l);
  }

  // sales rows
  const s = { v: [], l: [], ns: [], cogs: [], gp: [], units: [] };
  const sIdx = new Map();
  for (const row of sales) {
    const v = row.product_variant_id == null ? null : String(row.product_variant_id);
    if (!v || !/^\d+$/.test(v)) continue;
    const l = mapLocation(row.pos_location_id, rules);
    if (l === null) continue;
    const ns = toCents(row.net_sales); const cogs = toCents(row.cost_of_goods_sold);
    const gp = toCents(row.gross_profit); const u = toInt(row.net_items_sold);
    if (!ns && !cogs && !gp && !u) continue;
    const k = segKey(v, l);
    if (sIdx.has(k)) {
      const i = sIdx.get(k);
      s.ns[i] += ns; s.cogs[i] += cogs; s.gp[i] += gp; s.units[i] += u;
    } else {
      sIdx.set(k, s.v.length);
      s.v.push(v); s.l.push(l); s.ns.push(ns); s.cogs.push(cogs); s.gp.push(gp); s.units.push(u);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (close.v.length) {
      await client.query(
        `UPDATE gmroi_inv_loc_seg g SET end_day = $1::date
           FROM unnest($2::bigint[], $3::bigint[]) AS u(v, l)
          WHERE g.end_day IS NULL AND g.variant_id = u.v AND g.location_id = u.l`,
        [addDays(day, -1), close.v, close.l]
      );
    }
    if (ins.v.length) {
      await client.query(
        `INSERT INTO gmroi_inv_loc_seg (variant_id, location_id, start_day, end_day, units, value_cents)
         SELECT u.v, u.l, $1::date, NULL, u.n, u.c FROM unnest($2::bigint[], $3::bigint[], $4::int[], $5::bigint[]) AS u(v, l, n, c)
         ON CONFLICT (variant_id, location_id, start_day) DO UPDATE SET end_day = NULL, units = EXCLUDED.units, value_cents = EXCLUDED.value_cents`,
        [day, ins.v, ins.l, ins.units, ins.value]
      );
    }
    if (only) await client.query('DELETE FROM gmroi_sales_loc_daily WHERE day = $1::date AND location_id = $2', [day, only]);
    else await client.query('DELETE FROM gmroi_sales_loc_daily WHERE day = $1::date', [day]);
    if (s.v.length) {
      await client.query(
        `INSERT INTO gmroi_sales_loc_daily (day, variant_id, location_id, net_sales_cents, cogs_cents, gp_cents, units)
         SELECT $1::date, u.v, u.l, u.ns, u.c, u.g, u.n
           FROM unnest($2::bigint[], $3::bigint[], $4::bigint[], $5::bigint[], $6::bigint[], $7::int[]) AS u(v, l, ns, c, g, n)`,
        [day, s.v, s.l, s.ns, s.cogs, s.gp, s.units]
      );
    }
    const state = (await client.query(`SELECT value FROM app_settings WHERE key = $1`, [STATE_KEY])).rows[0];
    const next = { ...((state && state.value) || {}), [progressKey]: day };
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
  close.v.forEach((v, i) => open.delete(segKey(v, close.l[i])));
  ins.v.forEach((v, i) => open.set(segKey(v, ins.l[i]), { units: ins.units[i], value: ins.value[i] }));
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
    const noLocations = Number((await pool.query('SELECT COUNT(*) AS n FROM gmroi_locations')).rows[0].n) === 0;
    if (state.attrDay !== today || state.attrVersion !== ATTR_VERSION || opts.forceAttrs || noLocations) {
      setStatus({ phase: 'Reading locations' });
      await syncLocations();
      setStatus({ phase: 'Reading products' });
      const n = await syncAttributes(today);
      state = await getState();
      await setSetting(STATE_KEY, { ...state, attrDay: today, attrVersion: ATTR_VERSION });
      clearCache();
      console.log(`[gmroi] attributes: ${n} variants`);
    }
    const yesterday = addDays(today, -1);
    state = await getState();
    // HQ back-fill (2026-12-09): days synced while HQ was left out get HQ's
    // stock and sales once; later days include HQ in the normal run.
    if (state.hqBackfill !== 'done') {
      const hq = (await pool.query(`SELECT location_id FROM gmroi_locations WHERE LOWER(name) = 'hq' LIMIT 1`)).rows[0];
      if (hq && state.lastLocDay) {
        const hqId = String(hq.location_id);
        const openHq = new Map();
        const r = await pool.query('SELECT variant_id, location_id, units, value_cents FROM gmroi_inv_loc_seg WHERE end_day IS NULL AND location_id = $1', [hqId]);
        for (const x of r.rows) openHq.set(segKey(x.variant_id, x.location_id), { units: Number(x.units), value: Number(x.value_cents) });
        const rules = await locationRules();
        let d = state.hqDay ? addDays(state.hqDay, 1) : OPENING_DAY;
        while (d <= state.lastLocDay) {
          setStatus({ phase: 'Adding HQ history', day: d });
          await syncLocDay(d, openHq, rules, { onlyLoc: hqId, progressKey: 'hqDay' });
          clearCache();
          d = addDays(d, 1);
        }
      }
      state = await getState();
      await setSetting(STATE_KEY, { ...state, hqBackfill: 'done' });
      state = await getState();
    }
    let day = state.lastLocDay ? addDays(state.lastLocDay, 1) : OPENING_DAY;
    if (day <= yesterday) {
      const open = await loadOpenLocSegments();
      const rules = await locationRules();
      while (day <= yesterday) {
        setStatus({ phase: 'Reading sales and inventory', day });
        await syncLocDay(day, open, rules);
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
  const last = state.lastLocDay || null;
  return {
    ...status,
    lastDay: last,
    attrDay: state.attrDay || null,
    dataFrom: DATA_START,
    dataTo: last && last >= DATA_START ? last : null,
    backfillFrom: OPENING_DAY,
  };
}

// ── read: per-variant numbers of a period, for chosen locations ─────────────
const cache = new Map(); // key → { at, data }
const CACHE_MS = 15 * 60 * 1000;
function clearCache() { cache.clear(); }
async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const data = await fn();
  cache.set(key, { at: Date.now(), data });
  return data;
}

// locs: null = every location, else an array of location id strings
// (ONLINE_ID allowed). Stock queries never include Online.
const locsKey = (locs) => (locs ? [...locs].sort().join(',') : 'all');
const stockLocs = (locs) => (locs ? locs.filter(l => l !== ONLINE_ID) : null);
function locSql(locs, param) {
  return locs ? ` AND location_id = ANY($${param}::bigint[])` : '';
}

// Per variant: ns, cogs, gp, units (sales, cents) · vd (Σ end-of-day value ×
// days, cents) · endVal, endUnits (on the last day).
async function computeSet(from, to, locs) {
  return cached(`set|${from}|${to}|${locsKey(locs)}`, async () => {
    const sl = stockLocs(locs);
    const noStock = sl && !sl.length;
    const [s, vd, end] = await Promise.all([
      pool.query(
        `SELECT variant_id, SUM(net_sales_cents) AS ns, SUM(cogs_cents) AS cogs, SUM(gp_cents) AS gp, SUM(units) AS units
           FROM gmroi_sales_loc_daily WHERE day BETWEEN $1::date AND $2::date${locSql(locs, 3)} GROUP BY variant_id`,
        locs ? [from, to, locs] : [from, to]
      ),
      noStock ? { rows: [] } : pool.query(
        `SELECT variant_id,
                SUM(value_cents::numeric * ((LEAST(COALESCE(end_day, $2::date), $2::date) - GREATEST(start_day, $1::date)) + 1)) AS vd
           FROM gmroi_inv_loc_seg
          WHERE start_day <= $2::date AND (end_day IS NULL OR end_day >= $1::date)${locSql(sl, 3)}
          GROUP BY variant_id`,
        sl ? [from, to, sl] : [from, to]
      ),
      noStock ? { rows: [] } : endingAt(to, sl),
    ]);
    const variants = new Map();
    const get = (id) => {
      const k = String(id);
      let v = variants.get(k);
      if (!v) { v = { ns: 0, cogs: 0, gp: 0, units: 0, vd: 0, endUnits: 0, endVal: 0 }; variants.set(k, v); }
      return v;
    };
    for (const x of s.rows) { const v = get(x.variant_id); v.ns = Number(x.ns); v.cogs = Number(x.cogs); v.gp = Number(x.gp); v.units = Number(x.units); }
    for (const x of vd.rows) get(x.variant_id).vd = Number(x.vd);
    for (const x of end.rows) { const v = get(x.variant_id); v.endUnits = Number(x.units); v.endVal = Number(x.value_cents); }
    return { from, to, days: daysBetween(from, to), variants, noStock: !!noStock };
  });
}

function endingAt(day, sl) {
  return pool.query(
    `SELECT variant_id, SUM(units) AS units, SUM(value_cents) AS value_cents FROM gmroi_inv_loc_seg
      WHERE start_day <= $1::date AND (end_day IS NULL OR end_day >= $1::date)${locSql(sl, 2)}
      GROUP BY variant_id`,
    sl ? [day, sl] : [day]
  );
}

// Grouping attributes as of `day`: the latest row on or before it, else the
// first row there is (variants first seen after `day`).
async function attrsAt(day) {
  return cached(`attrs|${day}`, async () => {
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
  });
}

// In-stock share of the period per variant, by STORE-DAYS (buyer 2026-12-09,
// option A): every carrying store × every day of the period counts once;
// share = store-days with stock at the end of the day ÷ (carrying stores ×
// days). E.g. 10 stores, 30 days, 1 store empty all along → 270 ÷ 300 = 90 %.
// (Replaces the first rule of 2026-12-08, "a day is out of stock when ANY
// carrying store had none", which the buyer found too severe.)
// A store carries the item in the period when it had stock on some day of it
// or sold it there. Online and HQ are not stores. → Map id → fraction (null
// when no store carries it).
async function inStockShares(from, to, locs, ids) {
  const sl = stockLocs(locs);
  const out = new Map();
  if (!ids.length || (sl && !sl.length)) return out;
  const key = `instock|${from}|${to}|${locsKey(locs)}`;
  let store = cache.get(key);
  if (!store || Date.now() - store.at >= CACHE_MS) { store = { at: Date.now(), data: new Map() }; cache.set(key, store); }
  const missing = ids.filter(id => !store.data.has(id));
  if (missing.length) {
    const days = daysBetween(from, to);
    // stores only: Online (0) and HQ (warehouse) never count here
    const notStore = [...(await locationRules()).notStore];
    const params = sl ? [from, to, missing, notStore, sl] : [from, to, missing, notStore];
    const lf = ' AND location_id <> 0 AND location_id <> ALL($4::bigint[])' + (sl ? ' AND location_id = ANY($5::bigint[])' : '');
    const r = await pool.query(
      `WITH seg AS (
         SELECT variant_id, location_id, GREATEST(start_day, $1::date) AS s, LEAST(COALESCE(end_day, $2::date), $2::date) AS e
           FROM gmroi_inv_loc_seg
          WHERE units > 0 AND start_day <= $2::date AND (end_day IS NULL OR end_day >= $1::date)
            AND variant_id = ANY($3::bigint[])${lf}
       ), carry AS (
         SELECT DISTINCT variant_id, location_id FROM seg
         UNION
         SELECT DISTINCT variant_id, location_id FROM gmroi_sales_loc_daily
          WHERE day BETWEEN $1::date AND $2::date AND units > 0 AND variant_id = ANY($3::bigint[])${lf}
       ), indays AS (
         SELECT variant_id, location_id, SUM(e - s + 1) AS d FROM seg GROUP BY variant_id, location_id
       )
       SELECT c.variant_id, COUNT(*) AS n, COALESCE(SUM(i.d), 0) AS days_in
         FROM carry c LEFT JOIN indays i ON i.variant_id = c.variant_id AND i.location_id = c.location_id
        GROUP BY c.variant_id`,
      params
    );
    const got = new Map(r.rows.map(x => [String(x.variant_id), Number(x.days_in) / (Number(x.n) * days)]));
    for (const id of missing) store.data.set(id, got.has(id) ? got.get(id) : null);
  }
  for (const id of ids) out.set(id, store.data.get(id));
  return out;
}

// Dusty stock (buyer 2026-12-08): ALWAYS as of the last synced day ("today"),
// whatever period is chosen. Per variant at the chosen locations: value of
// the stock on hand, and dusty = no units sold in the last 90 days (at the
// chosen locations, Online counted when chosen) AND first stocked (at the
// chosen stores, in our data since 2026-02-28) more than 90 days ago — new
// items are never dusty. → { asOf, variants: Map id → { val, dusty } }
const DUSTY_DAYS = 90; // was 180; buyer 2026-12-09
async function dustySet(dataTo, locs) {
  return cached(`dusty|${dataTo}|${locsKey(locs)}`, async () => {
    const sl = stockLocs(locs);
    const variants = new Map();
    if (sl && !sl.length) return { asOf: dataTo, variants };
    const since = addDays(dataTo, -(DUSTY_DAYS - 1));
    const firstOk = addDays(dataTo, -DUSTY_DAYS);
    const end = await endingAt(dataTo, sl);
    for (const x of end.rows) {
      const val = Number(x.value_cents);
      if (val > 0) variants.set(String(x.variant_id), { val, dusty: false });
    }
    const ids = [...variants.keys()];
    if (!ids.length) return { asOf: dataTo, variants };
    const [sold, first] = await Promise.all([
      pool.query(
        `SELECT DISTINCT variant_id FROM gmroi_sales_loc_daily
          WHERE day BETWEEN $1::date AND $2::date AND units > 0 AND variant_id = ANY($3::bigint[])${locSql(locs, 4)}`,
        locs ? [since, dataTo, ids, locs] : [since, dataTo, ids]
      ),
      pool.query(
        `SELECT variant_id, MIN(start_day) AS first_day FROM gmroi_inv_loc_seg
          WHERE units > 0 AND variant_id = ANY($1::bigint[])${locSql(sl, 2)}
          GROUP BY variant_id`,
        sl ? [ids, sl] : [ids]
      ),
    ]);
    const soldSet = new Set(sold.rows.map(x => String(x.variant_id)));
    for (const x of first.rows) {
      const id = String(x.variant_id);
      const fd = x.first_day instanceof Date ? x.first_day.toISOString().slice(0, 10) : String(x.first_day).slice(0, 10);
      const v = variants.get(id);
      if (v && !soldSet.has(id) && fd <= firstOk) v.dusty = true;
    }
    return { asOf: dataTo, variants };
  });
}

// ── grouping ─────────────────────────────────────────────────────────────────
// User groups: the excluded one's types are left out entirely; the others
// only give the colour thresholds of their types.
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

const NO_TYPE = '__none__';
const supplierKey = (v) => v.supplier || UNKNOWN_SUPPLIER;
const typeKeyOf = (v) => lc(v.type) || NO_TYPE;
const isExcluded = (a, ctx) => { const t = lc(a && a.product_type); return !!t && ctx.excludedTypes.has(t); };
function typeGroupId(typeKey, ctx) {
  const dk = ctx.typeToDept.get(typeKey);
  const d = dk ? ctx.departments.find(x => x.key === dk) : null;
  return d ? d.id : null;
}

// filters: { types: [], suppliers: [] (lower-case; empty = no limit),
//            dc: 'all' | 'only' | 'exclude', vendors: [] (old, unused by the page) }
function passes(a, f) {
  const dc = !!(a && a.discontinued);
  if (f.dc === 'only' && !dc) return false;
  if (f.dc === 'exclude' && dc) return false;
  if (f.vendors && f.vendors.length && !f.vendors.includes((a && a.vendor) || '')) return false;
  if (f.types && f.types.length && !f.types.includes(lc(a && a.product_type) || NO_TYPE)) return false;
  if (f.suppliers && f.suppliers.length && !f.suppliers.includes(lc((a && a.supplier) || UNKNOWN_SUPPLIER))) return false;
  return true;
}

const r2 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10000) / 10000);

function emptyAgg() {
  return { ns: 0, cogs: 0, gp: 0, units: 0, vd: 0, endVal: 0, dcEnd: 0, todayVal: 0, dustyVal: 0, ids: [] };
}
function addTo(a, v, dc, dz) {
  if (v) {
    a.ns += v.ns; a.cogs += v.cogs; a.gp += v.gp; a.units += v.units; a.vd += v.vd;
    a.endVal += v.endVal; if (dc) a.dcEnd += v.endVal;
  }
  if (dz) { a.todayVal += dz.val; if (dz.dusty) a.dustyVal += dz.val; }
}

// The metrics: [current, compare, change].
//   pct metrics (fractions): change = current − compare (shown as points)
//   others: change = (current − compare) ÷ |compare| (shown as %)
// Definitions:
//   netSales, grossProfit ($) · grossMargin = GP ÷ net sales
//   avgInventory = Σ daily end-of-day stock at cost ÷ days
//   gmroi = GP ÷ avgInventory × 365 ÷ days
//   inStock = average in-stock share of the row's top 20 % SKUs by units sold
//             (SKU row: its own share)
//   turnDays = avgInventory ÷ (COGS ÷ days)  (= 365 ÷ annualised turns)
//   dusty = dusty stock value ÷ stock value, as of the last synced day (no compare)
//   dcType = DC end stock ÷ the row's end stock
//   dcAll = DC end stock ÷ ALL DC end stock (every type, chosen locations)
const PCT_METRICS = ['grossMargin', 'inStock', 'dusty', 'dcType', 'dcAll'];
function metricValues(a, days, allDc, inStock) {
  const avg = a.vd / days;
  return {
    netSales: a.ns / 100,
    grossProfit: a.gp / 100,
    grossMargin: a.ns ? a.gp / a.ns : null,
    avgInventory: avg / 100,
    gmroi: avg > 0 ? (a.gp / avg) * 365 / days : null,
    inStock: inStock === undefined ? null : inStock,
    turnDays: a.cogs > 0 ? a.vd / a.cogs : null,
    dcType: a.endVal > 0 ? a.dcEnd / a.endVal : null,
    dcAll: allDc > 0 ? a.dcEnd / allDc : null,
  };
}
function buildMetrics(cur, cmp, dusty) {
  const out = {};
  for (const k of Object.keys(cur)) {
    const c = cur[k];
    const p = cmp ? cmp[k] : null;
    let d = null;
    if (c !== null && p !== null && p !== undefined) {
      if (PCT_METRICS.includes(k)) d = c - p;
      else if (p !== 0) d = (c - p) / Math.abs(p);
    }
    const money = ['netSales', 'grossProfit', 'avgInventory'].includes(k);
    out[k] = [money ? r2(c) : r4(c), p === null || p === undefined ? null : (money ? r2(p) : r4(p)), r4(d)];
  }
  out.dusty = [dusty === null || dusty === undefined ? null : r4(dusty), null, null];
  return out;
}

// average of the top 20 % (by units) of `members` = [{ id, units }]
function topIds(members) {
  const k = Math.ceil(members.length * 0.2);
  return members.filter(m => m.units > 0).sort((x, y) => y.units - x.units).slice(0, k).map(m => m.id);
}
function avgShare(ids, shares) {
  let n = 0; let s = 0;
  for (const id of ids) { const v = shares.get(id); if (v !== null && v !== undefined) { n++; s += v; } }
  return n ? s / n : null;
}

// Everything one view needs: current + compare sets, attributes as of the
// current period's last day (rows stay the same for both periods), dusty.
async function viewData(q) {
  const ctx = await departmentContext();
  const st = await getStatus();
  const [cur, cmp, attrs, dz] = await Promise.all([
    computeSet(q.from, q.to, q.locs),
    q.cfrom ? computeSet(q.cfrom, q.cto, q.locs) : Promise.resolve(null),
    attrsAt(q.to),
    dustySet(st.dataTo, q.locs),
  ]);
  // every variant seen anywhere, minus the excluded group's types
  const ids = new Set([...cur.variants.keys(), ...(cmp ? cmp.variants.keys() : []), ...dz.variants.keys()]);
  const all = [];
  let allDcCur = 0; let allDcCmp = 0;
  for (const id of ids) {
    const a = attrs.get(id) || null;
    if (isExcluded(a, ctx)) continue;
    const c = cur.variants.get(id) || null;
    const p = cmp ? cmp.variants.get(id) || null : null;
    const z = dz.variants.get(id) || null;
    const dc = !!(a && a.discontinued);
    if (dc) { allDcCur += c ? c.endVal : 0; allDcCmp += p ? p.endVal : 0; }
    const active = (c && (c.vd || c.ns || c.gp || c.endVal || c.units)) || (p && (p.vd || p.ns || p.gp || p.endVal || p.units)) || z;
    if (!active) continue;
    all.push({ id, a, c, p, z, dc });
  }
  return { ctx, cur, cmp, dz, all, allDcCur, allDcCmp };
}

// A row = a set of variants. Builds the metrics incl. in-stock.
async function rowsWithMetrics(vd, groups, q) {
  // in-stock: top 20 % per row, for both periods (the SKU row uses itself)
  const needCur = new Set(); const needCmp = new Set();
  for (const g of groups) {
    g.topCur = g.single ? [g.members[0].id] : topIds(g.members.map(m => ({ id: m.id, units: m.c ? m.c.units : 0 })));
    g.topCmp = !vd.cmp ? [] : g.single ? [g.members[0].id] : topIds(g.members.map(m => ({ id: m.id, units: m.p ? m.p.units : 0 })));
    g.topCur.forEach(id => needCur.add(id)); g.topCmp.forEach(id => needCmp.add(id));
  }
  const [sharesCur, sharesCmp] = await Promise.all([
    inStockShares(q.from, q.to, q.locs, [...needCur]),
    vd.cmp ? inStockShares(q.cfrom, q.cto, q.locs, [...needCmp]) : Promise.resolve(new Map()),
  ]);
  for (const g of groups) {
    const aCur = emptyAgg(); const aCmp = emptyAgg();
    for (const m of g.members) { addTo(aCur, m.c, m.dc, m.z); addTo(aCmp, m.p, m.dc, null); }
    const curVals = metricValues(aCur, vd.cur.days, vd.allDcCur, avgShare(g.topCur, sharesCur));
    const cmpVals = vd.cmp ? metricValues(aCmp, vd.cmp.days, vd.allDcCmp, avgShare(g.topCmp, sharesCmp)) : null;
    if (vd.cur.noStock) { for (const k of ['avgInventory', 'gmroi', 'inStock', 'turnDays', 'dcType', 'dcAll']) { curVals[k] = null; if (cmpVals) cmpVals[k] = null; } }
    let dusty = aCur.todayVal > 0 ? aCur.dustyVal / aCur.todayVal : null;
    if (g.single) dusty = g.members[0].z ? (g.members[0].z.dusty ? 1 : 0) : null;
    g.metrics = buildMetrics(curVals, cmpVals, dusty);
    g.gmroiRaw = curVals.gmroi === null ? null : r4(curVals.gmroi * vd.cur.days / 365);
    g.skuCount = g.members.length;
  }
  return groups;
}

function periodInfo(vd, q) {
  return {
    from: q.from, to: q.to, days: vd.cur.days,
    cfrom: vd.cmp ? q.cfrom : null, cto: vd.cmp ? q.cto : null,
    dustyAsOf: vd.dz.asOf,
  };
}

// q = { from, to, cfrom, cto, locs, filters }
async function summary(q) {
  const vd = await viewData(q);
  const members = vd.all.filter(m => passes(m.a, q.filters));
  const total = { key: 'total', name: 'Total', members };
  const types = new Map();
  for (const m of members) {
    const tk = typeKeyOf({ type: m.a && m.a.product_type });
    if (!types.has(tk)) types.set(tk, { key: tk, name: m.a && m.a.product_type ? String(m.a.product_type).trim() : '(No type)', members: [], sup: new Map() });
    const t = types.get(tk);
    t.members.push(m);
    const sName = (m.a && m.a.supplier) || UNKNOWN_SUPPLIER;
    const sk = lc(sName);
    if (!t.sup.has(sk)) t.sup.set(sk, { key: `${tk}|${sk}`, name: sName, unknown: sName === UNKNOWN_SUPPLIER, members: [] });
    t.sup.get(sk).members.push(m);
  }
  const groups = [total];
  for (const t of types.values()) { groups.push(t); for (const s of t.sup.values()) groups.push(s); }
  await rowsWithMetrics(vd, groups, q);
  const strip = (g) => ({ key: g.key, name: g.name, unknown: g.unknown, metrics: g.metrics, gmroiRaw: g.gmroiRaw, skuCount: g.skuCount });
  return {
    ...periodInfo(vd, q),
    total: strip(total),
    types: [...types.values()].map(t => ({
      ...strip(t), groupId: typeGroupId(t.key, vd.ctx),
      suppliers: [...t.sup.values()].map(strip),
    })),
  };
}

async function variantInfo(ids) {
  const info = new Map();
  if (!ids.length) return info;
  const r = await pool.query(
    `SELECT variant_id, product_id, sku, barcode, custom_name, product_title, variant_title, product_status, supplier_conflict
       FROM gmroi_variants WHERE variant_id = ANY($1::bigint[])`,
    [ids]
  );
  for (const x of r.rows) info.set(String(x.variant_id), x);
  return info;
}

function skuRow(m, g, i, ctx, extra) {
  const title = i.variant_title && i.variant_title !== 'Default Title' ? `${i.product_title || ''} - ${i.variant_title}` : i.product_title;
  const tk = typeKeyOf({ type: m.a && m.a.product_type });
  return {
    key: `v${m.id}`, variantId: m.id, productId: i.product_id ? String(i.product_id) : null,
    name: i.custom_name || title || `Variant ${m.id}`,
    barcode: i.barcode || null, sku: i.sku || null, type: m.a ? m.a.product_type : null,
    discontinued: m.dc, status: i.product_status || null, supplierConflict: i.supplier_conflict || null,
    dusty: m.z ? m.z.dusty : null,
    typeKey: tk, typeName: m.a && m.a.product_type ? String(m.a.product_type).trim() : '(No type)', groupId: typeGroupId(tk, ctx),
    supplier: (m.a && m.a.supplier) || UNKNOWN_SUPPLIER,
    metrics: g.metrics, gmroiRaw: g.gmroiRaw,
    ...extra,
  };
}

async function skus(q, typeKey, supplierName, minAvgInv) {
  const vd = await viewData(q);
  const members = vd.all.filter(m => passes(m.a, q.filters)
    && typeKeyOf({ type: m.a && m.a.product_type }) === typeKey
    && lc((m.a && m.a.supplier) || UNKNOWN_SUPPLIER) === lc(supplierName));
  const groups = members.map(m => ({ single: true, members: [m] }));
  await rowsWithMetrics(vd, groups, q);
  const info = await variantInfo(members.map(m => m.id));
  const rows = [];
  groups.forEach((g, n) => {
    const m = members[n];
    if (minAvgInv && (g.metrics.avgInventory[0] || 0) < minAvgInv) return;
    rows.push(skuRow(m, g, info.get(m.id) || {}, vd.ctx));
  });
  return { ...periodInfo(vd, q), rows };
}

// Find SKUs by barcode / SKU / name. Searches every type (only the excluded
// group's types are left out) and ignores the page filters except the
// period, compare and locations. Max 50 results.
async function search(q, text) {
  const term = String(text || '').trim();
  if (!term) return { rows: [] };
  const like = `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const r = await pool.query(
    `SELECT variant_id FROM gmroi_variants
      WHERE barcode ILIKE $1 OR sku ILIKE $1 OR custom_name ILIKE $1 OR product_title ILIKE $1
      ORDER BY (barcode = $2 OR sku = $2) DESC, custom_name NULLS LAST
      LIMIT 200`,
    [like, term]
  );
  const vd = await viewData(q);
  const byId = new Map(vd.all.map(m => [m.id, m]));
  const members = [];
  for (const x of r.rows) {
    const m = byId.get(String(x.variant_id));
    if (m) members.push(m);
    if (members.length >= 50) break;
  }
  const groups = members.map(m => ({ single: true, members: [m] }));
  await rowsWithMetrics(vd, groups, q);
  const info = await variantInfo(members.map(m => m.id));
  return {
    ...periodInfo(vd, q),
    rows: groups.map((g, n) => skuRow(members[n], g, info.get(members[n].id) || {}, vd.ctx, { key: `s${members[n].id}` })),
    more: r.rows.length >= 200,
  };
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
  DATA_START, OPENING_DAY, UNKNOWN_SUPPLIER, NO_TYPE, ONLINE_ID,
  torontoToday, addDays, daysBetween, isIsoDate,
  runSync, getStatus, getSettings, saveSettings, loadGroups, departmentContext,
  summary, skus, search, suppliers, allTypes, supplierConflicts, vendors, locations, clearCache,
  SUPPLIER_RULES, _resolveSupplier: resolveSupplier,
};
