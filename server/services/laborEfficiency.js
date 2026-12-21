// Operation › Labor Efficiency (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
//
// Per store, per two-week period (aligned to the pay period, anchor date in
// Operation › Labor Efficiency › Settings):
//   Labor cost = Connecteam wage cost × factor (setting, default 1.0)
//   Net sales  = Shopify POS net sales of the store (ShopifyQL, pos_location_name)
//   Labor %    = Labor cost ÷ Net sales      (lower is better)
//   SPLH       = Net sales ÷ paid hours      (sales per labor hour, higher is better)
// HQ is left out. Online sales are not given to any store.
// Two pay-period areas (2026-12-21, Hera): stores MTL… follow the "MTL Area"
// start date, every other store the "Non-MTL" one; each area is calculated
// and listed on its own (labor_area_runs).
//
// Wage cost comes from the Connecteam timesheet of every time clock
// (payItems[].totalPay — overtime etc. already applied by Connecteam). Each
// clocked shift is given to a store by, in order:
//   1. its job (resource) title, if it names a store (e.g. "MTL08");
//   2. its time clock name, if it names a store;
//   3. the employee's Branch (Hub employees table, from Employee Cap): one
//      store → that store; several → split evenly; none / HQ only → not counted
//      (listed as "unassigned" in the diagnostics).
// Salaried staff (Connecteam pay rate monthly / yearly) cost rate × 12 / 26
// (monthly) or rate / 26 (yearly) per period, given to stores by their
// clocked hours in the period, else by their Branch; their timesheet pay is
// ignored so it is not counted twice.
const { pool } = require('../database/init');
const { gql } = require('./shopifyGql');
const { getSetting, setSetting } = require('./productData');

const TIMEZONE = 'America/Toronto';
const SETTINGS_KEY = 'labor_settings';
const DEFAULT_SETTINGS = { anchorDate: '2026-12-21', factor: 1 };
// Two pay-period areas (2026-12-21, Hera): stores whose name starts with MTL
// use the "MTL Area" period start date, every other store the "Non-MTL" one.
const AREAS = ['MTL', 'NON_MTL'];
const areaOf = (loc) => (/^MTL/i.test(String(loc || '').trim()) ? 'MTL' : 'NON_MTL');
const isMtlArea = (area) => area === 'MTL';
const PERIOD_DAYS = 14;
const HQ = 'HQ';
const UNASSIGNED = '(unassigned)';

// ─── Dates (YYYY-MM-DD strings, day math in UTC) ─────────────────────────────
const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const dayDiff = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
function todayToronto() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
// Start of the period that contains `day`.
function periodStartFor(day, anchor) {
  const k = Math.floor(dayDiff(day, anchor) / PERIOD_DAYS);
  return addDays(anchor, k * PERIOD_DAYS);
}
const periodEndOf = (start) => addDays(start, PERIOD_DAYS - 1);

// ─── Settings ────────────────────────────────────────────────────────────────
// { mtlAnchor, nonMtlAnchor, factor }. Before 2026-12-21 there was one
// anchorDate for every store: it is the default for both areas.
async function getSettings() {
  const v = (await getSetting(SETTINGS_KEY, {})) || {};
  const factor = Number(v.factor);
  const legacy = isIsoDate(v.anchorDate) ? v.anchorDate : DEFAULT_SETTINGS.anchorDate;
  return {
    mtlAnchor: isIsoDate(v.mtlAnchor) ? v.mtlAnchor : legacy,
    nonMtlAnchor: isIsoDate(v.nonMtlAnchor) ? v.nonMtlAnchor : legacy,
    factor: Number.isFinite(factor) && factor > 0 ? factor : DEFAULT_SETTINGS.factor,
  };
}
const anchorFor = (settings, area) => (isMtlArea(area) ? settings.mtlAnchor : settings.nonMtlAnchor);
async function saveSettings({ mtlAnchor, nonMtlAnchor, factor }) {
  if (!isIsoDate(mtlAnchor) || !isIsoDate(nonMtlAnchor)) throw Object.assign(new Error('Choose a valid period start date for both areas.'), { status: 400 });
  const f = Number(factor);
  if (!Number.isFinite(f) || f < 0.5 || f > 3) throw Object.assign(new Error('The factor must be between 0.5 and 3.'), { status: 400 });
  await setSetting(SETTINGS_KEY, { mtlAnchor, nonMtlAnchor, factor: Math.round(f * 10000) / 10000 });
  return getSettings();
}

