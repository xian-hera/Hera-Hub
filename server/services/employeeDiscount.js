// Employee Discount (2026-11-12, Hera — claude/EMPLOYEE_DISCOUNT.md).
//
// Hub side of the Shopify Discount Function "employee-discount"
// (shopify-app/extensions/employee-discount):
//   • the automatic app discount "Employee Discount" — created, updated,
//     activated and deactivated from Operation › Employee Cap. Its settings
//     (rate %, cap $) go to the discount's $app.function-configuration
//     metafield, which the Function reads;
//   • each employee's spend of the season → customer metafield
//     $app.employee_cap = { season, spent } (read by the Function).
//   • the same spend for the storefront (2026-11-30, Hera): customer metafield
//     custom.employee_cap_balance = { season: "S4", amount: 580 } — JSON,
//     definition made by Hera in the Shopify admin with Storefronts access.
//     Read by Hera Connect's customer hub (a block for employees). season =
//     S1…S4 of the current Toronto season (no year); amount = the season's
//     counted spend (the cap's "used" amount, not the discount saved).
// Settings in employee_settings (JSON { value }):
//   discount_enabled (bool) · discount_rate (number, default 18) ·
//   discount_combine (bool: combines with other discounts) ·
//   discount_id (the DiscountAutomaticNode gid once created) · cap_amount.

const { pool } = require('../database/init');
const { gql, userErrorText } = require('./shopifyGql');

const TITLE = 'Employee Discount';
const FUNCTION_HANDLE = 'employee-discount';
const CONFIG_KEY = 'function-configuration';
const CAP_KEY = 'employee_cap';
// Storefront copy for Hera Connect (2026-11-30).
const BALANCE_NS = 'custom';
const BALANCE_KEY = 'employee_cap_balance';

