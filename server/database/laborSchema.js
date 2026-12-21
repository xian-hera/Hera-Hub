// Operation › Labor Efficiency tables (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
//
//   labor_period_rows  one row per store per two-week period: wage cost from
//                      Connecteam (before the Operation "factor"), paid hours,
//                      and POS net sales from Shopify. Rewritten each time the
//                      period is (re)calculated.
//   labor_period_runs  one row per calculated period: when, complete or not,
//                      and diagnostics (hours that could not be given to a
//                      store, hours without a pay rate, warnings).
//                      staff = [{ id, name }] for the Head Count column.
//   labor_area_runs    (2026-12-21) same as labor_period_runs, per pay-period
//                      area: 'MTL' (stores MTL…) / 'NON_MTL' (the others) —
//                      the two areas have their own period start dates.
//                      labor_period_runs is no longer used (left in place).
//   labor_quarter_rows (2026-12-21) per store per calendar quarter (Jan–Mar,
//                      Apr–Jun, …): wage cost, hours, POS net sales — the
//                      current quarter is "to date" (quarter start → today).
//   labor_quarter_runs one row per calculated quarter (data_end = last day
//                      included, is_complete = the quarter is over).
//   app_settings 'labor_settings'  { mtlAnchor, nonMtlAnchor: 'YYYY-MM-DD', factor: 1 }
//                      (before 2026-12-21: one anchorDate for every store)
async function ensureLaborTables(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS labor_period_rows (
      period_start  DATE    NOT NULL,
      location      TEXT    NOT NULL,
      wage_cost     NUMERIC(14,2) NOT NULL DEFAULT 0,
      hours         NUMERIC(12,2) NOT NULL DEFAULT 0,
      net_sales     NUMERIC(14,2) NOT NULL DEFAULT 0,
      unpaid_hours  NUMERIC(12,2) NOT NULL DEFAULT 0,
      PRIMARY KEY (period_start, location)
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS labor_period_runs (
      period_start  DATE PRIMARY KEY,
      period_end    DATE NOT NULL,
      is_complete   BOOLEAN NOT NULL DEFAULT FALSE,
      computed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      diagnostics   JSONB
    )
  `);
  // Head Count (2026-12-18, Hera): the employees who worked / were paid at
  // the store in the period — [{ id, name }]. NULL on rows calculated before.
  await client.query('ALTER TABLE labor_period_rows ADD COLUMN IF NOT EXISTS staff JSONB');
  // Two pay-period areas (2026-12-21, Hera): MTL Area / Non-MTL.
  await client.query(`
    CREATE TABLE IF NOT EXISTS labor_area_runs (
      area          TEXT NOT NULL,
      period_start  DATE NOT NULL,
      period_end    DATE NOT NULL,
      is_complete   BOOLEAN NOT NULL DEFAULT FALSE,
      computed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      diagnostics   JSONB,
      PRIMARY KEY (area, period_start)
    )
  `);
  // Quarter % (2026-12-21, Hera): calendar quarters, both areas together.
  await client.query(`
    CREATE TABLE IF NOT EXISTS labor_quarter_rows (
      quarter_start DATE NOT NULL,
      location      TEXT NOT NULL,
      wage_cost     NUMERIC(14,2) NOT NULL DEFAULT 0,
      hours         NUMERIC(12,2) NOT NULL DEFAULT 0,
      net_sales     NUMERIC(14,2) NOT NULL DEFAULT 0,
      PRIMARY KEY (quarter_start, location)
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS labor_quarter_runs (
      quarter_start DATE PRIMARY KEY,
      quarter_end   DATE NOT NULL,
      data_end      DATE NOT NULL,
      is_complete   BOOLEAN NOT NULL DEFAULT FALSE,
      computed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      diagnostics   JSONB
    )
  `);
  // Periods calculated before the split were for every store: copy them to
  // both areas (a period start that doesn't fit an area's dates is just not shown).
  await client.query(`
    INSERT INTO labor_area_runs (area, period_start, period_end, is_complete, computed_at, diagnostics)
    SELECT a.area, r.period_start, r.period_end, r.is_complete, r.computed_at, r.diagnostics
    FROM labor_period_runs r CROSS JOIN (VALUES ('MTL'), ('NON_MTL')) AS a(area)
    ON CONFLICT (area, period_start) DO NOTHING
  `);
}

module.exports = { ensureLaborTables };
