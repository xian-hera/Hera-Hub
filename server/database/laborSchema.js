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
//   app_settings 'labor_settings'  { anchorDate: 'YYYY-MM-DD', factor: 1 }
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
}

module.exports = { ensureLaborTables };