async function readSetting(key, fallback) {
  const r = await pool.query('SELECT value FROM employee_settings WHERE key = $1', [key]);
  const v = r.rows[0] && r.rows[0].value;
  return v && v.value !== undefined ? v.value : fallback;
}
async function writeSetting(key, value) {
  await pool.query(
    `INSERT INTO employee_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, JSON.stringify({ value })]
  );
}

async function getDiscountSettings() {
  return {
    enabled: (await readSetting('discount_enabled', false)) === true,
    rate: Number(await readSetting('discount_rate', 18)) || 18,
    combine: (await readSetting('discount_combine', true)) === true,
    discountId: (await readSetting('discount_id', null)) || null,
    cap: Number(await readSetting('cap_amount', 600)) || 600,
  };
}

function discountInput(s) {
  return {
    title: TITLE,
    combinesWith: { orderDiscounts: s.combine, productDiscounts: s.combine, shippingDiscounts: s.combine },
    metafields: [{
      namespace: '$app', key: CONFIG_KEY, type: 'json',
      value: JSON.stringify({ rate: s.rate, cap: s.cap }),
    }],
  };
}

// The discount as Shopify has it now (null = it doesn't exist any more).
async function readDiscount(id) {
  if (!id) return null;
  const d = await gql(`query($id: ID!) {
    discountNode(id: $id) { id discount { __typename ... on DiscountAutomaticApp { title status } } }
  }`, { id });
  const node = d && d.discountNode;
  if (!node || !node.discount) return null;
  return { id: node.id, title: node.discount.title, status: node.discount.status };
}

async function createDiscount(s) {
  const run = async (fn) => {
    const d = await gql(`mutation($d: DiscountAutomaticAppInput!) {
      discountAutomaticAppCreate(automaticAppDiscount: $d) {
        automaticAppDiscount { discountId status }
        userErrors { field message }
      }
    }`, { d: { ...discountInput(s), ...fn, discountClasses: ['ORDER'], startsAt: new Date().toISOString() } });
    const p = d.discountAutomaticAppCreate;
    const err = userErrorText(p);
    if (err) throw new Error(err);
    return p.automaticAppDiscount.discountId;
  };
  try {
    return await run({ functionHandle: FUNCTION_HANDLE });
  } catch (e) {
    // Older API shape: find the function's id instead of its handle.
    if (!/functionHandle/i.test(e.message)) throw e;
    const f = await gql(`{ shopifyFunctions(first: 50) { nodes { id title apiType } } }`);
    const fn = ((f.shopifyFunctions && f.shopifyFunctions.nodes) || [])
      .find(n => n.title === TITLE && /discount/i.test(n.apiType || ''));
    if (!fn) throw new Error('The Employee Discount function is not deployed yet (run shopify app deploy).');
    return run({ functionId: fn.id });
  }
}

async function updateDiscount(id, s) {
  const d = await gql(`mutation($id: ID!, $d: DiscountAutomaticAppInput!) {
    discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $d) {
      automaticAppDiscount { discountId status }
      userErrors { field message }
    }
  }`, { id, d: discountInput(s) });
  const err = userErrorText(d.discountAutomaticAppUpdate);
  if (err) throw new Error(err);
}

async function setActive(id, on) {
  const m = on ? 'discountAutomaticActivate' : 'discountAutomaticDeactivate';
  const d = await gql(`mutation($id: ID!) { ${m}(id: $id) { automaticDiscountNode { id } userErrors { field message } } }`, { id });
  const err = userErrorText(d[m]);
  if (err) throw new Error(err);
}

// Make Shopify match Hub's settings. Returns { status, discountId }.
//   enabled + no discount (or deleted in the admin) → create it
//   discount exists → update rate / cap / combining, then activate / deactivate
//   disabled + no discount → nothing to do
async function syncDiscount() {
  const s = await getDiscountSettings();
  let current = await readDiscount(s.discountId);
  if (!current) {
    if (!s.enabled) return { status: null, discountId: null };
    const id = await createDiscount(s);
    await writeSetting('discount_id', id);
    current = await readDiscount(id);
    return { status: current ? current.status : 'ACTIVE', discountId: id };
  }
  await updateDiscount(current.id, s);
  const active = current.status === 'ACTIVE';
  if (s.enabled && !active) await setActive(current.id, true);
  if (!s.enabled && active) await setActive(current.id, false);
  const after = await readDiscount(current.id);
  return { status: after ? after.status : null, discountId: current.id };
}

async function saveDiscountSettings({ enabled, rate, combine }) {
  if (enabled !== undefined) await writeSetting('discount_enabled', !!enabled);
  if (rate !== undefined) {
    const n = Number(rate);
    if (!Number.isFinite(n) || n <= 0 || n > 100) throw Object.assign(new Error('Rate must be between 0 and 100.'), { status: 400 });
    await writeSetting('discount_rate', Math.round(n * 100) / 100);
  }
  if (combine !== undefined) await writeSetting('discount_combine', !!combine);
}

// Customer metafields: [{ customerId, season, spent }] → $app.employee_cap.
// metafieldsSet takes at most 25 at a time.
// 2026-11-30: metafieldsSet is all-or-nothing per call, so one bad customer
// (deleted in Shopify, wrong id…) used to fail its whole batch of 25 and stop
// everything after it — including custom.employee_cap_balance. Now a failed
// batch is retried one customer at a time, the bad ones are skipped and
// listed, and the storefront copy is always written.
// Returns { capWritten, capFailed, balanceWritten, balanceFailed, balanceError }
// (capFailed / balanceFailed = [{ customerId, message }]).
async function writeCapMetafields(list) {
  const rows = list.filter(x => x.customerId);
  const cap = await setMetafieldsResilient(rows, x => ({
    ownerId: `gid://shopify/Customer/${x.customerId}`,
    namespace: '$app', key: CAP_KEY, type: 'json',
    value: JSON.stringify({ season: x.season, spent: Math.round(Number(x.spent || 0) * 100) / 100 }),
  }), '$app.employee_cap');
  // Storefront copy (custom.employee_cap_balance) — in its own calls, always
  // run, even when some $app writes failed.
  let bal = { written: 0, failed: [] };
  let balanceError = null;
  try {
    bal = await writeBalanceMetafields(rows);
    console.log(`[employee discount] custom.employee_cap_balance written for ${bal.written} customer(s)`
      + (bal.failed.length ? `, failed for ${bal.failed.length}` : ''));
  } catch (e) {
    balanceError = e.message;
    console.error('[employee discount] custom.employee_cap_balance write failed:', e.message);
  }
  if (!balanceError && bal.failed.length) balanceError = describeFailed(bal.failed);
  return {
    capWritten: cap.written, capFailed: cap.failed,
    balanceWritten: bal.written, balanceFailed: bal.failed, balanceError,
  };
}

