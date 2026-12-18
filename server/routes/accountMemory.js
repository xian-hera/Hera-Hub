// Per-account memory (2026-09-29, Hera) — mounted at /api/account-memory.
//
// Remembers, per Shopify staff account (see server/accountAuth.js):
//   1. PIN sections (buyer_pin / crm_pin / online_pin): entered the correct
//      PIN → no PIN again for 30 days on ANY device logged into that account.
//   2. Store (manager) location: confirmed once → remembered forever, until
//      the account confirms a different one (overwrite).
//
// Every response carries `identified`. identified: false means the request
// had no valid session token (App Bridge not loaded, token expired, not
// opened inside Shopify Admin...). The frontend then falls back to the old
// localStorage behaviour, so nothing is ever blocked by this file. For the
// same reason this file never answers 401 — client/src/index.js turns a
// 401 { reauth } into a full-page OAuth redirect.

const express = require('express');
const router = express.Router();
const { pool } = require('../database/init');
const { getAccountId } = require('../accountAuth');

// Same keys as VALID_PIN_KEYS in routes/settings.js (kept separate to avoid
// a require cycle — settings.js requires this file).
const PIN_KEYS = ['buyer_pin', 'crm_pin', 'online_pin', 'wh_pin']; // wh_pin: Warehouse (2026-10-23)
const PIN_REMEMBER_DAYS = 30;

// ── helpers used by routes/settings.js ───────────────────────────────────────

// Called after a successful /pin/verify. Returns true if it was remembered
// for the account, false if there is no account (caller doesn't care why).
async function rememberPinForAccount(req, key) {
  if (!PIN_KEYS.includes(key)) return false;
  const accountId = await getAccountId(req);
  if (!accountId) return false;
  try {
    await pool.query(
      `INSERT INTO pin_sessions (account_id, pin_key, expires_at, updated_at)
       VALUES ($1, $2, NOW() + make_interval(days => $3::int), NOW())
       ON CONFLICT (account_id, pin_key)
       DO UPDATE SET expires_at = EXCLUDED.expires_at, updated_at = NOW()`,
      [accountId, key, PIN_REMEMBER_DAYS]
    );
    return true;
  } catch (e) {
    console.error('[account-memory] rememberPinForAccount failed:', e.message);
    return false;
  }
}

// Called after a successful /pin/update: a new PIN logs every account out
// of that section.
async function forgetPinForAllAccounts(key) {
  try {
    await pool.query(`DELETE FROM pin_sessions WHERE pin_key = $1`, [key]);
  } catch (e) {
    console.error('[account-memory] forgetPinForAllAccounts failed:', e.message);
  }
}

