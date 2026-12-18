const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

const initDatabase = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Enable pg_trgm for trigram-based fuzzy search on variant_search_index
    await client.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS location_map (
        location_name TEXT PRIMARY KEY,
        shopify_location_id TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Migration: is_active on location_map (2026-09-24, Hera — shared location
    // map). location_map is now the single source of every location list in
    // the frontend (GET /api/shopify/location-map). Sync Locations never
    // deletes a row — a location that is deactivated/removed/renamed in
    // Shopify just gets is_active = false so it disappears from dropdowns,
    // while old tasks/POs/transfers that still look up its shopify id by
    // name keep working. Existing rows default to TRUE until the first sync.
    await client.query(`ALTER TABLE location_map ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE`).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS tasks (
        id SERIAL PRIMARY KEY,
        task_no TEXT UNIQUE NOT NULL,
        types TEXT[] NOT NULL DEFAULT '{}',
        location TEXT NOT NULL,
        shopify_location_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        filter_summary TEXT,
        notes JSONB DEFAULT '[]',
        scan_count_mode BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Migration: add types column if upgrading from old schema with department
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS types TEXT[] NOT NULL DEFAULT '{}'`).catch(() => {});

    // Migration: add scan_count_mode for the Scan Count task type. Existing
    // (non-scan-count) tasks all default to FALSE, so their behavior is
    // completely unaffected — see server/routes/tasks.js for how this branches.
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS scan_count_mode BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // Migration: async commit-with-progress support. `committing` is the lock
    // that prevents a second commit from starting while one is in flight (and
    // is treated as stale/reclaimable after TASK_COMMIT_STALE_MS in
    // server/routes/tasks.js, so a server restart mid-commit can't wedge it
    // forever); `commit_started_at`/`commit_total`/`commit_item_ids` let the
    // frontend resume showing live progress after a reload; `commit_warnings`
    // persists the per-item result of the last commit attempt so it's still
    // visible to anyone who opens the task later, even after the background
    // job has finished and everyone has left the page.
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS committing BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS commit_started_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS commit_total INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS commit_item_ids INTEGER[]`).catch(() => {});
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS commit_warnings JSONB`).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS task_items (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        barcode TEXT NOT NULL,
        name TEXT,
        soh INTEGER,
        scan_history JSONB DEFAULT '[]',
        poh INTEGER,
        is_correct BOOLEAN DEFAULT FALSE,
        is_committed BOOLEAN DEFAULT FALSE,
        scan_count INTEGER NOT NULL DEFAULT 0,
        ever_scanned BOOLEAN NOT NULL DEFAULT FALSE
      )
    `);

    // Migration: add scan_count tally, used only by Scan Count mode tasks.
    // Unused (stays 0) for every existing/non-scan-count task item.
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS scan_count INTEGER NOT NULL DEFAULT 0`).catch(() => {});
    // Migration: ever_scanned distinguishes, in Scan Count mode, an item the
    // manager actually scanned at least once from one they never encountered
    // at all — both can end up with scan_count 0 and is_correct true when
    // Shopify's on-hand quantity for that SKU is also 0, but only the first
    // one was actually verified on the floor. See PATCH /scan-count (sets it
    // true), /restart-scan (resets it), and /complete-scan in tasks.js.
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS ever_scanned BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    // Migration (2026-10, Hera — PO lock): po_flagged = "this item was seen in a
    // not-yet-committed purchase order". Once that invoice is committed, the
    // buyer's view refreshes the item's System qty ONCE and clears the flag.
    // See applyPoLock / refreshPoFlagged in routes/tasks.js.
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS po_flagged BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS zero_qty_reports (
        id SERIAL PRIMARY KEY,
        barcode TEXT NOT NULL,
        name TEXT,
        type TEXT,
        location TEXT NOT NULL,
        shopify_location_id TEXT NOT NULL,
        soh INTEGER,
        poh INTEGER,
        status TEXT NOT NULL DEFAULT 'reviewing',
        submitted_at TIMESTAMPTZ DEFAULT NOW(),
        committed_at TIMESTAMPTZ
      )
    `);

    // Migration: add type column if upgrading from old schema with department
    await client.query(`ALTER TABLE zero_qty_reports ADD COLUMN IF NOT EXISTS type TEXT`).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        shop TEXT NOT NULL,
        state TEXT,
        is_online BOOLEAN DEFAULT FALSE,
        scope TEXT,
        expires TIMESTAMPTZ,
        access_token TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // ─── Stock Losses ───────────────────────────────────────────────────────────

    // Local supplier brand list (vendor names)
    await client.query(`
      CREATE TABLE IF NOT EXISTS local_supplier_brands (
        id SERIAL PRIMARY KEY,
        vendor TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Stock Losses settings matrix (type × reason → photo/instruction config)
    await client.query(`
      CREATE TABLE IF NOT EXISTS stock_losses_settings (
        id SERIAL PRIMARY KEY,
        type_value TEXT NOT NULL,
        type_label TEXT NOT NULL,
        metafield_level TEXT,
        metafield_namespace TEXT,
        metafield_key TEXT,
        metafield_value TEXT,
        reason TEXT NOT NULL,
        reason_label TEXT NOT NULL,
        photo_required BOOLEAN NOT NULL DEFAULT FALSE,
        instruction_text TEXT,
        local_supplier_instruction_text TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (type_value, reason)
      )
    `);

    // Custom reasons added by buyer (beyond the 5 built-in ones)
    await client.query(`
      CREATE TABLE IF NOT EXISTS stock_losses_custom_reasons (
        id SERIAL PRIMARY KEY,
        reason_key TEXT NOT NULL UNIQUE,
        reason_label TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Stock Losses entries submitted by managers
    await client.query(`
      CREATE TABLE IF NOT EXISTS stock_losses (
        id SERIAL PRIMARY KEY,
        barcode TEXT NOT NULL,
        name TEXT,
        product_type TEXT,
        vendor TEXT,
        location TEXT NOT NULL,
        shopify_location_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        reason_label TEXT NOT NULL,
        reason_detail TEXT,
        qty INTEGER NOT NULL,
        adjustment INTEGER NOT NULL,
        soh INTEGER,
        photo_urls TEXT[] DEFAULT '{}',
        shopify_file_gids TEXT[] DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'reviewing',
        submitted_at TIMESTAMPTZ DEFAULT NOW(),
        committed_at TIMESTAMPTZ,
        archived_at TIMESTAMPTZ
      )
    `);

    // ────────────────────────────────────────────────────────────────────────────

    await client.query(`
      CREATE TABLE IF NOT EXISTS task_counter (
        id INTEGER PRIMARY KEY DEFAULT 1,
        last_number INTEGER NOT NULL DEFAULT 0,
        last_letter TEXT NOT NULL DEFAULT 'A'
      )
    `);

    await client.query(`
      INSERT INTO task_counter (id, last_number, last_letter)
      VALUES (1, 0, 'A')
      ON CONFLICT (id) DO NOTHING
    `);

    // ─── CRM / Hairdresser ──────────────────────────────────────────────────────

    await client.query(`
      CREATE TABLE IF NOT EXISTS hairdressers (
        id SERIAL PRIMARY KEY,
        shopify_customer_id VARCHAR NOT NULL UNIQUE,
        name VARCHAR NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS referral_links (
        id SERIAL PRIMARY KEY,
        hairdresser_id INTEGER NOT NULL REFERENCES hairdressers(id) ON DELETE CASCADE,
        url VARCHAR NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        generated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_bindings (
        id SERIAL PRIMARY KEY,
        customer_shopify_id VARCHAR NOT NULL,
        hairdresser_id INTEGER NOT NULL REFERENCES hairdressers(id) ON DELETE CASCADE,
        bound_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS statistics_cache (
        id SERIAL PRIMARY KEY,
        hairdresser_id INTEGER NOT NULL UNIQUE REFERENCES hairdressers(id) ON DELETE CASCADE,
        date_from DATE NOT NULL,
        date_to DATE NOT NULL,
        total_customers INTEGER NOT NULL DEFAULT 0,
        total_revenue DECIMAL(10,2) NOT NULL DEFAULT 0,
        calculated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS hairdresser_notes (
        id SERIAL PRIMARY KEY,
        hairdresser_id INTEGER NOT NULL REFERENCES hairdressers(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS hairdresser_activity_log (
        id SERIAL PRIMARY KEY,
        hairdresser_id INTEGER NOT NULL REFERENCES hairdressers(id) ON DELETE CASCADE,
        action VARCHAR NOT NULL,
        detail TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // ────────────────────────────────────────────────────────────────────────────

    // ─── App Settings (global key-value store) ──────────────────────────────────

    await client.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // ─── Per-account memory (2026-09-29, Hera) ──────────────────────────────────
    // Replaces the per-device localStorage memory, which iOS (Shopify app)
    // kept wiping. account_id = the Shopify staff user ID from the App Bridge
    // session token (see server/accountAuth.js).
    //
    // pin_sessions: "this account entered the correct PIN for this section";
    // valid until expires_at (30 days). Changing a section's PIN deletes all
    // of that section's rows, so everyone has to enter the new PIN.
    await client.query(`
      CREATE TABLE IF NOT EXISTS pin_sessions (
        account_id TEXT NOT NULL,
        pin_key    TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (account_id, pin_key)
      )
    `);
    // manager_locations: the Store location this account last confirmed on
    // Manager Home. Never expires; overwritten only when the account
    // confirms a different location.
    await client.query(`
      CREATE TABLE IF NOT EXISTS manager_locations (
        account_id TEXT PRIMARY KEY,
        location   TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // store_access (2026-12-18, Hera): which Store location(s) an account may
    // use. home_location = its fixed store (set by its first choice, or by
    // Operation); extra_locations = stores Operation added for it; is_super =
    // may switch to any store (the old behaviour). See routes/accountMemory.js.
    // manager_locations above stays "the store it is looking at now".
    await client.query(`
      CREATE TABLE IF NOT EXISTS store_access (
        account_id      TEXT PRIMARY KEY,
        home_location   TEXT,
        extra_locations TEXT[] NOT NULL DEFAULT '{}',
        is_super        BOOLEAN NOT NULL DEFAULT FALSE,
        note            TEXT,
        last_seen_at    TIMESTAMPTZ,
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Shopify staff name / email of the account (2026-12-18, Hera), looked up
    // by ID with the Admin API (read_users scope) for Store Accounts.
    await client.query(`ALTER TABLE store_access ADD COLUMN IF NOT EXISTS staff_name TEXT`);
    await client.query(`ALTER TABLE store_access ADD COLUMN IF NOT EXISTS staff_email TEXT`);
    await client.query(`ALTER TABLE store_access ADD COLUMN IF NOT EXISTS staff_checked_at TIMESTAMPTZ`);
    // Every account's current store becomes its fixed store (once; an account
    // that already has a store_access row is left alone).
    await client.query(`
      INSERT INTO store_access (account_id, home_location)
      SELECT account_id, location FROM manager_locations
      ON CONFLICT (account_id) DO NOTHING
    `);

    // ─── Employee Cap ────────────────────────────────────────────────────────────

    // employees: synced from Connecteam
    // branches: TEXT[] — one employee can belong to multiple branches
    // status: 'active' | 'archived'
    await client.query(`
      CREATE TABLE IF NOT EXISTS employees (
        id                   SERIAL PRIMARY KEY,
        connecteam_user_id   VARCHAR(100) NOT NULL UNIQUE,
        name                 TEXT NOT NULL,
        email                TEXT,
        branches             TEXT[] NOT NULL DEFAULT '{}',
        status               TEXT NOT NULL DEFAULT 'active',
        shopify_customer_id  VARCHAR(100),
        created_at           TIMESTAMPTZ DEFAULT NOW(),
        updated_at           TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_employees_status ON employees (status)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_employees_email ON employees (email)
    `);

    // employee_purchases: persisted total purchase per employee per season
    // season format: '2025-S1' | '2025-S2' | '2025-S3' | '2025-S4'
    await client.query(`
      CREATE TABLE IF NOT EXISTS employee_purchases (
        id                SERIAL PRIMARY KEY,
        employee_id       INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        season            TEXT NOT NULL,
        total_amount      DECIMAL(10,2) NOT NULL DEFAULT 0,
        last_refreshed_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (employee_id, season)
      )
    `);

    // employee_settings: global settings + per-location last refresh timestamps
    // key examples:
    //   'cap_amount'          → { value: 600 }
    //   'cap_tax_mode'        → { value: 'before_tax' | 'after_tax' }
    //   'last_refresh_all'    → { refreshed_at: ISO string }
    //   'last_refresh_MTL01'  → { refreshed_at: ISO string }
    await client.query(`
      CREATE TABLE IF NOT EXISTS employee_settings (
        key        TEXT PRIMARY KEY,
        value      JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Seed defaults if not already present
    await client.query(`
      INSERT INTO employee_settings (key, value)
      VALUES
        ('cap_amount',   '{"value": 600}'),
        ('cap_tax_mode', '{"value": "before_tax"}')
      ON CONFLICT (key) DO NOTHING
    `);

    // ────────────────────────────────────────────────────────────────────────────

    // ─── Variant Search Index ───────────────────────────────────────────────────

    await client.query(`
      CREATE TABLE IF NOT EXISTS variant_search_index (
        id                  SERIAL PRIMARY KEY,
        shopify_variant_id  VARCHAR(100) NOT NULL UNIQUE,
        shopify_product_id  VARCHAR(100) NOT NULL,
        sku                 VARCHAR(255),
        barcode             VARCHAR(255),
        custom_name         TEXT,
        product_title       TEXT,
        product_type        VARCHAR(255),
        vendor              VARCHAR(255),
        synced_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_variant_search_custom_name_trgm
      ON variant_search_index
      USING GIN (custom_name gin_trgm_ops)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_variant_search_product_title_trgm
      ON variant_search_index
      USING GIN (product_title gin_trgm_ops)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_variant_search_sku
      ON variant_search_index (sku)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_variant_search_barcode
      ON variant_search_index (barcode)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_variant_search_product_id
      ON variant_search_index (shopify_product_id)
    `);

    // Store › Label Print › Search by Filters (2026-10-28, Hera): three more
    // variant metafields kept in the index — custom.supplier_a_name,
    // custom.display_section (stored as a list; a single value is a list of
    // one) and custom.discontinued ('true' / 'false' / NULL = empty).
    // Filled by jobs/syncVariantIndex.js.
    await client.query(`ALTER TABLE variant_search_index ADD COLUMN IF NOT EXISTS supplier_a_name TEXT`);
    await client.query(`ALTER TABLE variant_search_index ADD COLUMN IF NOT EXISTS display_section TEXT[]`);
    await client.query(`ALTER TABLE variant_search_index ADD COLUMN IF NOT EXISTS discontinued TEXT`);

    // ─── Birthday Campaign ───────────────────────────────────────────────────────
    // Removed 2026-11-26 (Hera): Online › Birthday Reward and its backend are
    // gone. The tables birthday_config / birthday_campaign_log / birthday_orders
    // are kept in the database as they are (history), but no longer created or used.

    // ─── PO Receiving (Purchasing) ───────────────────────────────────────────────

    await client.query(`
      CREATE TABLE IF NOT EXISTS po_suppliers (
        id                 SERIAL PRIMARY KEY,
        name               TEXT NOT NULL,
        currency           TEXT NOT NULL CHECK (currency IN ('USD','CAD')),
        fx_rate            NUMERIC(10,4),
        types_carrying     TEXT[] NOT NULL DEFAULT '{}',
        last_committed_at  TIMESTAMPTZ,
        created_at         TIMESTAMPTZ DEFAULT NOW(),
        updated_at         TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_po_suppliers_name_lower ON po_suppliers (LOWER(name))
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS po_supplier_skus (
        id            SERIAL PRIMARY KEY,
        supplier_id   INTEGER NOT NULL REFERENCES po_suppliers(id) ON DELETE CASCADE,
        code          TEXT NOT NULL,
        sku           TEXT NOT NULL,
        name          TEXT,
        product_type  TEXT,
        pack_size     INTEGER,
        metafield_cost NUMERIC(12,4),
        created_at    TIMESTAMPTZ DEFAULT NOW(),
        updated_at    TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE (supplier_id, code, sku)
      )
    `);

    // Migration: "Supplier cost" metafield sync value (distinct from last_cost,
    // which is the cost actually applied at the most recent commit). Used as
    // the CSV cost-column fallback and as the "Cost" comparison column in the
    // invoice line item list — see server/routes/poInvoices.js.
    await client.query(`ALTER TABLE po_supplier_skus ADD COLUMN IF NOT EXISTS metafield_cost NUMERIC(12,4)`).catch(() => {});

    // Migration: Supplier management's SKU list now shows only Supplier cost
    // (metafield_cost) — Last cost / Average cost and the bookkeeping behind
    // them (last_cost/cost_sum/cost_count, written on every commit) are
    // dropped entirely per Hera's request; this data won't be used going
    // forward. DROP COLUMN IF EXISTS is safe to re-run.
    await client.query(`ALTER TABLE po_supplier_skus DROP COLUMN IF EXISTS last_cost`).catch(() => {});
    await client.query(`ALTER TABLE po_supplier_skus DROP COLUMN IF EXISTS cost_sum`).catch(() => {});
    await client.query(`ALTER TABLE po_supplier_skus DROP COLUMN IF EXISTS cost_count`).catch(() => {});

    // Migration: a CSV line item given directly as SKU (no code) looks up its
    // fallback cost/name by (supplier_id, sku) — this is a plain index, NOT
    // unique: a supplier can legitimately have two different codes mapping to
    // the same sku (that's exactly what the existing SKU-collision detection
    // in poInvoices.js watches for), so a unique index here would break
    // Update SKU's rebuild the first time that happens.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_po_supplier_skus_supplier_sku ON po_supplier_skus (supplier_id, sku)`).catch(() => {});

    // Migration: relax the old (supplier_id, code) uniqueness to
    // (supplier_id, code, sku). Some suppliers legitimately share one
    // "code" across several SKUs (one product, several variants, each with
    // its own SKU and its own cost) — the old constraint meant Update SKU's
    // wipe-and-rebuild could only keep ONE of those SKUs per code, silently
    // dropping the rest with no error (this is what surfaced as "some SKUs
    // never get updated even though their metafields are correct"). The new
    // composite key still allows the previously-supported reverse case (two
    // different codes pointing at the same SKU — the existing SKU-collision
    // detection in poInvoices.js) while also allowing one code to map to
    // several SKUs.
    // DROP CONSTRAINT IF EXISTS never errors even when the constraint or
    // table predates this migration, so it's safe with no extra guard.
    await client.query(`ALTER TABLE po_supplier_skus DROP CONSTRAINT IF EXISTS po_supplier_skus_supplier_id_code_key`).catch(() => {});
    // Guarded by name lookup (rather than a bare ALTER + .catch) so this is
    // idempotent across repeated deploys without risking the transaction-wide
    // poisoning a real duplicate-constraint error would otherwise cause.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'po_supplier_skus_code_sku_key'
        ) THEN
          ALTER TABLE po_supplier_skus ADD CONSTRAINT po_supplier_skus_code_sku_key UNIQUE (supplier_id, code, sku);
        END IF;
      END $$;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS po_invoices (
        id                  SERIAL PRIMARY KEY,
        invoice_number      TEXT NOT NULL,
        supplier_id         INTEGER NOT NULL REFERENCES po_suppliers(id),
        product_types       TEXT[] NOT NULL DEFAULT '{}',
        location            TEXT NOT NULL,
        shopify_location_id TEXT NOT NULL,
        adjustment_type     TEXT CHECK (adjustment_type IN ('amount','percentage')),
        adjustment_value    NUMERIC(12,4),
        is_promotional      BOOLEAN NOT NULL DEFAULT FALSE,
        status              TEXT NOT NULL DEFAULT 'pending'
                             CHECK (status IN ('pending','sent_to_store','store_counted','committed','archived')),
        has_missing_sku     BOOLEAN NOT NULL DEFAULT FALSE,
        has_sku_collision   BOOLEAN NOT NULL DEFAULT FALSE,
        has_missing_cost    BOOLEAN NOT NULL DEFAULT FALSE,
        po_number           TEXT,
        invoice_date        DATE,
        sent_to_store_at    TIMESTAMPTZ,
        store_counted_at    TIMESTAMPTZ,
        buyer_note          TEXT,
        buyer_note_at       TIMESTAMPTZ,
        manager_note        TEXT,
        manager_note_at     TIMESTAMPTZ,
        committed_at        TIMESTAMPTZ,
        created_at          TIMESTAMPTZ DEFAULT NOW(),
        updated_at          TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // (The unique index that used to be created here — idx_po_invoices_number_lower
    // on LOWER(invoice_number) — was removed. It was only ever superseded dead
    // weight: the very next migration below drops it again on every single
    // startup, because invoice_number was redesigned to be a free-text,
    // non-unique reference field. Recreating-then-dropping it every restart
    // was harmless while invoice_number happened to stay unique in practice,
    // but once real rows had a duplicate invoice_number (case-insensitively —
    // e.g. two invoices both noted "fix old sku"), the CREATE UNIQUE INDEX
    // started failing with a 23505 duplicate-key error, which rolled back the
    // whole initDatabase() transaction and crashed the server on every boot.
    // Nothing else in the codebase reads or relies on this index.)

    // Migration: invoice_number becomes a free-text, non-unique reference —
    // the auto-assigned po_number below (format PO-A000, sequential via
    // po_number_counter) is now the canonical, unique identifier shown
    // everywhere in the app. See poInvoices.js's generatePoNumber().
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS po_number TEXT`).catch(() => {});
    await client.query(`DROP INDEX IF EXISTS idx_po_invoices_number_lower`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ALTER COLUMN invoice_number DROP NOT NULL`).catch(() => {});
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_po_invoices_po_number ON po_invoices (po_number)`).catch(() => {});
    // Migration: a line item whose cost is blank in the CSV AND has no
    // "Supplier cost" metafield fallback available is flagged the same way a
    // missing SKU is — blocks commit, rather than silently writing a 0 or
    // NULL cost into Shopify's moving-average cost calculation.
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS has_missing_cost BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // Migration: PO Receiving "Send to store" workflow — an invoice can now
    // pass through 'sent_to_store' (buyer sent it to the receiving location,
    // manager hasn't finished counting) and 'store_counted' (manager
    // submitted counts, buyer hasn't committed yet) between 'pending'
    // ("Commit later") and 'committed'. DROP+ADD on the CHECK constraint is
    // safe to re-run: DROP ... IF EXISTS is a no-op when already dropped by a
    // prior deploy, and ADD only runs after that, so there's never a
    // duplicate-constraint error to poison the transaction.
    // Migration: 'archived' added — every invoice that finishes committing is
    // now automatically archived (commitInvoice() writes 'archived' directly
    // instead of 'committed'). 'committed' is kept in the allowed set as a
    // permanent legacy synonym for historical rows written before this
    // change — nothing migrates old rows, the app just treats
    // status IN ('committed','archived') as "done" everywhere it matters.
    await client.query(`ALTER TABLE po_invoices DROP CONSTRAINT IF EXISTS po_invoices_status_check`).catch(() => {});
    await client.query(`
      ALTER TABLE po_invoices ADD CONSTRAINT po_invoices_status_check
        CHECK (status IN ('pending','sent_to_store','store_counted','committed','archived'))
    `);
    // invoice_date: the date on the supplier's invoice itself (entered by the
    // buyer alongside Supplier/Location), distinct from created_at/committed_at
    // which are about when WE processed/committed it, not when the goods were
    // actually invoiced.
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS invoice_date DATE`).catch(() => {});
    // pb_qty (2026-10-20, Hera): how many pallets or boxes the shipment is,
    // entered optionally in Card 1 when the Purchase Order is created. One
    // column holds both parts as "{integer} P" (pallet) or "{integer} B"
    // (box), e.g. "12 P"; NULL when left blank. Read by the Warehouse side.
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS pb_qty TEXT`).catch(() => {});
    // sent_to_store_at / store_counted_at: timestamps for the two new
    // mid-flow statuses above — sent_to_store_at is the manager-side
    // "publish date".
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS sent_to_store_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS store_counted_at TIMESTAMPTZ`).catch(() => {});
    // Notes: at most one each side (buyer / manager-as-reply), so plain
    // columns rather than a separate table — matches the "only 1 note, add
    // again to replace after deleting" rule on both sides.
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS buyer_note TEXT`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS buyer_note_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS manager_note TEXT`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS manager_note_at TIMESTAMPTZ`).catch(() => {});

    // Migration: async commit-with-progress support (mirrors the `tasks`
    // columns above). `committing` is the lock that prevents a second commit
    // from starting while one is in flight (treated as stale/reclaimable
    // after COMMIT_STALE_MS in server/routes/poInvoices.js, so a server
    // restart mid-commit can't wedge it forever); `commit_started_at` lets
    // the frontend resume showing live progress after a reload — progress
    // itself is derived from po_invoice_items.committed, no separate total
    // needed; `commit_error` persists the last commit attempt's fatal error
    // (if any) so it's still visible to anyone who opens the invoice later.
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS committing BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS commit_started_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS commit_error TEXT`).catch(() => {});

    // Undo commit (2026-10-09, Hera). A committed (archived) invoice can be
    // undone for as long as it still exists (90-day retention). `undoable` is
    // set TRUE only by commits finished after this feature shipped, whose
    // every line item has its pre-commit values recorded (see the
    // po_invoice_items columns below) — older committed invoices stay FALSE
    // and get no Undo button. `status_before_commit` is the status the
    // invoice returns to on undo; `supplier_last_committed_before` is the
    // supplier's last_committed_at before this commit overwrote it.
    // `undoing`/`undo_started_at`/`undo_error` mirror committing/
    // commit_started_at/commit_error for the background undo job.
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS undoable BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS status_before_commit TEXT`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS supplier_last_committed_before TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS undoing BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS undo_started_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS undo_error TEXT`).catch(() => {});

    await client.query(`
      CREATE TABLE IF NOT EXISTS po_number_counter (
        id          INTEGER PRIMARY KEY DEFAULT 1,
        last_number INTEGER NOT NULL DEFAULT 0,
        last_letter TEXT NOT NULL DEFAULT 'A'
      )
    `);
    await client.query(`
      INSERT INTO po_number_counter (id, last_number, last_letter)
      VALUES (1, 0, 'A')
      ON CONFLICT (id) DO NOTHING
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS po_invoice_items (
        id                     SERIAL PRIMARY KEY,
        invoice_id             INTEGER NOT NULL REFERENCES po_invoices(id) ON DELETE CASCADE,
        code                   TEXT,
        sku                    TEXT,
        name                   TEXT,
        quantity               INTEGER NOT NULL,
        raw_cost               NUMERIC(12,4),
        unit_discount_raw      TEXT,
        cost_before_adjustment NUMERIC(12,4),
        effective_cost         NUMERIC(12,4),
        supplier_cost_raw      NUMERIC(12,4),
        is_missing             BOOLEAN NOT NULL DEFAULT FALSE,
        committed              BOOLEAN NOT NULL DEFAULT FALSE,
        created_at             TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Migration: code is now optional — a line item can be given directly by
    // SKU instead (see poInvoices.js POST /process). supplier_cost_raw
    // snapshots the "Supplier cost" comparison column (metafield_cost, in
    // the supplier's own invoice currency — NOT always CAD) at process time,
    // so the line item list doesn't need a live join to po_supplier_skus and
    // a later Update SKU run doesn't retroactively change what an
    // already-processed invoice displays.
    await client.query(`ALTER TABLE po_invoice_items ALTER COLUMN code DROP NOT NULL`).catch(() => {});
    // Renamed from supplier_cost_cad: that name was wrong — a USD supplier's
    // metafield cost is USD, not CAD. No production data exists yet, so this
    // is a plain rename with no backfill concerns. Guarded with an
    // information_schema check (rather than a bare ALTER + .catch) because
    // on a fresh database supplier_cost_cad never existed in the first place
    // (the CREATE TABLE above already uses supplier_cost_raw) — a plain
    // ALTER ... RENAME COLUMN there would error, and since this whole
    // function runs inside one BEGIN/COMMIT transaction, that error would
    // poison every migration statement after it for the rest of this run,
    // not just this one.
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'po_invoice_items' AND column_name = 'supplier_cost_cad'
        ) AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'po_invoice_items' AND column_name = 'supplier_cost_raw'
        ) THEN
          ALTER TABLE po_invoice_items RENAME COLUMN supplier_cost_cad TO supplier_cost_raw;
        END IF;
      END $$;
    `);
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS supplier_cost_raw NUMERIC(12,4)`).catch(() => {});
    // A line item with no cost available at all (CSV blank + no metafield
    // fallback) stores NULL here rather than a fabricated 0 — the invoice's
    // has_missing_cost flag blocks it from being committed until fixed.
    await client.query(`ALTER TABLE po_invoice_items ALTER COLUMN raw_cost DROP NOT NULL`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ALTER COLUMN cost_before_adjustment DROP NOT NULL`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ALTER COLUMN effective_cost DROP NOT NULL`).catch(() => {});

    // Migration: buyer-side inline editing of quantity/invoice cost on a
    // not-yet-committed invoice. quantity/raw_cost above are now the
    // CURRENT (possibly edited) values used for display and math;
    // quantity_original/raw_cost_original snapshot what the CSV (or Add
    // item modal) actually produced, set once and never touched again —
    // that's what the UI strikes through next to an edited value. Backfill
    // sets both originals equal to the current value for any row that
    // predates this column (nothing has been edited yet at that point).
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS quantity_original INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS raw_cost_original NUMERIC(12,4)`).catch(() => {});
    await client.query(`UPDATE po_invoice_items SET quantity_original = quantity WHERE quantity_original IS NULL`);
    await client.query(`
      UPDATE po_invoice_items SET raw_cost_original = raw_cost
      WHERE raw_cost_original IS NULL AND raw_cost IS NOT NULL
    `);
    // Migration: manager's Store count (PO Receiving "Send to store" flow).
    // NULL = not yet counted by the manager (0 is a legitimate real count,
    // so it can't double as the "uncounted" sentinel). This is the absolute
    // count the manager entered — the buyer-facing "+1/-1" correction value
    // shown on the buyer side is store_count - quantity, computed at
    // display time, not stored separately.
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS store_count INTEGER`).catch(() => {});
    // Multi-count history for Store counting (2026-09-24, Hera): one entry per
    // modal Submit / Correct; store_count is recomputed from it — see
    // computeStoreCount() in server/routes/poInvoices.js.
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS count_history JSONB NOT NULL DEFAULT '[]'::jsonb`).catch(() => {});

    // Migration: distinguishes a line item the buyer added by searching this
    // supplier's SKU library directly (TRUE) from one that came in through a
    // CSV upload/reprocess (FALSE, the default). Lets POST /process preserve
    // manually-added rows instead of wiping them on reprocess, and lets the
    // buyer-side UI sort manually-added rows above ordinary CSV rows.
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS added_manually BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    // 2026-11-12 (Hera): a line Purchasing added with "Add Item" on a Store
    // Counted invoice (POST /pending/:id/items/by-sku). Pinned to the top of
    // the invoice page with a light highlight.
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS added_after_count BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    // 2026-11-25 (Hera): a line the STORE added while counting ("Add Unlisted
    // Item" — POST /manager/receiving/:id/items/unlisted). Not on the invoice
    // (quantity 0); Purchasing sees it pinned to the top with a yellow Extra pill.
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS added_by_store BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // Undo commit (2026-10-09): what commitInvoice() is about to change for
    // this line item, written BEFORE it touches Shopify so a retry after a
    // crash never re-records already-modified values (undo_recorded).
    // committed_qty = the quantity added to Shopify at the invoice's location
    // (undo subtracts it); cost_changed/cost_before = whether the unit cost
    // was overwritten and what it was; name_before = po_supplier_skus.name
    // before the commit's write-back.
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS undo_recorded BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS committed_qty INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS cost_changed BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS cost_before NUMERIC(16,6)`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS name_before TEXT`).catch(() => {});

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_po_invoice_items_invoice_id ON po_invoice_items (invoice_id)
    `);

    // ────────────────────────────────────────────────────────────────────────────

    // Warehouse Transfer feature: Buyer creates/manages transfer plans between
    // locations; Warehouse + Manager execute (prep, ship, receive, count);
    // Buyer does the final commit. Every step syncs to a Shopify Inventory
    // Transfer via the Admin API. This first pass only needs enough schema to
    // support the Transfer home page's recent list and its "View all"
    // history page — status values and columns here are provisional and will
    // likely grow once the Create/Ongoing Transfer flows and the exact
    // Shopify sync are specified.
    await client.query(`
      CREATE TABLE IF NOT EXISTS transfer_number_counter (
        id          INTEGER PRIMARY KEY DEFAULT 1,
        last_number INTEGER NOT NULL DEFAULT 0
      )
    `);
    await client.query(`
      INSERT INTO transfer_number_counter (id, last_number)
      VALUES (1, 0)
      ON CONFLICT (id) DO NOTHING
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS transfers (
        id                   SERIAL PRIMARY KEY,
        transfer_no          TEXT UNIQUE NOT NULL,
        shopify_transfer_id  TEXT,
        shopify_transfer_url TEXT,
        from_location        TEXT NOT NULL,
        to_location          TEXT NOT NULL,
        status               TEXT NOT NULL DEFAULT 'draft'
                              CHECK (status IN ('draft','ready_to_ship','in_transit','received','committed')),
        note                 TEXT,
        created_at           TIMESTAMPTZ DEFAULT NOW(),
        committed_at         TIMESTAMPTZ,
        updated_at           TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS transfer_items (
        id                SERIAL PRIMARY KEY,
        transfer_id       INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
        sku               TEXT,
        name              TEXT,
        quantity          INTEGER NOT NULL,
        received_quantity INTEGER,
        created_at        TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_transfer_items_transfer_id ON transfer_items (transfer_id)
    `);

    // Migration: Create Transfer page — reference name and tags are set once
    // at creation (Card 1, before Confirm) and sent straight through to
    // Shopify's inventoryTransferCreate mutation as referenceName/tags.
    // tags has no management UI yet (see server/routes/transfers.js); the
    // Create Transfer page currently offers a placeholder fixed tag list.
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS reference_name TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}'`).catch(() => {});

    // ── Migration: full 7-status Ongoing Transfer lifecycle (Buyer/Warehouse/
    // Manager) — see claude/TRANSFER_FEATURE_SPEC.md in the project's Claude
    // knowledge base for the complete narrated spec this implements. Replaces
    // the provisional 'draft/ready_to_ship/in_transit/received/committed'
    // status set with the real 7 statuses, and adds the columns each stage
    // of the flow needs to read/write.

    // 1. transfer_number_counter: T-A0001 letter-carry scheme (same family as
    // po_number_counter — see generatePoNumber in poInvoices.js), replacing
    // the old plain-numeric TR-000001 placeholder.
    await client.query(`ALTER TABLE transfer_number_counter ADD COLUMN IF NOT EXISTS last_letter TEXT NOT NULL DEFAULT 'A'`).catch(() => {});

    // 2. transfers: location IDs (needed to call Shopify inventory/shipment
    // mutations against a specific location — the original schema only kept
    // display names), the created InventoryShipment's id (a transfer's real
    // ship/receive lifecycle lives on this child object, not on the transfer
    // itself — see spec doc section 2), and which role's note is currently
    // stored (Note visibility differs by role — see spec doc section 0).
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS from_location_id TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS to_location_id TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS shopify_shipment_id TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS note_by TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS counted_at TIMESTAMPTZ`).catch(() => {});

    // Migration: Shopify's InventoryTransfer.name (e.g. "#T4866") is the
    // human-readable identifier shown in Shopify admin — distinct from
    // shopify_transfer_id (the GID used for mutations). Buyer pages display
    // this instead of the raw GID/URL (2026-09-08 fix).
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS shopify_transfer_name TEXT`).catch(() => {});

    // Remap any existing rows off the old placeholder status values before
    // swapping the CHECK constraint to the real 7 statuses, so the
    // constraint add below doesn't fail against pre-existing data.
    await client.query(`UPDATE transfers SET status = 'loading' WHERE status = 'draft'`).catch(() => {});
    await client.query(`UPDATE transfers SET status = 'good_to_go' WHERE status = 'ready_to_ship'`).catch(() => {});
    await client.query(`UPDATE transfers SET status = 'counted' WHERE status = 'received'`).catch(() => {});
    await client.query(`ALTER TABLE transfers ALTER COLUMN status SET DEFAULT 'loading'`).catch(() => {});
    await client.query(`ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_status_check`).catch(() => {});
    await client.query(`
      ALTER TABLE transfers ADD CONSTRAINT transfers_status_check
        CHECK (status IN ('loading','pending','good_to_go','in_transit','receiving','counted','not_counted','committed','archived'))
    `).catch(() => {});
    // 2026-10-01 fix: this constraint used to list only the first 7 statuses.
    // Once a transfer reached 'archived' / 'not_counted' (added 2026-09-15,
    // see 5a below) this ADD failed; the .catch() hid the error but left the
    // whole init transaction aborted, so the server could not start
    // ("current transaction is aborted"). It now allows the same 9 statuses
    // as 5a, so it always succeeds.

    // 3. transfer_items: the Shopify inventory item id (needed for every
    // per-item Shopify call — inventory adjust, shipment line items), the
    // Warehouse/Manager "Qty loaded" stepper+checkmark state (see spec doc
    // section 5), and the shipment line item id once a shipment exists (set
    // when the shipment is created at Good to go — see the Shipment-sync
    // design note in transfers.js).
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS inventory_item_id TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS qty_loaded INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS loaded_confirmed BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS shipment_line_item_id TEXT`).catch(() => {});
    // Manager's Receiving-side counting (spec doc section 6): counted_confirmed
    // tracks whether this line item has gone through the count modal yet —
    // received_quantity (pre-existing column) holds the actual counted value,
    // reused as-is since it already means exactly "what the to-location
    // actually received", which is also what the Buyer sees/edits at Counted.
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS counted_confirmed BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // 4. Transfer Settings' Tag pool (spec doc section 3, BuyerTransferSettings.js):
    // name uniqueness is case-insensitive, length <= 20 chars. Deleting a tag
    // here never touches any existing/published transfer — the pool is only
    // ever read as the candidate list Create Transfer's Tags picker shows.
    await client.query(`
      CREATE TABLE IF NOT EXISTS transfer_tag_pool (
        id         SERIAL PRIMARY KEY,
        tag        TEXT NOT NULL CHECK (char_length(tag) <= 20),
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_transfer_tag_pool_lower ON transfer_tag_pool (LOWER(tag))
    `);

    // ── Migration: 2026-09-15 七项改动（见 claude/TRANSFER_FEATURE_SPEC.md 第 11 节）

    // 5a. 状态机新增 'not_counted'（Warehouse 在 Receiving to HQ 场景里点
    // Submit Without Counting 时产生）和 'archived'（Commit 成功后的终态——
    // 一旦 commit 就立即 archived，不再有会停留展示的 'committed' 状态；
    // 'committed' 仍留在允许值里只是为了兼容，不会再被写入）。
    await client.query(`ALTER TABLE transfers DROP CONSTRAINT IF EXISTS transfers_status_check`).catch(() => {});
    await client.query(`
      ALTER TABLE transfers ADD CONSTRAINT transfers_status_check
        CHECK (status IN ('loading','pending','good_to_go','in_transit','receiving','counted','not_counted','committed','archived'))
    `).catch(() => {});

    // 5b. auto_committed：没有 qty issue 而被自动 commit+archive 时打上，
    // Buyer 在 Ongoing Transfer 页面勾选"显示 Archived"筛选后据此在列表上
    // 标出哪些是系统自动完成的，需要额外核验。
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS auto_committed BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // 5c. on_hold：Buyer 端 Hold/Release。持有期间其余角色（Warehouse/
    // Manager）所有会改变这个 transfer 状态的按钮一律禁用并提示。
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS on_hold BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // 5d. transfer_items.edit_state：Buyer 通过 Edit 模式改过 line item 之后，
    // 标记这一行是 'added' / 'removed' / 'qty_changed'，供所有角色的详情页
    // 做差异高亮。'removed' 的行仍保留在数据库里（只是不可交互、划线展示），
    // 直到这个 transfer 被 archived 时才真正硬删除；到那时其余行的
    // edit_state 也一并清空为 NULL（差异高亮只保持到 commit 为止）。
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS edit_state TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items DROP CONSTRAINT IF EXISTS transfer_items_edit_state_check`).catch(() => {});
    await client.query(`
      ALTER TABLE transfer_items ADD CONSTRAINT transfer_items_edit_state_check
        CHECK (edit_state IS NULL OR edit_state IN ('added','removed','qty_changed'))
    `).catch(() => {});

    // 5e. 〔顺带修复一个既存 bug，不是这七项改动的一部分〕2026-09-10 的
    // "Refresh qty 改成创建时查一次+点击才再查"那次改动（spec doc 第 9.1
    // 节）引入了 from_qty_snapshot/to_qty_snapshot 两列，server/routes/
    // transfers.js 里已经在读写它们了，但当时漏加进了这个 init.js 文件——
    // 也就是说这两列在实际数据库里从来没有被创建过，Create Transfer 提交
    // 或者点击 Refresh qty 只要真正跑到这两列就会直接报
    // "column does not exist" 的 SQL 错误。这里补上。
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS from_qty_snapshot INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS to_qty_snapshot INTEGER`).catch(() => {});

    // ────────────────────────────────────────────────────────────────────────────

    // BOX PO feature removed (2026-10-21, Hera): its tables are dropped here,
    // data included. (It used to be: Buyer creates, Warehouse counts/submits,
    // Buyer confirms; box_pos / box_po_items / box_po_number_counter.)
    await client.query('DROP TABLE IF EXISTS box_po_items');
    await client.query('DROP TABLE IF EXISTS box_pos');
    await client.query('DROP TABLE IF EXISTS box_po_number_counter');

    // ── Product Types — central table (2026-10-21, Hera) ──────────────────────
    // One list for the whole Hub. Filled by Purchasing → Settings → Product Types
    // → "Sync from Shopify" (and seeded automatically on the first read).
    //   enabled     false = hidden from every dropdown in the Hub
    //   in_shopify  false = the type no longer exists in Shopify (set by Sync,
    //               which also switches it off once; kept for old records)
    await client.query(`
      CREATE TABLE IF NOT EXISTS product_types (
        name TEXT PRIMARY KEY,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        in_shopify BOOLEAN NOT NULL DEFAULT TRUE,
        synced_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // One-time: K-BEAUTY no longer exists in Shopify (Hera 2026-10-21) — its
    // Stock Losses Settings rules are removed. Runs once (flag in app_settings).
    {
      const done = await client.query(`SELECT 1 FROM app_settings WHERE key = 'migr_remove_kbeauty_rules'`);
      if (done.rowCount === 0) {
        await client.query(`DELETE FROM stock_losses_settings WHERE UPPER(TRIM(type_value)) = 'K-BEAUTY'`);
        await client.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('migr_remove_kbeauty_rules', 'true'::jsonb, NOW()) ON CONFLICT (key) DO NOTHING`);
      }
    }

    // ────────────────────────────────────────────────────────────────────────────

    // Manager History (server/routes/managerHistory.js) — a frozen record of
    // manager actions (Weekly Inventory Count submit, PO Receiving submit,
    // Transfer received/sent) kept for 15 days per location so a manager can
    // look back at what they submitted after it leaves the live counting-
    // task/PO-receiving/transfer list. One shared table for all three kinds:
    // `kind` distinguishes them ('task' / 'po_invoice' / 'transfer_receiving'
    // / 'transfer_sending'), `summary` holds whatever fields that kind's
    // History list row needs, `detail` holds the full frozen snapshot the
    // history detail page renders. Deliberately decoupled from the live
    // tables it snapshots from — inserted once at the moment of the manager's
    // action and never updated afterward, so a later edit (e.g. a buyer
    // editing poh once a task is 'reviewing') or the live row's own eventual
    // deletion/retention pruning elsewhere can't change or remove a history
    // entry early. Pruned lazily (15-day cutoff checked on every list read,
    // same pattern as box_pos' 90-day retention above) rather than via a
    // scheduled job.
    await client.query(`
      CREATE TABLE IF NOT EXISTS manager_history (
        id         SERIAL PRIMARY KEY,
        kind       TEXT NOT NULL,
        location   TEXT NOT NULL,
        ref_no     TEXT,
        label      TEXT NOT NULL,
        summary    JSONB NOT NULL DEFAULT '{}',
        detail     JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_manager_history_lookup ON manager_history (kind, location, created_at DESC)
    `);

    // ─── Wig Demo ────────────────────────────────────────────────────────────────
    // One row per SKU currently set up as an in-store demo for a WIG product at a
    // location. Manager adds a row (POST /api/wig-demo) by scanning/searching a
    // WIG variant — the server moves 1 unit Available -> Unavailable in Shopify
    // (inventoryMoveQuantities, reason "promotion", on_hand untouched) and, if
    // another row already exists for the same shopify_product_id at the same
    // location, releases that old row's 1 unit back to Available (reason
    // "restock") and deletes it — a product has at most one demo per location at
    // any time. Buyer (and, as of this session, Manager too) can select rows and
    // "Cancel DEMO" (DELETE /api/wig-demo), which releases the unit back to
    // Available and removes the row, with no same-product check (manual override).
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_demos (
        id                  SERIAL PRIMARY KEY,
        location            TEXT NOT NULL,
        shopify_location_id TEXT NOT NULL,
        shopify_product_id  TEXT NOT NULL,
        shopify_variant_id  TEXT NOT NULL,
        inventory_item_id   TEXT NOT NULL,
        barcode             TEXT NOT NULL,
        name                TEXT,
        variant_name        TEXT,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_wig_demos_location ON wig_demos (location)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_wig_demos_location_product
      ON wig_demos (location, shopify_product_id)
    `);

    // Migration: persist wig_number on the row itself (2026-09-17, Hera —
    // Buyer/Manager list loads were taking 7-11s because every GET queried
    // Shopify live for every SKU's custom.wig_number metafield). Written at
    // creation time (POST / and POST /import) and refreshed live from
    // Shopify by the "Refresh Wig Number" button and by GET /export-pdf
    // (which still queries Shopify + updates this column before rendering,
    // since Hera wants the printed PDF to reflect the current value) — see
    // server/routes/wigDemo.js. GET /buyer and GET / now read this column
    // straight from the DB instead of calling attachWigNumbers(). Existing
    // rows predating this column start out with wig_number NULL/empty until
    // Refresh Wig Number is run once (Hera's chosen backfill approach).
    await client.query(`ALTER TABLE wig_demos ADD COLUMN IF NOT EXISTS wig_number TEXT`).catch(() => {});

    // Migration: sub_type on the row itself (2026-09-17, Hera — Manager's Wig
    // DEMO page groups demos into cards by product custom.sub_type, split
    // further by whether wig_number is "SOLDE"; see server/routes/wigDemo.js
    // for the full categorization rule and claude/DEMO_WIG_FEATURE_SPEC.md §32
    // for the design discussion). NULL means "never checked against Shopify
    // yet" (the state every pre-existing row starts in); '' (empty string)
    // means "checked, and Shopify's custom.sub_type was genuinely blank for
    // this product" — these are kept distinct on purpose, same convention as
    // wig_number's resolved/unresolved distinction, so a row Shopify has
    // already confirmed has no value isn't re-queried forever on every future
    // page load. Unlike wig_number, there's no separate manual backfill step
    // for this column: GET /api/wig-demo (Manager's own list) checks for any
    // NULL sub_type row on every load and resolves it right there before
    // responding (self-healing, one-time slow-down per location on first
    // load after this deploys, per Hera's explicit choice — see the spec).
    await client.query(`ALTER TABLE wig_demos ADD COLUMN IF NOT EXISTS sub_type TEXT`).catch(() => {});

    // Migration: wig_name and vendor on the row itself (2026-09-18, Hera —
    // the Name column shown everywhere (Buyer list, Manager list, Manager's
    // Add Demo modal, exported PDF) is now a computed value built from
    // custom.wig_name + the sub_type abbreviation, and a new Brand column
    // shows the Shopify product's vendor; see server/routes/wigDemo.js's
    // buildDisplayName()/subTypeAbbr() for the exact combination rule and
    // claude/DEMO_WIG_FEATURE_SPEC.md for the design discussion). Same NULL-
    // vs-'' convention as wig_number/sub_type above: NULL means "never
    // checked against Shopify yet", '' means "checked, Shopify genuinely has
    // no value". Written at creation time (POST / and POST /import) and
    // backfilled for pre-existing rows only by Buyer's "Refresh Wig Number"
    // button (Hera's explicit choice — unlike sub_type, Manager's own page
    // load does NOT self-heal these two; a row with no wig_name yet just
    // shows "-" in the Name column until Buyer runs Refresh).
    await client.query(`ALTER TABLE wig_demos ADD COLUMN IF NOT EXISTS wig_name TEXT`).catch(() => {});
    await client.query(`ALTER TABLE wig_demos ADD COLUMN IF NOT EXISTS vendor TEXT`).catch(() => {});

    // ── Import Products (buyer) + New products (online) — 2026-09-24 ──────────
    // See claude/IMPORT_PRODUCTS_FEATURE_SPEC.md.
    // new_arrival: products created by Import Products → Add new (POS only !=
    // true). status 'new' shows on Online → New products, 'finalized' on the
    // Finalized page; Publish deletes the row. cached = last Refresh snapshot.
    await client.query(`
      CREATE TABLE IF NOT EXISTS new_arrival (
        id SERIAL PRIMARY KEY,
        shopify_product_id TEXT UNIQUE NOT NULL,
        title TEXT,
        product_type TEXT,
        skus TEXT[] NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'new',
        finalized_at TIMESTAMPTZ,
        cached JSONB,
        refreshed_at TIMESTAMPTZ,
        refresh_error TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // One row per New Arrival tag to remove later (rows outlive new_arrival,
    // which is deleted at publish).
    await client.query(`
      CREATE TABLE IF NOT EXISTS new_arrival_tag_removals (
        id SERIAL PRIMARY KEY,
        shopify_product_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        remove_at TIMESTAMPTZ NOT NULL
      )
    `);
    // Online → New products → Settings → Groups.
    await client.query(`
      CREATE TABLE IF NOT EXISTS online_np_groups (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        product_types TEXT[] NOT NULL DEFAULT '{}',
        metafields JSONB NOT NULL DEFAULT '[]'
      )
    `);
    // Import Products → Settings → Categories (in-use categories per type).
    await client.query(`
      CREATE TABLE IF NOT EXISTS import_category_pool (
        product_type TEXT NOT NULL,
        category_id TEXT NOT NULL,
        name TEXT NOT NULL,
        full_name TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (product_type, category_id)
      )
    `);
    // Import Products → Settings → Sub types / Sub collections / Display
    // sections. PK (metafield, choice_value): one choice belongs to one type.
    await client.query(`
      CREATE TABLE IF NOT EXISTS import_metafield_assignments (
        metafield TEXT NOT NULL,
        choice_value TEXT NOT NULL,
        product_type TEXT NOT NULL,
        PRIMARY KEY (metafield, choice_value)
      )
    `);
    // Sub types Duplicate (2026-10-08, Hera): like Sub collections, one
    // sub type value may now sit under several Types (and an unassigned copy
    // may be kept, product_type NULL). The old "one value → one Type"
    // primary key is replaced by "never twice under the same Type". Existing
    // rows are kept as they are. id only keeps the copies in order.
    await client.query(`
      DO $$
      DECLARE c TEXT;
      BEGIN
        SELECT conname INTO c FROM pg_constraint
          WHERE conrelid = 'import_metafield_assignments'::regclass AND contype = 'p';
        IF c IS NOT NULL THEN
          EXECUTE format('ALTER TABLE import_metafield_assignments DROP CONSTRAINT %I', c);
        END IF;
      END $$
    `);
    await client.query('ALTER TABLE import_metafield_assignments ALTER COLUMN product_type DROP NOT NULL');
    await client.query('ALTER TABLE import_metafield_assignments ADD COLUMN IF NOT EXISTS id SERIAL');
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS import_metafield_assignments_type_key
        ON import_metafield_assignments (metafield, choice_value, product_type)
        WHERE product_type IS NOT NULL
    `);

    // Import Products → Settings → Sub collections (2026-09-25, Hera).
    // custom.sub_collection is a free-text metafield, so the values come from
    // a per-Type Sync of what ACTIVE products use. Each row is one value
    // under one Type; sub_type NULL = not assigned yet. The same value may
    // appear more than once (Duplicate button) so it can sit under several
    // sub types — but never twice under the same sub type (index below).
    await client.query(`
      CREATE TABLE IF NOT EXISTS import_sub_collection_values (
        id SERIAL PRIMARY KEY,
        product_type TEXT NOT NULL,
        value TEXT NOT NULL,
        sub_type TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS import_sub_collection_values_assigned_key
        ON import_sub_collection_values (product_type, LOWER(value), sub_type)
        WHERE sub_type IS NOT NULL
    `);
    // Store → New Arrival (2026-09-29, Hera). One row per product that
    // entered the list (POS only import, or Online Finalized). shelf_started_at
    // = first day a "shelf location" had Available > 0 (NULL = TBD).
    await client.query(`
      CREATE TABLE IF NOT EXISTS store_new_arrivals (
        id SERIAL PRIMARY KEY,
        shopify_product_id TEXT UNIQUE NOT NULL,
        source TEXT NOT NULL,
        entered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        shelf_started_at DATE
      )
    `);
    // Per store: first time the product had Available > 0 there. Once a row
    // exists the product stays under "Available in store" for that store.
    await client.query(`
      CREATE TABLE IF NOT EXISTS store_new_arrival_seen (
        arrival_id INTEGER NOT NULL REFERENCES store_new_arrivals(id) ON DELETE CASCADE,
        location TEXT NOT NULL,
        first_available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (arrival_id, location)
      )
    `);
    // SKU level (2026-10-07, Hera): one Store New Arrival row per variant, so
    // each SKU has its own Available / Incoming status and shelf date.
    // The old one-row-per-product rule (UNIQUE shopify_product_id) is dropped
    // and replaced by one row per variant. Rows from before this change have
    // no variant id; routes/storeNewArrivals.js splits each of them into one
    // row per variant the next time the list is read.
    await client.query('ALTER TABLE store_new_arrivals ADD COLUMN IF NOT EXISTS shopify_variant_id TEXT');
    await client.query('ALTER TABLE store_new_arrivals DROP CONSTRAINT IF EXISTS store_new_arrivals_shopify_product_id_key');
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS store_new_arrivals_variant_uq ON store_new_arrivals (shopify_variant_id)');
    // Online → New products (2026-10-07): when new variants are added to an
    // existing product, the row only covers those SKUs (NULL = all variants).
    await client.query('ALTER TABLE new_arrival ADD COLUMN IF NOT EXISTS variant_ids TEXT[]');
    // Link from Import Products (2026-10-15, Hera): shown as "Click" in
    // Online → New products; the row (and the link) goes away on Finalize.
    await client.query('ALTER TABLE new_arrival ADD COLUMN IF NOT EXISTS link TEXT');

    // ── Price Change (2026-10-08, Hera) ───────────────────────────────────
    // These four tables were created by hand when Price Change was first
    // built; the CREATE statements below only run on a fresh database.
    await client.query(`
      CREATE TABLE IF NOT EXISTS price_change_counter (
        id INTEGER PRIMARY KEY,
        last_number INTEGER NOT NULL DEFAULT 0
      )
    `);
    // (no ON CONFLICT: the hand-made table may not have a unique id)
    await client.query('INSERT INTO price_change_counter (id, last_number) SELECT 1, 0 WHERE NOT EXISTS (SELECT 1 FROM price_change_counter WHERE id = 1)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS price_change_tasks (
        id SERIAL PRIMARY KEY,
        task_no TEXT NOT NULL,
        note TEXT,
        locations TEXT[] NOT NULL DEFAULT '{}',
        label_type TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS price_change_items (
        id SERIAL PRIMARY KEY,
        task_id INTEGER REFERENCES price_change_tasks(id) ON DELETE CASCADE,
        sku TEXT,
        name TEXT,
        price TEXT,
        barcode TEXT,
        compare_at_price TEXT
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS price_change_location_status (
        id SERIAL PRIMARY KEY,
        task_id INTEGER REFERENCES price_change_tasks(id) ON DELETE CASCADE,
        location TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        printed_at TIMESTAMPTZ,
        auto_delete_at TIMESTAMPTZ
      )
    `);
    // Scheduling / reverse / task type (status now also: scheduled, applying,
    // applied, failed — see server/services/priceChange.js).
    for (const col of [
      'task_type TEXT', 'product_types TEXT[]', 'scheduled_at TIMESTAMPTZ', 'applied_at TIMESTAMPTZ',
      'publish_at TIMESTAMPTZ', 'published_at TIMESTAMPTZ', 'archived_at TIMESTAMPTZ',
      'reverse_at TIMESTAMPTZ', 'reverse_task_type TEXT', 'reverse_of INTEGER', 'reverse_task_id INTEGER', 'error TEXT',
    ]) await client.query(`ALTER TABLE price_change_tasks ADD COLUMN IF NOT EXISTS ${col}`);
    for (const col of [
      'variant_id TEXT', 'product_id TEXT', 'product_type TEXT', 'csv_price TEXT',
      'old_price TEXT', 'old_compare_at TEXT', 'old_discontinued TEXT', 'set_discontinued BOOLEAN',
      'new_price TEXT', 'new_compare_at TEXT', 'apply_status TEXT', 'apply_note TEXT',
      'applied_at TIMESTAMPTZ', 'source_item_id INTEGER',
      // Discontinued also marks custom.name with "@" (2026-10-09, Hera).
      'old_name TEXT', 'new_name TEXT',
      // WIG: stores print one label per product (2026-10-14, Hera). Set when
      // the task is published; TRUE = price changed, but not on the store
      // label list. NULL/FALSE for everything published before that.
      'store_hidden BOOLEAN',
      // WIG + Discontinued: CSV "Wig Number" → product metafield
      // custom.wig_number, written when the task runs (2026-10-15, Hera).
      'wig_number TEXT',
      // Regular: CSV supplier_a/b/c_cost → variant metafields
      // custom.supplier_X_cost, written when the task runs (2026-11-09, Hera).
      // { a: '12.5', c: '3' } — only the non-empty cells.
      'supplier_costs JSONB',
    ]) await client.query(`ALTER TABLE price_change_items ADD COLUMN IF NOT EXISTS ${col}`);
    // Stores mark the WIG part of a task Done separately ('main' / 'wig').
    await client.query("ALTER TABLE price_change_location_status ADD COLUMN IF NOT EXISTS part TEXT NOT NULL DEFAULT 'main'");
    // Reverse tasks now carry the original task's note (2026-10-09, Hera).
    // Reverse tasks made before that have no note: copy it over when empty.
    await client.query(`
      UPDATE price_change_tasks r SET note = o.note
      FROM price_change_tasks o
      WHERE r.reverse_of = o.id AND (r.note IS NULL OR r.note = '') AND o.note IS NOT NULL AND o.note <> ''
    `);

    // Display section and Sub collection are no longer assigned through
    // import_metafield_assignments (Hera 2026-09-25: Display section uses the
    // metafield's own choices; Sub collection moved to the table above).
    // Old rows for those two are cleared; Sub type rows are untouched.
    await client.query(
      "DELETE FROM import_metafield_assignments WHERE metafield IN ('display_section', 'sub_collection')"
    );

    // ── Restock tasks (2026-09-24, Hera) ──────────────────────────────────
    // Restock used to be one shared list per location; now each list is a
    // task (name + optional creator) so two managers at the same location
    // can keep separate lists. restock_plans rows belong to a task, and the
    // same barcode may appear in several tasks — so the old one-row-per
    // (barcode, location) uniqueness is replaced by (task_id, barcode).
    await client.query(`
      CREATE TABLE IF NOT EXISTS restock_tasks (
        id SERIAL PRIMARY KEY,
        location TEXT NOT NULL,
        name TEXT NOT NULL,
        creator TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // restock_plans itself predates init.js (created by hand); this CREATE is
    // a no-op on the live database and only matters for a fresh one.
    await client.query(`
      CREATE TABLE IF NOT EXISTS restock_plans (
        id SERIAL PRIMARY KEY,
        barcode TEXT NOT NULL,
        name TEXT,
        location TEXT NOT NULL,
        shopify_location_id TEXT,
        soh INTEGER,
        restock_qty INTEGER,
        product_type TEXT,
        is_done BOOLEAN NOT NULL DEFAULT FALSE,
        expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE restock_plans ADD COLUMN IF NOT EXISTS task_id INTEGER`);
    // Drop the old unique (barcode, location) rule — constraint or bare
    // unique index, whatever its name — but keep the new task-based index.
    await client.query(`
      DO $$
      DECLARE r record;
      BEGIN
        FOR r IN
          SELECT con.conname FROM pg_constraint con
          JOIN pg_class c ON c.oid = con.conrelid
          WHERE c.relname = 'restock_plans' AND con.contype = 'u'
        LOOP
          EXECUTE format('ALTER TABLE restock_plans DROP CONSTRAINT %I', r.conname);
        END LOOP;
        FOR r IN
          SELECT i.relname FROM pg_index x
          JOIN pg_class i ON i.oid = x.indexrelid
          JOIN pg_class t ON t.oid = x.indrelid
          WHERE t.relname = 'restock_plans' AND x.indisunique AND NOT x.indisprimary
            AND i.relname <> 'restock_plans_task_barcode_key'
        LOOP
          EXECUTE format('DROP INDEX IF EXISTS %I', r.relname);
        END LOOP;
      END $$;
    `);
    // One-time move of the existing per-location lists into a task named
    // "existing task" (creator left empty) — Hera 2026-09-24. Only rows that
    // have no task yet are touched, so this is a no-op after the first boot.
    await client.query(`
      DO $$
      DECLARE loc TEXT; tid INTEGER;
      BEGIN
        FOR loc IN SELECT DISTINCT location FROM restock_plans WHERE task_id IS NULL LOOP
          INSERT INTO restock_tasks (location, name, creator) VALUES (loc, 'existing task', NULL) RETURNING id INTO tid;
          UPDATE restock_plans SET task_id = tid WHERE task_id IS NULL AND location = loc;
        END LOOP;
      END $$;
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS restock_plans_task_barcode_key ON restock_plans (task_id, barcode)`);

    // ── Online › Swatch (2026-10-01, Hera) ────────────────────────────────
    // Spec: claude/SWATCH_FEATURE_SPEC.md §8. Library name = a Shopify vendor
    // name exactly (case included); other vendors may link to the same library.
    await client.query(`
      CREATE TABLE IF NOT EXISTS swatch_libraries (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        prefix TEXT NOT NULL UNIQUE,
        vendors TEXT[] NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // One row per file uploaded to Shopify Files. filename = the name Shopify
    // actually gave the file (used by Liquid's file_url); original_name = the
    // local file name as uploaded (kept in full, never abbreviated).
    await client.query(`
      CREATE TABLE IF NOT EXISTS swatch_images (
        id SERIAL PRIMARY KEY,
        library_id INTEGER NOT NULL REFERENCES swatch_libraries(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        shopify_file_id TEXT,
        filename TEXT,
        url TEXT,
        alt TEXT,
        width INTEGER,
        height INTEGER,
        position TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Colour code -> image (many codes may point to one image; one image per
    // code inside a library). Only these rows reach the storefront.
    await client.query(`
      CREATE TABLE IF NOT EXISTS swatch_codes (
        id SERIAL PRIMARY KEY,
        library_id INTEGER NOT NULL REFERENCES swatch_libraries(id) ON DELETE CASCADE,
        code TEXT NOT NULL,
        code_key TEXT NOT NULL,
        image_id INTEGER NOT NULL REFERENCES swatch_images(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (library_id, code_key)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS swatch_ignored_codes (
        library_id INTEGER NOT NULL REFERENCES swatch_libraries(id) ON DELETE CASCADE,
        code_key TEXT NOT NULL,
        code TEXT NOT NULL,
        reason TEXT,
        ignored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (library_id, code_key)
      )
    `);
    // Last product scan (§5.4): one row per vendor + colour code in use.
    // products = [{id, title}]; hidden = every variant with this code is sold
    // out AND custom.discontinued (§6.2.1); suggest_ignore = every SKU is
    // discontinued, has no stock at the check location and total < minimum.
    await client.query(`
      CREATE TABLE IF NOT EXISTS swatch_scan_codes (
        vendor TEXT NOT NULL,
        code TEXT NOT NULL,
        code_key TEXT NOT NULL,
        products JSONB NOT NULL DEFAULT '[]',
        variant_count INTEGER NOT NULL DEFAULT 0,
        hidden BOOLEAN NOT NULL DEFAULT FALSE,
        suggest_ignore BOOLEAN NOT NULL DEFAULT FALSE,
        PRIMARY KEY (vendor, code_key)
      )
    `);
    // Product types the code was seen in (filter of the management list).
    await client.query(`ALTER TABLE swatch_scan_codes ADD COLUMN IF NOT EXISTS product_types TEXT[] NOT NULL DEFAULT '{}'`);
    // Stored best candidate file per code (services/swatchCandidates.js), so
    // the management list is a plain database read.
    await client.query(`ALTER TABLE swatch_scan_codes ADD COLUMN IF NOT EXISTS candidate_image_id INTEGER`);
    await client.query(`ALTER TABLE swatch_scan_codes ADD COLUMN IF NOT EXISTS candidate_kind TEXT`);
    await client.query(`ALTER TABLE swatch_scan_codes ADD COLUMN IF NOT EXISTS candidate_cost INTEGER`);

    // ── Online › Dashboard (2026-10-01, Hera) — claude/ONLINE_DASHBOARD_SPEC.md
    // type: regular | temp; priority (temp only): normal | urgent.
    // done_cycle = the day (07:00 Montreal -> next 07:00) the task was ticked.
    await client.query(`
      CREATE TABLE IF NOT EXISTS online_tasks (
        id SERIAL PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('regular', 'temp')),
        priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent')),
        name TEXT NOT NULL,
        link TEXT,
        description TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        done_cycle DATE,
        done_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Tasks sent by Hera Fulfiller (2026-12-08, Hera — claude/FULFILLER_ONLINE_TASK.md):
    // source = 'fulfiller', source_ref = Fulfiller's own id, so a retried
    // call never creates the same task twice.
    await client.query(`ALTER TABLE online_tasks ADD COLUMN IF NOT EXISTS source TEXT`);
    await client.query(`ALTER TABLE online_tasks ADD COLUMN IF NOT EXISTS source_ref TEXT`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_online_tasks_source_ref ON online_tasks (source, source_ref) WHERE source_ref IS NOT NULL`);
    // One row per working day, written at 23:00 Montreal: items = tasks not
    // done that day [{ name, urgent }] (empty = all done).
    await client.query(`
      CREATE TABLE IF NOT EXISTS online_task_history (
        day DATE PRIMARY KEY,
        items JSONB NOT NULL DEFAULT '[]',
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // ── Purchasing user groups (2026-10-09, Hera) — claude/USER_GROUPS_FEATURE.md
    // user_groups: Settings → User Group. `types` = the product types this
    // group works with; one type belongs to at most one group (enforced by
    // PUT /api/user-groups, case-insensitive). A type in NO group is visible
    // to every group.
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_groups (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        types TEXT[] NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_user_groups_name_lower ON user_groups (LOWER(name))`);
    // account_groups: the group each Shopify staff account picked on entering
    // Purchasing. choice = 'ALL' or a user_groups.id as text. Rows pointing to
    // a deleted group are removed when the group is deleted.
    await client.query(`
      CREATE TABLE IF NOT EXISTS account_groups (
        account_id TEXT PRIMARY KEY,
        choice TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // transfer_tag_types: Transfer Settings → Tag of Types. Which product types
    // a Transfer tag stands for, so Transfers follow the same user-group rules
    // as everything else. Every tag here also lives in transfer_tag_pool
    // (and cannot be deleted from the pool while it is here).
    await client.query(`
      CREATE TABLE IF NOT EXISTS transfer_tag_types (
        id SERIAL PRIMARY KEY,
        tag TEXT NOT NULL,
        types TEXT[] NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_transfer_tag_types_lower ON transfer_tag_types (LOWER(tag))`);

    // ── Online › Publication (2026-10-15, Hera) — claude/PUBLICATION_FEATURE_SPEC.md
    // publication_channel_groups: Channel Groups card. publication_ids = Shopify
    // Publication gids; one channel may sit in several groups.
    await client.query(`
      CREATE TABLE IF NOT EXISTS publication_channel_groups (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        publication_ids TEXT[] NOT NULL DEFAULT '{}',
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // publication_scans / publication_scan_items: the Publishing scan (a
    // background job). Only the latest scan's items are kept.
    await client.query(`
      CREATE TABLE IF NOT EXISTS publication_scans (
        id SERIAL PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'running',
        params JSONB NOT NULL DEFAULT '{}',
        objects INTEGER NOT NULL DEFAULT 0,
        matched INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS publication_scan_items (
        id SERIAL PRIMARY KEY,
        scan_id INTEGER NOT NULL REFERENCES publication_scans(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL,
        variant_id TEXT NOT NULL,
        is_default_variant BOOLEAN NOT NULL DEFAULT FALSE,
        title TEXT,
        variant_name TEXT,
        vendor TEXT,
        pos_only TEXT,
        fulfillment_qty INTEGER,
        total_qty INTEGER,
        publication_ids TEXT[] NOT NULL DEFAULT '{}'
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_publication_scan_items_scan ON publication_scan_items (scan_id, id)`);


    // ── Warehouse Scheduler + Receive Shipments (2026-10-21, Hera) —
    // claude/SCHEDULER_FEATURE_SPEC.md in the project knowledge base.
    //
    // Go-live cutoff: only POs / Transfers created AFTER this moment enter
    // the Warehouse pages (Hera 2026-10-21: "只放上线后新建的"). Written once
    // on the first boot after deploy (DO NOTHING afterwards), so it never moves.
    await client.query(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ('wh_schedule_go_live', to_jsonb(NOW()), NOW())
      ON CONFLICT (key) DO NOTHING
    `);
    // Warehouse Settings → Custom Task → Task Types. Initial list: ["Supply"].
    // An empty list is allowed (Hera).
    await client.query(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ('wh_task_types', '["Supply"]'::jsonb, NOW())
      ON CONFLICT (key) DO NOTHING
    `);
    // Version number of the saved schedule, bumped on every Schedule Save —
    // a Save sent from an older copy of the page is refused (409) instead of
    // silently overwriting someone else's changes.
    await client.query(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ('wh_schedule_version', '0'::jsonb, NOW())
      ON CONFLICT (key) DO NOTHING
    `);

    // po_invoices — Warehouse side of a PO:
    //   wh_received_at   when WH marked it Received in Receive Shipments
    //                    (it then leaves that page and becomes a Scheduler task)
    //   wh_removed_at    when WH deleted it from Receive Shipments (WH never
    //                    sees it again; the PO itself is untouched for BY/MA)
    //   pb_qty_wh_set    TRUE once WH entered a PB qty in the Received modal
    //   pb_qty_received  the value WH entered ("8 P" / "3 B", or NULL = none).
    //                    BY's own value stays in pb_qty as the reference.
    //                    Effective PB = pb_qty_wh_set ? pb_qty_received : pb_qty
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS wh_received_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS wh_removed_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS pb_qty_wh_set BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS pb_qty_received TEXT`).catch(() => {});
    // wh_synced_at (2026-10-21): set by Schedule › "Sync Tasks" — a PO created
    // before go-live (or deleted by WH earlier) that Sync put (back) into
    // Receive Shipments. Such a PO is listed even though it is older than go-live.
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS wh_synced_at TIMESTAMPTZ`).catch(() => {});

    // wh_tasks — one row per card on the Schedule page.
    //   kind 'po'       a received PO (po_invoice_id). A split creates more
    //                   'po' rows with parent_task_id → the task it was split
    //                   from. split_no = the "-1"/"-2"… suffix (NULL = never
    //                   split); split_counter (root row only) = last number used.
    //   kind 'transfer' one row per transfer (transfer_id), created lazily
    //                   when the Schedule page loads.
    //   kind 'custom'   created by WH (custom_type / custom_title / custom_note,
    //                   to_location; always from HQ).
    //   removed_at      WH deleted the card (PO / transfer rows are kept so the
    //                   task is never re-created; custom / split rows are
    //                   deleted for real).
    //   sched_date / sched_half ('AM'|'PM') / sched_pos — where it sits on the
    //                   calendar (all NULL = Unscheduled).
    // BY deleting / cancelling the PO or Transfer deletes the row (CASCADE).
    await client.query(`
      CREATE TABLE IF NOT EXISTS wh_tasks (
        id             SERIAL PRIMARY KEY,
        kind           TEXT NOT NULL CHECK (kind IN ('po','transfer','custom')),
        po_invoice_id  INTEGER REFERENCES po_invoices(id) ON DELETE CASCADE,
        transfer_id    INTEGER REFERENCES transfers(id) ON DELETE CASCADE,
        parent_task_id INTEGER REFERENCES wh_tasks(id) ON DELETE CASCADE,
        split_no       INTEGER,
        split_counter  INTEGER NOT NULL DEFAULT 0,
        pb_count       INTEGER,
        pb_unit        TEXT,
        custom_type    TEXT,
        custom_title   TEXT,
        custom_note    TEXT,
        to_location    TEXT,
        removed_at     TIMESTAMPTZ,
        sched_date     DATE,
        sched_half     TEXT CHECK (sched_half IN ('AM','PM')),
        sched_pos      INTEGER,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // leg (2026-10-21, Hera): a store → store transfer is TWO cards — 'pickup'
    // (WH collects at the from location) and 'deliver' (to the to location),
    // each scheduled on its own (delivery may not be earlier than pickup).
    // Every other transfer is one card (leg NULL).
    await client.query(`ALTER TABLE wh_tasks ADD COLUMN IF NOT EXISTS leg TEXT`).catch(() => {});
    await client.query(`DROP INDEX IF EXISTS idx_wh_tasks_transfer`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_wh_tasks_transfer_leg ON wh_tasks (transfer_id, (COALESCE(leg, ''))) WHERE kind = 'transfer'`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_wh_tasks_po_root ON wh_tasks (po_invoice_id) WHERE kind = 'po' AND parent_task_id IS NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wh_tasks_sched ON wh_tasks (sched_date, sched_half, sched_pos)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_wh_tasks_parent ON wh_tasks (parent_task_id)`);
    // tracked_back (2026-10-21): the task was added to a locked day — a past
    // day ("Past 7 days" view) or today after Go! — to record work that was
    // done but never scheduled. Only such tasks can be taken off a locked day.
    await client.query(`ALTER TABLE wh_tasks ADD COLUMN IF NOT EXISTS tracked_back BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
    // wh_go_days: days on which WH pressed Go! (trucks left). That day's
    // schedule is locked from then on; results = the Mark as In Transit outcome.
    await client.query(`
      CREATE TABLE IF NOT EXISTS wh_go_days (
        day     DATE PRIMARY KEY,
        gone_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        results JSONB
      )
    `);

    // ─── Store line-item notes (2026-10-22, Hera) ───────────────────────────
    // While counting (PO Receiving, Transfer receiving, Weekly Inventory
    // Count) the store — and WH when receiving at HQ — can leave ONE note per
    // line item (count modal › Note). Shown to Purchasing as a blue (i) next
    // to the store's count, with the text on hover. Empty = no note.
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS line_note TEXT`).catch(() => {});
    await client.query(`ALTER TABLE po_invoice_items ADD COLUMN IF NOT EXISTS line_note_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS line_note TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS line_note_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS line_note TEXT`).catch(() => {});
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS line_note_at TIMESTAMPTZ`).catch(() => {});
    // Weekly Count: WIG items (2026-10-29, Hera) — product type / product
    // custom.wig_number, looked up once per item when a task with the Wig
    // type is opened (routes/tasks.js attachTaskWigNumbers).
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS is_wig BOOLEAN`).catch(() => {});
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS wig_number TEXT`).catch(() => {});
    await client.query(`ALTER TABLE task_items ADD COLUMN IF NOT EXISTS wig_checked BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});

    // Store › Weekly Inventory Count › History (2026-10-22, Hera): the label
    // "Committed by buyer" is now just "Committed" (routes/tasks.js
    // HISTORY_LABELS); existing rows renamed once (idempotent).
    await client.query(`UPDATE manager_history SET label = 'Committed' WHERE kind = 'task' AND label = 'Committed by buyer'`).catch(() => {});

    // Location colours (2026-10-22, Hera — Warehouse › Settings › Location
    // Color): { "MTL01": "#E32A69", ... } — the location pills on the
    // Warehouse pages use these; a location without a colour is light grey.
    await client.query(`INSERT INTO app_settings (key, value) VALUES ('wh_location_colors', '{}'::jsonb) ON CONFLICT (key) DO NOTHING`).catch(() => {});

    // Ship to HQ (2026-10-22, Hera — Purchasing › Settings › Ship to HQ):
    // FALSE = this PO goes straight to the store, so it never enters WH ›
    // Receive Shipments. NULL / TRUE = normal. Decided once, when the PO is
    // created (switch in Create New Purchase Order › Card 1, default from the
    // matching rule in app_settings 'po_hq_ship_rules').
    await client.query(`ALTER TABLE po_invoices ADD COLUMN IF NOT EXISTS wh_ship_to_hq BOOLEAN`).catch(() => {});
    await client.query(`INSERT INTO app_settings (key, value) VALUES ('po_hq_ship_rules', '[]'::jsonb) ON CONFLICT (key) DO NOTHING`).catch(() => {});

    // Store › PO Receiving › History (2026-10-22, Hera): a submitted PO shows
    // "Committed" (green) once Purchasing committed it. New commits / undos
    // update the label in poInvoices.js; this one-time catch-up fixes the
    // rows written before (idempotent — only 'Submitted' rows of POs that
    // are committed now).
    await client.query(`
      UPDATE manager_history h SET label = 'Committed'
       WHERE h.kind = 'po_invoice' AND h.label = 'Submitted'
         AND (h.detail->>'invoice_id') ~ '^[0-9]+$'
         AND EXISTS (SELECT 1 FROM po_invoices i
                      WHERE i.id = (h.detail->>'invoice_id')::int AND i.status IN ('committed', 'archived'))
    `).catch(e => console.error('manager_history Committed catch-up failed:', e.message));

    // Warehouse user groups (2026-10-23, Hera): the groups themselves are
    // app_settings 'wh_user_groups' = [{ id, name, tabs: [...] }] (max 3);
    // this table remembers which group each Shopify staff account picked.
    await client.query(`
      CREATE TABLE IF NOT EXISTS wh_account_groups (
        account_id TEXT PRIMARY KEY,
        group_id INTEGER NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`INSERT INTO app_settings (key, value) VALUES ('wh_user_groups', '[]'::jsonb) ON CONFLICT (key) DO NOTHING`).catch(() => {});

    // Custom task From (2026-10-23, Hera; NULL = HQ) and the Delivery tab's
    // Delivered / Picked up marks per card.
    await client.query(`ALTER TABLE wh_tasks ADD COLUMN IF NOT EXISTS from_location TEXT`).catch(() => {});
    await client.query(`ALTER TABLE wh_tasks ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE wh_tasks ADD COLUMN IF NOT EXISTS picked_at TIMESTAMPTZ`).catch(() => {});
    // Go! more than once a day (2026-10-23, Hera): gone_at = this card went
    // out with a Go! (it can't be moved / removed any more); sched_set_at =
    // when the card was last put on its day / half-day (Delivery uses it to
    // start a new stop for a card added after its store was already done).
    await client.query(`ALTER TABLE wh_tasks ADD COLUMN IF NOT EXISTS gone_at TIMESTAMPTZ`).catch(() => {});
    await client.query(`ALTER TABLE wh_tasks ADD COLUMN IF NOT EXISTS sched_set_at TIMESTAMPTZ`).catch(() => {});
    // one-time: cards already on a day that had Go! count as gone
    await client.query(`
      UPDATE wh_tasks w SET gone_at = g.gone_at
        FROM wh_go_days g
       WHERE w.gone_at IS NULL AND w.sched_date = g.day AND w.removed_at IS NULL
    `).catch(e => console.error('wh_tasks gone_at catch-up failed:', e.message));

    // ── Online (Fulfiller) transfers (2026-10-23, Hera) —
    // claude/FULFILLER_ONLINE_TRANSFER_SPEC.md. Fulfiller (Hera's other app)
    // creates a store → store transfer in Shopify and hands it to Hub; Hub
    // shows it to the from-store, schedules ONE pickup on WH › Delivery and
    // takes it to In Transit.
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS source TEXT`).catch(() => {}); // NULL/'hub' | 'fulfiller'
    await client.query(`ALTER TABLE transfers ADD COLUMN IF NOT EXISTS fulfiller_ref TEXT`).catch(() => {});
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_transfers_shopify_transfer_id ON transfers (shopify_transfer_id) WHERE shopify_transfer_id IS NOT NULL`)
      .catch(e => console.error('idx_transfers_shopify_transfer_id not created (duplicate Shopify transfer ids?):', e.message));
    // product info kept at import (Online pages show image / type / variant)
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS requested_qty INTEGER`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS variant_id TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS product_id TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS product_title TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS variant_title TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS product_type TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS image_url TEXT`).catch(() => {});
    await client.query(`ALTER TABLE transfer_items ADD COLUMN IF NOT EXISTS wig_no TEXT`).catch(() => {});
    // which order each requested unit is for (sent by Fulfiller)
    await client.query(`
      CREATE TABLE IF NOT EXISTS transfer_item_orders (
        id               SERIAL PRIMARY KEY,
        transfer_id      INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
        transfer_item_id INTEGER NOT NULL REFERENCES transfer_items(id) ON DELETE CASCADE,
        order_id         TEXT,
        order_name       TEXT,
        quantity         INTEGER NOT NULL
      )
    `);
    // the ONE pickup on WH › Delivery: anchored to a stop (day, half-day,
    // store, nth stop of that store in that half-day) — not to the Schedule
    // (it is never shown there and a Schedule save doesn't touch it)
    await client.query(`
      CREATE TABLE IF NOT EXISTS wh_online_pickups (
        transfer_id       INTEGER PRIMARY KEY REFERENCES transfers(id) ON DELETE CASCADE,
        pickup_date       DATE,
        half              TEXT,
        location          TEXT,
        occurrence        INTEGER NOT NULL DEFAULT 1,
        placed_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        picked_at         TIMESTAMPTZ,
        needs_reassign_at TIMESTAMPTZ,
        reassign_reason   TEXT
      )
    `);
    // messages Hub sends to Fulfiller (webhook, retried until delivered)
    await client.query(`
      CREATE TABLE IF NOT EXISTS integration_outbox (
        id              SERIAL PRIMARY KEY,
        event           TEXT NOT NULL,
        payload         JSONB NOT NULL,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        attempts        INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        delivered_at    TIMESTAMPTZ,
        last_error      TEXT
      )
    `);

    // ── Online › Wig Try-on (2026-11-04, Hera) — claude/WIG_TRYON_FEATURE_SPEC.md
    // Selfies and generated images are NEVER stored (memory only, see
    // services/wigTryonJobs.js). These tables hold prompts, events and counters.
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_prompts (
        version    INTEGER PRIMARY KEY,
        template   TEXT NOT NULL,
        note       TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // One row per funnel step / generation / block. source: storefront | admin_test.
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_events (
        id             SERIAL PRIMARY KEY,
        source         TEXT NOT NULL DEFAULT 'storefront',
        event_type     TEXT NOT NULL,
        session_id     TEXT,
        customer_id    TEXT,
        ip_hash        TEXT,
        product_id     TEXT,
        product_title  TEXT,
        vendor         TEXT,
        color_name     TEXT,
        prompt_version INTEGER,
        model          TEXT,
        duration_ms    INTEGER,
        input_tokens   INTEGER,
        output_tokens  INTEGER,
        error_reason   TEXT,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // detail = the selfie check's short note (2026-11-04, selfie check added).
    await client.query(`ALTER TABLE wig_tryon_events ADD COLUMN IF NOT EXISTS detail TEXT`);
    await client.query(`CREATE INDEX IF NOT EXISTS wig_tryon_events_created_idx ON wig_tryon_events (created_at)`);
    await client.query(`CREATE INDEX IF NOT EXISTS wig_tryon_events_type_idx ON wig_tryon_events (event_type, created_at)`);
    // Daily counters (date = America/Toronto). Split per dimension so every
    // primary key column is NOT NULL (spec §9 note).
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_usage_customer (
        usage_date  DATE NOT NULL,
        customer_id TEXT NOT NULL,
        count       INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (usage_date, customer_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_usage_ip (
        usage_date DATE NOT NULL,
        ip_hash    TEXT NOT NULL,
        count      INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (usage_date, ip_hash)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_usage_global (
        usage_date    DATE PRIMARY KEY,
        count         INTEGER NOT NULL DEFAULT 0,
        alert_sent_at TIMESTAMPTZ
      )
    `);

    // Wig Try-on first-visit tip seen by a logged-in customer (2026-11-05, Hera):
    // logged-in customers are remembered per account here; guests per browser (localStorage).
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_tip_seen (
        customer_id TEXT PRIMARY KEY,
        seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // "Time of the current status" columns + triggers (2026-11-09, Hera) —
    // see database/statusTimes.js.
    await require('./statusTimes').ensureStatusTimes(client);

    // Store Supply tables (2026-11-09, Hera) — see database/storeSupplySchema.js.
    await require('./storeSupplySchema').ensureStoreSupplyTables(client);
    await require('./onlineBoxesSchema').ensureOnlineBoxesColumns(client); // Fulfiller Online Boxes, 2026-11-10

    // Transfer History rows keep tags / source (2026-11-09) — see database/historyTransferSnapshot.js.
    await require('./historyTransferSnapshot').backfillHistoryTransferSnapshot(client);

    // Operation › Cash Payments tables (2026-11-19, Hera) — see database/cashPaymentsSchema.js.
    await require('./cashPaymentsSchema').ensureCashPaymentsTables(client);

    // Purchasing › GMROI tables (2026-12-07, Hera) — see database/gmroiSchema.js.
    await require('./gmroiSchema').ensureGmroiTables(client);

    // Operation › Labor Efficiency tables (2026-12-18, Hera) — see database/laborSchema.js.
    await require('./laborSchema').ensureLaborTables(client);

    // ── Wig Try-on › Sale report (2026-11-23, Hera): orders (all channels) of customers
    // who tried a wig, synced from Shopify by jobs/wigTryonSalesScheduler.js. Only the
    // try-on customers' orders are stored; used to see if a try-on led to a purchase.
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_customers (
        customer_id   TEXT PRIMARY KEY,
        display_name  TEXT,
        synced_from   TIMESTAMPTZ,
        synced_until  TIMESTAMPTZ,
        synced_at     TIMESTAMPTZ
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_orders (
        order_id      TEXT PRIMARY KEY,
        order_name    TEXT,
        customer_id   TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL,
        cancelled_at  TIMESTAMPTZ,
        is_pos        BOOLEAN NOT NULL DEFAULT FALSE,
        source_name   TEXT,
        location_name TEXT
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS wig_tryon_orders_cust_idx ON wig_tryon_orders (customer_id, created_at)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS wig_tryon_order_lines (
        order_id      TEXT NOT NULL REFERENCES wig_tryon_orders(order_id) ON DELETE CASCADE,
        line_id       TEXT NOT NULL,
        product_id    TEXT,
        product_title TEXT,
        product_type  TEXT,
        variant_title TEXT,
        options       JSONB,
        quantity      INTEGER,
        current_qty   INTEGER,
        amount        NUMERIC,
        PRIMARY KEY (order_id, line_id)
      )
    `);

    await client.query('COMMIT');
    console.log('✓ Database initialized successfully');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('Database initialization error:', e);
    throw e;
  } finally {
    client.release();
  }
};

module.exports = { pool, initDatabase };