// "N customer(s) failed: 123 (msg); 456 (msg)…" — first 5 only.
function describeFailed(failed) {
  const shown = failed.slice(0, 5).map(f => `${f.customerId} (${f.message})`).join('; ');
  return `${failed.length} customer(s) failed: ${shown}${failed.length > 5 ? '; …' : ''}`;
}

// metafieldsSet in batches of 25; a failed batch (userErrors or a thrown
// GraphQL error) is retried one row at a time so only the bad rows are lost.
// Every failure is logged. Returns { written, failed: [{ customerId, message }] }.
async function setMetafieldsResilient(rows, toInput, label) {
  const MUT = `mutation($m: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $m) { metafields { id } userErrors { field message } }
  }`;
  const send = async (batch) => {
    const d = await gql(MUT, { m: batch.map(toInput) });
    const err = userErrorText(d.metafieldsSet);
    if (err) throw new Error(err);
    return ((d.metafieldsSet && d.metafieldsSet.metafields) || []).length;
  };
  let written = 0;
  const failed = [];
  for (let i = 0; i < rows.length; i += 25) {
    const batch = rows.slice(i, i + 25);
    try {
      written += await send(batch);
    } catch (e) {
      console.warn(`[employee discount] ${label}: batch ${i / 25 + 1} failed (${e.message}) — retrying one by one`);
      for (const row of batch) {
        try { written += await send([row]); }
        catch (e1) {
          failed.push({ customerId: row.customerId, message: e1.message });
          console.error(`[employee discount] ${label}: customer ${row.customerId} failed:`, e1.message);
        }
      }
    }
  }
  return { written, failed };
}

// Clear custom.employee_cap_balance (2026-11-30, Hera): when someone stops
// being an employee (tag removed), Hera Connect's block must have nothing to
// show. Customers without the metafield are fine (Shopify skips them).
async function clearBalanceMetafields(customerIds) {
  const ids = (customerIds || []).filter(Boolean);
  for (let i = 0; i < ids.length; i += 25) {
    const metafields = ids.slice(i, i + 25).map(id => ({
      ownerId: `gid://shopify/Customer/${id}`, namespace: BALANCE_NS, key: BALANCE_KEY,
    }));
    const d = await gql(`mutation($m: [MetafieldIdentifierInput!]!) {
      metafieldsDelete(metafields: $m) { deletedMetafields { key } userErrors { field message } }
    }`, { m: metafields });
    const err = userErrorText(d.metafieldsDelete);
    if (err) throw new Error(err);
  }
}

// "2026-S4" → "S4"
const shortSeason = (season) => {
  const m = /S([1-4])$/.exec(String(season || ''));
  return m ? `S${m[1]}` : String(season || '');
};

// custom.employee_cap_balance = { season: "S4", amount: 580 } (amount rounded to cents).
async function writeBalanceMetafields(rows) {
  return setMetafieldsResilient(rows, x => ({
    ownerId: `gid://shopify/Customer/${x.customerId}`,
    namespace: BALANCE_NS, key: BALANCE_KEY, type: 'json',
    value: JSON.stringify({ season: shortSeason(x.season), amount: Math.round(Number(x.spent || 0) * 100) / 100 }),
  }), BALANCE_NS + '.' + BALANCE_KEY);
}

module.exports = {
  TITLE, getDiscountSettings, saveDiscountSettings, syncDiscount, readDiscount, writeCapMetafields,
  clearBalanceMetafields, // 2026-11-30
};