// ── GET /api/account-memory/pin-status?key=buyer_pin ────────────────────────
// → { identified, verified }
router.get('/pin-status', async (req, res) => {
  try {
    const { key } = req.query;
    if (!PIN_KEYS.includes(key)) return res.status(400).json({ error: 'Invalid key' });
    const accountId = await getAccountId(req);
    if (!accountId) return res.json({ identified: false, verified: false });
    const { rows } = await pool.query(
      `SELECT 1 FROM pin_sessions WHERE account_id = $1 AND pin_key = $2 AND expires_at > NOW()`,
      [accountId, key]
    );
    res.json({ identified: true, verified: rows.length > 0 });
  } catch (e) {
    console.error('GET /api/account-memory/pin-status error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/account-memory/pin-logout  Body: { key } ───────────────────────
// Settings → Log out: forget this account's PIN for that one section.
router.post('/pin-logout', async (req, res) => {
  try {
    const { key } = req.body || {};
    if (!PIN_KEYS.includes(key)) return res.status(400).json({ error: 'Invalid key' });
    const accountId = await getAccountId(req);
    if (!accountId) return res.json({ identified: false, success: false });
    await pool.query(
      `DELETE FROM pin_sessions WHERE account_id = $1 AND pin_key = $2`,
      [accountId, key]
    );
    res.json({ identified: true, success: true });
  } catch (e) {
    console.error('POST /api/account-memory/pin-logout error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Store access (2026-12-18, Hera) ──────────────────────────────────────────
// A normal account is fixed to its store (store_access.home_location, set by
// its first choice) plus any extra stores Operation gave it; a super user
// may switch to any store. manager_locations = the store it looks at now.
// Not a security wall (Hera: keep it simple) — the Store page just stops
// offering other stores.
async function getAccess(accountId) {
  const r = await pool.query(
    `SELECT a.home_location, a.extra_locations, a.is_super, m.location AS current
     FROM (SELECT $1::text AS account_id) x
     LEFT JOIN store_access a ON a.account_id = x.account_id
     LEFT JOIN manager_locations m ON m.account_id = x.account_id`,
    [accountId]
  );
  const row = r.rows[0] || {};
  const current = row.current || '';
  if (row.is_super) return { isSuper: true, allowed: null, location: current };
  const home = row.home_location || '';
  if (!home) return { isSuper: false, allowed: null, location: '' }; // first use: may choose once
  const allowed = [...new Set([home, ...(row.extra_locations || [])].filter(Boolean))];
  return { isSuper: false, allowed, location: allowed.includes(current) ? current : home };
}

// ── GET /api/account-memory/location → { identified, location, accountId, isSuper, allowed } ──
// location is '' when this account has never confirmed one.
// allowed: null = may choose any store (super user, or no fixed store yet);
// otherwise the only stores it may switch between.
router.get('/location', async (req, res) => {
  try {
    const accountId = await getAccountId(req);
    if (!accountId) return res.json({ identified: false, location: '' });
    const access = await getAccess(accountId);
    pool.query(
      `INSERT INTO store_access (account_id, last_seen_at) VALUES ($1, NOW())
       ON CONFLICT (account_id) DO UPDATE SET last_seen_at = NOW()`, [accountId]
    ).catch(() => {});
    res.json({ identified: true, accountId, ...access });
  } catch (e) {
    console.error('GET /api/account-memory/location error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /api/account-memory/location  Body: { location } ─────────────────────
// Manager Home → Confirm. Overwrites whatever was saved before.
router.put('/location', async (req, res) => {
  try {
    const location = String((req.body && req.body.location) || '').trim();
    if (!location || location.length > 64) return res.status(400).json({ error: 'Invalid location' });
    const accountId = await getAccountId(req);
    if (!accountId) return res.json({ identified: false, success: false });
    // Store access (2026-12-18): a fixed account can only pick its allowed
    // stores; an account without a fixed store gets this one as its store.
    const access = await getAccess(accountId);
    if (!access.isSuper && access.allowed && !access.allowed.includes(location)) {
      return res.status(403).json({ identified: true, success: false, error: 'To switch stores, please contact Operation.' });
    }
    if (!access.isSuper && !access.allowed) {
      await pool.query(
        `INSERT INTO store_access (account_id, home_location, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (account_id) DO UPDATE SET home_location = EXCLUDED.home_location, updated_at = NOW()`,
        [accountId, location]
      );
    }
    await pool.query(
      `INSERT INTO manager_locations (account_id, location, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (account_id) DO UPDATE SET location = EXCLUDED.location, updated_at = NOW()`,
      [accountId, location]
    );
    res.json({ identified: true, success: true });
  } catch (e) {
    console.error('PUT /api/account-memory/location error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Operation › Settings › Store Accounts (2026-12-18, Hera) ────────────────
// GET  /store-access              → { me, accounts: [...] }
// POST /store-access { accountId, isSuper, note }   add an account by ID (e.g. a super user)
// PUT  /store-access/:accountId { homeLocation, extraLocations, isSuper, note }
const cleanLocs = (v) => [...new Set((Array.isArray(v) ? v : []).map(x => String(x).trim()).filter(x => x && x.length <= 64))];

router.get('/store-access', async (req, res) => {
  try {
    const me = await getAccountId(req);
    const { rows } = await pool.query(
      `SELECT a.account_id, a.home_location, a.extra_locations, a.is_super, a.note, a.last_seen_at,
              m.location AS current_location
       FROM store_access a LEFT JOIN manager_locations m ON m.account_id = a.account_id
       ORDER BY a.is_super DESC, a.home_location NULLS LAST, a.account_id`
    );
    res.json({
      me: me || null,
      accounts: rows.map(r => ({
        accountId: r.account_id, homeLocation: r.home_location || '', extraLocations: r.extra_locations || [],
        isSuper: !!r.is_super, note: r.note || '', lastSeenAt: r.last_seen_at, currentLocation: r.current_location || '',
      })),
    });
  } catch (e) {
    console.error('GET /api/account-memory/store-access error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.post('/store-access', async (req, res) => {
  try {
    const accountId = String((req.body || {}).accountId || '').trim();
    if (!/^\d{1,20}$/.test(accountId)) return res.status(400).json({ error: 'Enter the account ID (numbers only).' });
    await pool.query(
      `INSERT INTO store_access (account_id, is_super, note, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (account_id) DO UPDATE SET is_super = EXCLUDED.is_super,
         note = COALESCE(EXCLUDED.note, store_access.note), updated_at = NOW()`,
      [accountId, !!(req.body || {}).isSuper, (req.body || {}).note ? String(req.body.note).slice(0, 200) : null]
    );
    res.json({ success: true });
  } catch (e) {
    console.error('POST /api/account-memory/store-access error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.put('/store-access/:accountId', async (req, res) => {
  try {
    const accountId = String(req.params.accountId || '').trim();
    const b = req.body || {};
    const home = String(b.homeLocation || '').trim() || null;
    const extras = cleanLocs(b.extraLocations).filter(l => l !== home);
    await pool.query(
      `INSERT INTO store_access (account_id, home_location, extra_locations, is_super, note, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (account_id) DO UPDATE SET home_location = EXCLUDED.home_location,
         extra_locations = EXCLUDED.extra_locations, is_super = EXCLUDED.is_super,
         note = EXCLUDED.note, updated_at = NOW()`,
      [accountId, home, extras, !!b.isSuper, b.note ? String(b.note).slice(0, 200) : null]
    );
    res.json({ success: true });
  } catch (e) {
    console.error('PUT /api/account-memory/store-access error:', e);
    res.status(500).json({ error: e.message });
  }
});

module.exports = { router, rememberPinForAccount, forgetPinForAllAccounts };
