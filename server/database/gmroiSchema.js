// Purchasing › GMROI tables (2026-12-07, Hera — claude/GMROI_SPEC.md).
//
//   gmroi_sales_daily  one row per variant per day that had sales (Shopify
//                      ShopifyQL `sales`: net sales, cost of goods sold, gross
//                      profit, net items sold). Amounts in cents.
//   gmroi_inv_seg      the variant's end-of-day inventory (units + value at
//                      cost, ShopifyQL `inventory`) stored as SEGMENTS: a row
//                      covers start_day..end_day while the numbers stay the
//                      same (end_day NULL = still the same up to the last
//                      synced day). A variant with no row on a day has 0.
//                      This keeps the table ~10× smaller than one row per
//                      variant per day.
//   gmroi_attr_seg     the variant's grouping attributes (type, vendor, main
//                      supplier, discontinued) — a new row only when one of
//                      them changes. Periods use the attributes as of their
//                      last day (the first snapshot for days before it).
//   gmroi_variants     current display data per variant (name, barcode, …).
//                      Rows are never deleted, so a variant deleted in
//                      Shopify keeps its name for old periods.
//   app_settings 'gmroi_settings'    { excludedGroupId, thresholds: { [groupId]: { low, high } } }
//   app_settings 'gmroi_sync_state'  { lastDay, attrDay }

async function ensureGmroiTables(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS gmroi_sales_daily (
      day              DATE   NOT NULL,
      variant_id       BIGINT NOT NULL,
      net_sales_cents  BIGINT NOT NULL DEFAULT 0,
      cogs_cents       BIGINT NOT NULL DEFAULT 0,
      gp_cents         BIGINT NOT NULL DEFAULT 0,
      units            INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, variant_id)
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS gmroi_inv_seg (
      variant_id   BIGINT  NOT NULL,
      start_day    DATE    NOT NULL,
      end_day      DATE,
      units        INTEGER NOT NULL DEFAULT 0,
      value_cents  BIGINT  NOT NULL DEFAULT 0,
      PRIMARY KEY (variant_id, start_day)
    )
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS gmroi_inv_seg_open_idx ON gmroi_inv_seg (variant_id) WHERE end_day IS NULL`);
  await client.query(`CREATE INDEX IF NOT EXISTS gmroi_inv_seg_range_idx ON gmroi_inv_seg (start_day, end_day)`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS gmroi_attr_seg (
      variant_id    BIGINT NOT NULL,
      start_day     DATE   NOT NULL,
      product_type  TEXT,
      vendor        TEXT,
      supplier      TEXT,
      discontinued  BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (variant_id, start_day)
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS gmroi_variants (
      variant_id     BIGINT PRIMARY KEY,
      product_id     BIGINT,
      sku            TEXT,
      barcode        TEXT,
      custom_name    TEXT,
      product_title  TEXT,
      variant_title  TEXT,
      product_status TEXT,
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Supplier rule (2026-12-07, Hera): the raw Supplier A/B/C names and, when
  // more than one is filled and no rule fits, the reason (shown in Settings).
  await client.query(`
    ALTER TABLE gmroi_variants
      ADD COLUMN IF NOT EXISTS supplier_a TEXT,
      ADD COLUMN IF NOT EXISTS supplier_b TEXT,
      ADD COLUMN IF NOT EXISTS supplier_c TEXT,
      ADD COLUMN IF NOT EXISTS supplier_conflict TEXT
  `);

  // rev. 4 (2026-12-08, buyer feedback): per-location data. These replace
  // gmroi_sales_daily / gmroi_inv_seg (kept, no longer written or read).
  //   gmroi_inv_loc_seg      end-of-day stock per variant per location, as
  //                          segments (same idea as gmroi_inv_seg).
  //   gmroi_sales_loc_daily  sales per variant per location per day;
  //                          location 0 = Online.
  //   gmroi_locations        Shopify locations (id, name), for the filter.
  // HQ is not stored; OTT(BACKUP) is stored under OTT01 (services/gmroi.js).
  await client.query(`
    CREATE TABLE IF NOT EXISTS gmroi_inv_loc_seg (
      variant_id   BIGINT  NOT NULL,
      location_id  BIGINT  NOT NULL,
      start_day    DATE    NOT NULL,
      end_day      DATE,
      units        INTEGER NOT NULL DEFAULT 0,
      value_cents  BIGINT  NOT NULL DEFAULT 0,
      PRIMARY KEY (variant_id, location_id, start_day)
    )
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS gmroi_inv_loc_seg_open_idx ON gmroi_inv_loc_seg (variant_id, location_id) WHERE end_day IS NULL`);
  await client.query(`CREATE INDEX IF NOT EXISTS gmroi_inv_loc_seg_range_idx ON gmroi_inv_loc_seg (start_day, end_day)`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS gmroi_sales_loc_daily (
      day              DATE    NOT NULL,
      variant_id       BIGINT  NOT NULL,
      location_id      BIGINT  NOT NULL,
      net_sales_cents  BIGINT  NOT NULL DEFAULT 0,
      cogs_cents       BIGINT  NOT NULL DEFAULT 0,
      gp_cents         BIGINT  NOT NULL DEFAULT 0,
      units            INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, variant_id, location_id)
    )
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS gmroi_sales_loc_daily_variant_idx ON gmroi_sales_loc_daily (variant_id, day)`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS gmroi_locations (
      location_id  BIGINT PRIMARY KEY,
      name         TEXT,
      active       BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

module.exports = { ensureGmroiTables };