// ─── Store codes ─────────────────────────────────────────────────────────────
// "MTL 8", "mtl-08", "Hera MTL08 time clock" → "MTL08"; "HQ" → "HQ"; else null.
function storeCodeFrom(text) {
  const s = String(text || '').toUpperCase();
  if (!s) return null;
  const m = /(?:^|[^A-Z])(MTL|OTT|CAL|QC|EDM)\s*-?\s*0*(\d{1,2})(?!\d)/.exec(s);
  if (m) return `${m[1]}${m[2].padStart(2, '0')}`;
  if (/(?:^|[^A-Z])HQ(?:[^A-Z]|$)/.test(s)) return HQ;
  return null;
}

// ─── Connecteam ──────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function connecteam(path) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://api.connecteam.com${path}`, {
      headers: { 'X-API-KEY': process.env.CONNECTEAM_API_KEY, Accept: 'application/json' },
    });
    if (res.status === 429 && attempt < 5) { await sleep(1500 * (attempt + 1)); continue; }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Connecteam ${path.split('?')[0]} → ${res.status}: ${text.slice(0, 300)}`);
    }
    return res.json();
  }
}

async function listTimeClocks() {
  const data = await connecteam('/time-clock/v1/time-clocks');
  return (data?.data?.timeClocks || []).map(c => ({ id: c.id, name: c.name || '', isArchived: !!c.isArchived }));
}

// jobId → { title, parentTitle }
async function listJobs() {
  const out = new Map();
  for (let offset = 0; offset < 20000; offset += 500) {
    const data = await connecteam(`/jobs/v1/jobs?limit=500&offset=${offset}&includeDeleted=true`);
    const jobs = data?.data?.jobs || [];
    jobs.forEach(j => {
      out.set(String(j.jobId), { title: j.title || '', parentId: j.parentId ? String(j.parentId) : null });
      (j.subJobs || []).forEach(sj => {
        if (sj && sj.jobId) out.set(String(sj.jobId), { title: sj.title || '', parentId: String(j.jobId) });
      });
    });
    if (jobs.length < 500) break;
  }
  return out;
}

async function getTimesheet(clockId, start, end) {
  const data = await connecteam(`/time-clock/v1/time-clocks/${clockId}/timesheet?startDate=${start}&endDate=${end}`);
  return data?.data?.users || [];
}

// userId → { rateType, rate } in effect at the end of the period (salaried only matter)
async function getPayRates(start, end) {
  const out = new Map();
  for (let offset = 0; offset < 20000; offset += 500) {
    const data = await connecteam(`/pay-rates/v1/pay-rates?startDate=${start}&endDate=${end}&limit=500&offset=${offset}`);
    const list = data?.data?.payRatesByUsers || [];
    list.forEach(e => {
      const pr = e.payRate || {};
      const uid = String(e.userId);
      const prev = out.get(uid);
      const eff = String(pr.effectiveDate || '');
      if (prev && prev.effectiveDate > eff) return; // keep the latest one
      if (eff && eff > end) return;
      out.set(uid, { rateType: pr.rateType || null, rate: pr.isDefaultRateEnabled === false ? null : Number(pr.defaultRate), effectiveDate: eff });
    });
    if (list.length < 500) break;
  }
  return out;
}

// ─── Shopify ─────────────────────────────────────────────────────────────────
// location name → POS net sales for start..end (store time zone days)
async function posNetSales(start, end) {
  const q = `FROM sales SHOW net_sales WHERE sales_channel = 'Point of Sale' GROUP BY pos_location_name SINCE ${start} UNTIL ${end} LIMIT 500`;
  const data = await gql('query($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { rows } } }', { q });
  const r = data && data.shopifyqlQuery;
  if (r && r.parseErrors && r.parseErrors.length) throw new Error(`ShopifyQL: ${r.parseErrors.join('; ')}`);
  const out = new Map();
  ((r && r.tableData && r.tableData.rows) || []).forEach(row => {
    const loc = row.pos_location_name;
    if (!loc) return;
    out.set(String(loc).trim(), (out.get(String(loc).trim()) || 0) + (Number(row.net_sales) || 0));
  });
  return out;
}

// ─── Calculation ─────────────────────────────────────────────────────────────
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const round2 = (n) => Math.round(n * 100) / 100;

// Employee branches by Connecteam user id (Employee Cap's employees table).
async function branchesByUser() {
  const r = await pool.query('SELECT connecteam_user_id, name, branches FROM employees');
  const out = new Map();
  r.rows.forEach(x => out.set(String(x.connecteam_user_id), { name: x.name, branches: (x.branches || []).map(b => String(b).toUpperCase().trim()) }));
  return out;
}
// Stores to give unattributed time to: the employee's non-HQ branches.
function branchStores(emp) {
  const all = emp ? emp.branches.map(b => storeCodeFrom(b) || b).filter(Boolean) : [];
  const list = [...new Set(all.filter(b => b !== HQ))];
  // HQ only → [HQ] (left out, counted as HQ hours); none → [] (unassigned)
  return list.length ? list : (all.includes(HQ) ? [HQ] : []);
}

function recordSeconds(rec) {
  const s = num(rec && rec.start && rec.start.timestamp);
  const e = num(rec && rec.end && rec.end.timestamp);
  return e > s ? e - s : 0;
}

/**
 * Pure calculation (exported for tests).
 *   timesheets: [{ clock: {id, name}, users: [timesheet users] }]
 *   jobs: Map jobId → { title, parentId }
 *   payRates: Map userId → { rateType, rate }
 *   employees: Map userId → { name, branches }
 * → { stores: Map store → { wage, hours, unpaidHours }, diag }
 */
// salaryShare = the part of a year the range covers, for salaried staff
// (default one two-week period = 1/26; a quarter to date = days / 365).
function computeLabor({ timesheets, jobs, payRates, employees, salaryShare = 1 / 26 }) {
  const stores = new Map();
  const bucket = (s) => {
    if (!stores.has(s)) stores.set(s, { wage: 0, hours: 0, unpaidHours: 0, users: new Set() });
    return stores.get(s);
  };
  const diag = { unassignedHours: 0, unassignedCost: 0, unassignedUsers: [], hqHours: 0, salariedUsers: 0, sources: { job: 0, clock: 0, branch: 0 } };
  const unassignedUsers = new Map();
  const jobStore = (id) => {
    if (!id) return null;
    const j = jobs.get(String(id));
    if (!j) return null;
    return storeCodeFrom(j.title) || (j.parentId && jobs.get(j.parentId) ? storeCodeFrom(jobs.get(j.parentId).title) : null);
  };
  const salaried = (uid) => {
    const p = payRates.get(uid);
    return p && (p.rateType === 'monthly' || p.rateType === 'yearly') && Number.isFinite(p.rate) && p.rate > 0 ? p : null;
  };
  // salaried user → Map store → hours (to share their salary)
  const salariedHours = new Map();

  // give `share` (pay, hours) of a user to a list of stores (split evenly)
  const give = (uid, list, pay, hours, payKnown, source) => {
    if (!list.length) {
      diag.unassignedHours += hours;
      diag.unassignedCost += pay;
      const emp = employees.get(uid);
      const u = unassignedUsers.get(uid) || { userId: uid, name: emp ? emp.name : null, hours: 0 };
      u.hours += hours;
      unassignedUsers.set(uid, u);
      return;
    }
    if (list.length === 1 && list[0] === HQ) { diag.hqHours += hours; return; }
    const real = list.filter(s => s !== HQ);
    if (!real.length) { diag.hqHours += hours; return; }
    const sal = salaried(uid);
    real.forEach(s => {
      const b = bucket(s);
      const h = hours / real.length;
      b.hours += h;
      if (h > 0) b.users.add(uid); // Head Count
      if (sal) {
        if (!salariedHours.has(uid)) salariedHours.set(uid, new Map());
        const m = salariedHours.get(uid);
        m.set(s, (m.get(s) || 0) + h);
      } else if (payKnown) {
        b.wage += pay / real.length;
      } else {
        b.unpaidHours += h;
      }
    });
    diag.sources[source] = (diag.sources[source] || 0) + hours;
  };

  for (const { clock, users } of timesheets) {
    const clockStore = storeCodeFrom(clock.name);
    for (const u of users || []) {
      const uid = String(u.userId);
      const emp = employees.get(uid);
      for (const day of u.dailyRecords || []) {
        const items = day.payItems || [];
        let hours = items.reduce((a, p) => a + num(p.hours), 0);
        if (!hours) hours = num(day.dailyTotalWorkHours) || num(day.dailyTotalHours);
        if (!hours) continue;
        const payKnown = items.some(p => p.totalPay !== null && p.totalPay !== undefined && p.totalPay !== '');
        const pay = items.reduce((a, p) => a + num(p.totalPay), 0);
        // split the day by its shift records (weights = duration)
        const recs = (day.records || []).map(rec => {
          const res = (rec.resources || [])[0] || {};
          const js = jobStore(res.subResourceId) || jobStore(res.resourceId);
          let source = null; let list = null;
          if (js) { list = [js]; source = 'job'; }
          else if (clockStore) { list = [clockStore]; source = 'clock'; }
          else { list = branchStores(emp); source = 'branch'; }
          return { w: recordSeconds(rec), list, source };
        });
        if (!recs.length) {
          const list = clockStore ? [clockStore] : branchStores(emp);
          give(uid, list, pay, hours, payKnown, clockStore ? 'clock' : 'branch');
          continue;
        }
        const total = recs.reduce((a, r) => a + r.w, 0);
        recs.forEach(r => {
          const share = total > 0 ? r.w / total : 1 / recs.length;
          give(uid, r.list, pay * share, hours * share, payKnown, r.source);
        });
      }
    }
  }

  // Salaried: one period's salary, shared by clocked hours (else Branch).
  const periodsPerYear = 1 / salaryShare; // 26 for a two-week period
  for (const [uid, p] of payRates) {
    const sal = salaried(uid);
    if (!sal) continue;
    const emp = employees.get(uid);
    const cost = p.rateType === 'yearly' ? p.rate / periodsPerYear : (p.rate * 12) / periodsPerYear;
    const byHours = salariedHours.get(uid);
    let shares;
    if (byHours && byHours.size) {
      const t = [...byHours.values()].reduce((a, h) => a + h, 0);
      shares = [...byHours].map(([s, h]) => [s, t > 0 ? h / t : 1 / byHours.size]);
    } else {
      const list = branchStores(emp);
      if (!list.length) continue; // HQ / no branch: not a store cost
      shares = list.map(s => [s, 1 / list.length]);
    }
    diag.salariedUsers += 1;
    shares.forEach(([s, f]) => { const b = bucket(s); b.wage += cost * f; b.users.add(uid); });
  }

  diag.unassignedUsers = [...unassignedUsers.values()].map(u => ({ ...u, hours: round2(u.hours) }))
    .sort((a, b) => b.hours - a.hours).slice(0, 30);
  diag.unassignedHours = round2(diag.unassignedHours);
  diag.unassignedCost = round2(diag.unassignedCost);
  diag.hqHours = round2(diag.hqHours);
  Object.keys(diag.sources).forEach(k => { diag.sources[k] = round2(diag.sources[k]); });
  return { stores, diag };
}

// Connecteam + Shopify for start..end (any length: the timesheet is read in
// pieces of at most 45 days, Connecteam's limit) → computeLabor result.
const TIMESHEET_MAX_DAYS = 45;
async function gatherLabor(start, end, salaryShare) {
  const warnings = [];
  const [clocks, jobs, employees] = await Promise.all([listTimeClocks(), listJobs().catch(e => { warnings.push(`Jobs not read: ${e.message}`); return new Map(); }), branchesByUser()]);
  let payRates = new Map();
  try { payRates = await getPayRates(start, end); } catch (e) { warnings.push(`Pay rates not read (salaried staff not counted): ${e.message}`); }
  const timesheets = [];
  for (const clock of clocks) {
    for (let from = start; from <= end; from = addDays(from, TIMESHEET_MAX_DAYS)) {
      const to = addDays(from, TIMESHEET_MAX_DAYS - 1) < end ? addDays(from, TIMESHEET_MAX_DAYS - 1) : end;
      try {
        timesheets.push({ clock, users: await getTimesheet(clock.id, from, to) });
      } catch (e) {
        warnings.push(`Time clock "${clock.name}" (${from} – ${to}) not read: ${e.message}`);
      }
    }
  }
  const sales = await posNetSales(start, end);
  const { stores, diag } = computeLabor({ timesheets, jobs, payRates, employees, salaryShare });
  return { clocks, employees, sales, stores, diag, warnings };
}

// Calculate one period of one area (MTL / NON_MTL) and save it: only the
// area's stores are written. Returns the run row.
async function computePeriod(periodStart, area = 'MTL') {
  if (!AREAS.includes(area)) throw Object.assign(new Error('Unknown area.'), { status: 400 });
  const start = periodStart;
  const end = periodEndOf(start);
  const today = todayToronto();
  const { clocks, employees, sales, stores, diag, warnings } = await gatherLabor(start, end, 1 / 26);

  const names = new Set([...sales.keys(), ...stores.keys()].filter(loc => areaOf(loc) === area));
  names.delete(HQ);
  names.delete(UNASSIGNED);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // only this area's stores (the other area may share the same start date)
    await client.query(`DELETE FROM labor_period_rows WHERE period_start = $1 AND (UPPER(location) LIKE 'MTL%') = $2`, [start, isMtlArea(area)]);
    for (const loc of names) {
      const b = stores.get(loc) || { wage: 0, hours: 0, unpaidHours: 0, users: new Set() };
      // Head Count: distinct employees who worked / were paid here (names from Employee Cap)
      const staff = [...b.users].map(id => ({ id, name: (employees.get(id) && employees.get(id).name) || `Connecteam user ${id}` }))
        .sort((x, y) => x.name.localeCompare(y.name));
      await client.query(
        `INSERT INTO labor_period_rows (period_start, location, wage_cost, hours, net_sales, unpaid_hours, staff)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [start, loc, round2(b.wage), round2(b.hours), round2(sales.get(loc) || 0), round2(b.unpaidHours), JSON.stringify(staff)]
      );
    }
    const diagnostics = {
      ...diag,
      warnings,
      timeClocks: clocks.map(c => ({ name: c.name, store: storeCodeFrom(c.name), archived: c.isArchived })),
    };
    const run = await client.query(
      `INSERT INTO labor_area_runs (area, period_start, period_end, is_complete, computed_at, diagnostics)
       VALUES ($5, $1, $2, $3, NOW(), $4)
       ON CONFLICT (area, period_start) DO UPDATE SET period_end = EXCLUDED.period_end, is_complete = EXCLUDED.is_complete,
         computed_at = NOW(), diagnostics = EXCLUDED.diagnostics
       RETURNING *`,
      [start, end, end < today, JSON.stringify(diagnostics), area]
    );
    await client.query('COMMIT');
    return run.rows[0];
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ─── Calendar quarters (Quarter %, 2026-12-21, Hera) ────────────────────────
// Jan–Mar, Apr–Jun, Jul–Sep, Oct–Dec (Toronto dates), every store (both
// areas) together. The current quarter is "to date": quarter start → today.
function quarterStartOf(day) {
  const [y, m] = day.split('-').map(Number);
  return `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
}
function quarterEndOf(qs) {
  const [y, m] = qs.split('-').map(Number);
  const nextY = m === 10 ? y + 1 : y;
  const nextM = m === 10 ? 1 : m + 3;
  return addDays(`${nextY}-${String(nextM).padStart(2, '0')}-01`, -1);
}
const prevQuarterStart = (qs) => quarterStartOf(addDays(qs, -1));

async function computeQuarter(qs) {
  const today = todayToronto();
  const qEnd = quarterEndOf(qs);
  const end = qEnd < today ? qEnd : today;
  const days = dayDiff(end, qs) + 1;
  const { sales, stores, diag, warnings } = await gatherLabor(qs, end, days / 365);
  const names = new Set([...sales.keys(), ...stores.keys()]);
  names.delete(HQ);
  names.delete(UNASSIGNED);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM labor_quarter_rows WHERE quarter_start = $1', [qs]);
    for (const loc of names) {
      const b = stores.get(loc) || { wage: 0, hours: 0 };
      await client.query(
        `INSERT INTO labor_quarter_rows (quarter_start, location, wage_cost, hours, net_sales) VALUES ($1, $2, $3, $4, $5)`,
        [qs, loc, round2(b.wage), round2(b.hours), round2(sales.get(loc) || 0)]
      );
    }
    await client.query(
      `INSERT INTO labor_quarter_runs (quarter_start, quarter_end, data_end, is_complete, computed_at, diagnostics)
       VALUES ($1, $2, $3, $4, NOW(), $5)
       ON CONFLICT (quarter_start) DO UPDATE SET quarter_end = EXCLUDED.quarter_end, data_end = EXCLUDED.data_end,
         is_complete = EXCLUDED.is_complete, computed_at = NOW(), diagnostics = EXCLUDED.diagnostics`,
      [qs, qEnd, end, qEnd < today, JSON.stringify({ ...diag, warnings })]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Current quarter to date, and the previous one: every night during the
// first 15 days of a quarter (late edits), and whenever it is missing.
async function runQuarters(label) {
  const today = todayToronto();
  const cur = quarterStartOf(today);
  const prev = prevQuarterStart(cur);
  try { await computeQuarter(cur); } catch (e) { console.error(`[labor] ${label}: quarter ${cur} failed:`, e.message); }
  const havePrev = (await pool.query('SELECT 1 FROM labor_quarter_runs WHERE quarter_start = $1 AND is_complete', [prev])).rows.length > 0;
  if (!havePrev || dayDiff(today, cur) < 15) {
    try { await computeQuarter(prev); } catch (e) { console.error(`[labor] ${label}: quarter ${prev} failed:`, e.message); }
  }
}

// { current, previous }: { start, end, dataEnd, calculatedAt, byLocation: { loc: { laborCost, netSales, laborPct } }, total }
async function quarterSummary(factor, location = null) {
  const cur = quarterStartOf(todayToronto());
  const prev = prevQuarterStart(cur);
  const runs = (await pool.query(
    `SELECT to_char(quarter_start, 'YYYY-MM-DD') AS qs, to_char(data_end, 'YYYY-MM-DD') AS data_end, computed_at
     FROM labor_quarter_runs WHERE quarter_start = ANY($1::date[])`, [[cur, prev]]
  )).rows;
  const rows = (await pool.query(
    `SELECT to_char(quarter_start, 'YYYY-MM-DD') AS qs, location, wage_cost, net_sales
     FROM labor_quarter_rows WHERE quarter_start = ANY($1::date[]) ${location ? 'AND location = $2' : ''}`,
    location ? [[cur, prev], location] : [[cur, prev]]
  )).rows;
  const pct = (cost, sales) => (sales > 0 ? Math.round((cost / sales) * 10000) / 100 : null);
  const one = (qs) => {
    const run = runs.find(r => r.qs === qs);
    const byLocation = {};
    let tc = 0; let ts = 0;
    rows.filter(r => r.qs === qs).forEach(r => {
      const cost = num(r.wage_cost) * factor;
      const sales = num(r.net_sales);
      tc += cost; ts += sales;
      byLocation[r.location] = { laborCost: round2(cost), netSales: round2(sales), laborPct: pct(cost, sales) };
    });
    return {
      start: qs, end: quarterEndOf(qs), dataEnd: run ? run.data_end : null, calculatedAt: run ? run.computed_at : null,
      byLocation, total: run ? { laborCost: round2(tc), netSales: round2(ts), laborPct: pct(tc, ts) } : null,
    };
  };
  return { current: one(cur), previous: one(prev) };
}

// ─── Scheduled run ───────────────────────────────────────────────────────────
// Current period + the last two complete ones (late edits / approvals), then
// up to 6 older complete periods that were never calculated, back 26 periods.
let running = null;
const BACKFILL_PERIODS = 26;
const BACKFILL_PER_RUN = 6;
async function runScheduled(label = 'run') {
  if (running) return running;
  running = (async () => {
    try {
      if (!process.env.CONNECTEAM_API_KEY) { console.log('[labor] no CONNECTEAM_API_KEY — skipped'); return; }
      const settings = await getSettings();
      for (const area of AREAS) {
        const cur = periodStartFor(todayToronto(), anchorFor(settings, area));
        const starts = [cur, addDays(cur, -PERIOD_DAYS), addDays(cur, -2 * PERIOD_DAYS)];
        const have = new Set((await pool.query(
          `SELECT to_char(period_start, 'YYYY-MM-DD') AS s FROM labor_area_runs WHERE area = $1`, [area]
        )).rows.map(r => r.s));
        let added = 0;
        for (let k = 3; k <= BACKFILL_PERIODS && added < BACKFILL_PER_RUN; k++) {
          const s = addDays(cur, -k * PERIOD_DAYS);
          if (!have.has(s)) { starts.push(s); added += 1; }
        }
        for (const s of starts) {
          try { await computePeriod(s, area); } catch (e) { console.error(`[labor] ${label}: ${area} period ${s} failed:`, e.message); }
        }
        console.log(`[labor] ${label}: ${area} ${starts.length} period(s) calculated`);
      }
      await runQuarters(label);
    } finally {
      running = null;
    }
  })();
  return running;
}

// ─── Reading ─────────────────────────────────────────────────────────────────
function metrics(row, factor) {
  const cost = num(row.wage_cost) * factor;
  const sales = num(row.net_sales);
  const hours = num(row.hours);
  return {
    location: row.location,
    laborCost: round2(cost),
    wageCost: round2(num(row.wage_cost)),
    hours: round2(hours),
    netSales: round2(sales),
    unpaidHours: round2(num(row.unpaid_hours)),
    // Head Count (null = calculated before the column existed)
    staff: Array.isArray(row.staff) ? row.staff : null,
    headCount: Array.isArray(row.staff) ? row.staff.length : null,
    laborPct: sales > 0 ? Math.round((cost / sales) * 10000) / 100 : null,
    splh: hours > 0 ? round2(sales / hours) : null,
  };
}

// Periods of one area (newest first), aligned to the area's start date,
// `count` of them starting with the current one. With a location, its area.
async function listPeriods({ area = 'MTL', count = 6, location = null, completeOnly = false } = {}) {
  const settings = await getSettings();
  const { factor } = settings;
  if (location) area = areaOf(location);
  if (!AREAS.includes(area)) area = 'MTL';
  const anchorDate = anchorFor(settings, area);
  const today = todayToronto();
  let s = periodStartFor(today, anchorDate);
  if (completeOnly) s = addDays(s, -PERIOD_DAYS);
  const starts = [];
  for (let i = 0; i < count; i++) starts.push(addDays(s, -i * PERIOD_DAYS));
  const runs = (await pool.query(
    `SELECT to_char(period_start, 'YYYY-MM-DD') AS period_start, is_complete, computed_at, diagnostics
     FROM labor_area_runs WHERE area = $2 AND period_start = ANY($1::date[])`, [starts, area]
  )).rows;
  const rows = (await pool.query(
    `SELECT to_char(period_start, 'YYYY-MM-DD') AS period_start, location, wage_cost, hours, net_sales, unpaid_hours, staff
     FROM labor_period_rows WHERE period_start = ANY($1::date[]) ${location ? 'AND location = $2' : ''}
     ORDER BY location`, location ? [starts, location] : [starts]
  )).rows.filter(r => areaOf(r.location) === area);
  return {
    area,
    settings,
    today,
    periods: starts.map(st => {
      const run = runs.find(r => r.period_start === st) || null;
      const end = periodEndOf(st);
      const list = rows.filter(r => r.period_start === st).map(r => metrics(r, factor));
      const tot = list.reduce((a, r) => ({ wage_cost: a.wage_cost + r.wageCost, hours: a.hours + r.hours, net_sales: a.net_sales + r.netSales, unpaid_hours: a.unpaid_hours + r.unpaidHours }),
        { wage_cost: 0, hours: 0, net_sales: 0, unpaid_hours: 0 });
      // Total Head Count: distinct people across the stores (someone in two stores counts once)
      let totalStaff = null;
      if (list.length && list.every(r => r.staff)) {
        const byId = new Map();
        list.forEach(r => r.staff.forEach(x => byId.set(String(x.id), x)));
        totalStaff = [...byId.values()].sort((x, y) => String(x.name).localeCompare(String(y.name)));
      }
      return {
        start: st,
        end,
        inProgress: end >= today,
        calculatedAt: run ? run.computed_at : null,
        diagnostics: run && !location ? run.diagnostics : null,
        rows: list,
        total: run && list.length ? { ...metrics({ ...tot, location: 'Total', staff: totalStaff }, factor) } : null,
      };
    }),
  };
}

// Operation page (2026-12-21, Hera): both areas in one list. Card i = the
// i-th period back of each area (card 0 = both current periods); the stores
// of each area use their own area's dates. + the quarter summary.
async function listCombined({ count = 6 } = {}) {
  const [mtl, non] = await Promise.all([
    listPeriods({ area: 'MTL', count }),
    listPeriods({ area: 'NON_MTL', count }),
  ]);
  const { factor } = mtl.settings;
  const cards = mtl.periods.map((pm, i) => {
    const pn = non.periods[i];
    const list = [...pm.rows, ...pn.rows].sort((a, b) => a.location.localeCompare(b.location));
    const tot = list.reduce((a, r) => ({ wage_cost: a.wage_cost + r.wageCost, hours: a.hours + r.hours, net_sales: a.net_sales + r.netSales, unpaid_hours: a.unpaid_hours + r.unpaidHours }),
      { wage_cost: 0, hours: 0, net_sales: 0, unpaid_hours: 0 });
    let totalStaff = null;
    if (list.length && list.every(r => r.staff)) {
      const byId = new Map();
      list.forEach(r => r.staff.forEach(x => byId.set(String(x.id), x)));
      totalStaff = [...byId.values()].sort((x, y) => String(x.name).localeCompare(String(y.name)));
    }
    const calculated = [pm.calculatedAt, pn.calculatedAt].filter(Boolean);
    return {
      index: i,
      inProgress: pm.inProgress || pn.inProgress,
      areas: {
        MTL: { start: pm.start, end: pm.end, calculatedAt: pm.calculatedAt },
        NON_MTL: { start: pn.start, end: pn.end, calculatedAt: pn.calculatedAt },
      },
      // oldest of the two (null if either area is not calculated yet)
      calculatedAt: calculated.length === 2 ? calculated.sort((a, b) => new Date(a) - new Date(b))[0] : null,
      partly: calculated.length === 1,
      diagnostics: [pm.diagnostics && { area: 'MTL', ...pm.diagnostics }, pn.diagnostics && { area: 'NON_MTL', ...pn.diagnostics }].filter(Boolean),
      rows: list,
      total: list.length && calculated.length ? metrics({ ...tot, location: 'Total', staff: totalStaff }, factor) : null,
    };
  });
  return { settings: mtl.settings, today: mtl.today, cards, quarter: await quarterSummary(factor) };
}

module.exports = {
  TIMEZONE, PERIOD_DAYS, isIsoDate, addDays, periodStartFor, periodEndOf, todayToronto,
  AREAS, areaOf, anchorFor,
  getSettings, saveSettings, storeCodeFrom, computeLabor, computePeriod, runScheduled, listPeriods,
  listCombined, quarterSummary, computeQuarter, quarterStartOf, quarterEndOf, prevQuarterStart,
};
