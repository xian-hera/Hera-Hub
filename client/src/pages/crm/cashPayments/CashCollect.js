import React, { useCallback, useEffect, useState } from 'react';
import { Page, Card, BlockStack, InlineStack, Button, Banner, Text, Modal, TextField } from '@shopify/polaris';
import { canDeposit } from './CashTable';
import { DayList } from './CashDays'; // day blocks, 2026-11-27
import { api, SingleSelect, CollectDateRange, FilterPills, COLLECT_PILLS, currentVisit, isRangeReady, notReadyText, dateParts, addDays, fmtMoney, shortDate } from './cashShared';

// Cash Payments › Collect (2026-11-19, Hera — claude/CASH_PAYMENTS_SPEC.md;
// drawer-based since 2026-11-20).
// Finance picks one location and a date range (default Last 7 days). Per day:
// Expected / Removed come from the POS drawers; she types Counted and,
// optionally, Receipted removed (saved as soon as she leaves the box).
// Make Deposit: the ticked days become one deposit and lock (Pending days
// can't be ticked). Count pills = status filter (one at a time, default
// Pending); the numbers only depend on location + date range. Oldest → newest.
// (Before 2026-11-20: Declared / Counted vs System, and Save & Archive.)
// 2026-11-27 (Hera): one block per day — each drawer's Expected (Shopify) and
// StoreCounted, the day totals, Counted and Receipted typed by finance. Status
// Pending / Collected / Deposited; pills All · Pending · Collected · Diffs ·
// Deposited · Not deposited. Only Collected days can be ticked for a deposit.
// 2026-12-10 (Hera — claude/CASH_PAYMENTS_COLLECT_NOT_DEPOSITED.md):
//   - Collect only ever shows days NOT deposited yet (pills Deposited / Not
//     deposited removed). The page loads every not-deposited day of the
//     location, then keeps the ones in the date range.
//   - Date range: Last 7 days (= the 7 calendar days from the earliest day
//     not deposited yet, so it moves on by itself after each deposit) or
//     Choose range. Last 30 days removed.
//   - "Current total" box at the left, sticky: StoreCounted and Counted
//     summed over the days in the range (Counted follows every saved entry).

// Kept for the visit so going to Audit and back doesn't reset the filters.
let memo = null; // { location, range, filter }

const EMPTY_COUNTS = { all: 0, pending: 0, collected: 0, diffs: 0, deposited: 0, notdeposited: 0 };

export default function CashCollect({ settings, locations }) {
  if (memo && memo.visit !== currentVisit()) memo = null; // new visit → default filters
  const ready = isRangeReady(settings);
  const [location, setLocation] = useState(() => (memo && locations.includes(memo.location) ? memo.location : null));
  // { preset: 7 } (from / to worked out below) or { preset: 'custom', from, to }
  const [range, setRange] = useState(() => (memo && memo.range) || (ready ? { preset: 7 } : null));
  const [filter, setFilter] = useState(() => (memo && memo.filter) || 'pending');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [fetching, setFetching] = useState(false);
  // Rows edited while a filter is on stay visible until the filters change
  // (a row doesn't vanish from under the cursor when it stops being Pending).
  const [sticky, setSticky] = useState(() => new Set());
  const [selected, setSelected] = useState(() => new Set());
  const [confirmDeposit, setConfirmDeposit] = useState(false);
  const [depositNote, setDepositNote] = useState('');
  const [depositing, setDepositing] = useState(false);

  useEffect(() => { memo = { visit: currentVisit(), location, range, filter }; }, [location, range, filter]);
  useEffect(() => { setSticky(new Set()); }, [location, range, filter]);
  useEffect(() => { setSelected(new Set()); }, [location, range]);

  // Every not-deposited day of the location (2026-12-10); the range is applied below.
  const load = useCallback(async () => {
    if (!location || !ready) { setRows([]); return; }
    setLoading(true); setError('');
    try {
      const q = new URLSearchParams({ locations: location, from: settings.rangeStart, to: settings.yesterday, filter: 'notdeposited', sort: 'asc', pageSize: '0' });
      const d = await api('GET', `/rows?${q}`);
      setRows(d.rows || []);
      setFetching(!!d.fetching);
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }, [location, ready, settings.rangeStart, settings.yesterday]);
  useEffect(() => { load(); }, [load]);

  // The range shown: Last 7 days = earliest not-deposited day + 6 days.
  const earliest = rows.length ? rows.reduce((m, r) => (r.date < m ? r.date : m), rows[0].date) : null;
  const win = !range ? null
    : range.preset === 'custom' ? { from: range.from, to: range.to }
      : (earliest ? { from: earliest, to: addDays(earliest, 6) } : null);
  const inRange = win ? rows.filter(r => !r.flags.deposited && r.date >= win.from && r.date <= win.to) : [];
  const shownRange = range && range.preset !== 'custom' ? { ...range, ...(win || {}) } : range;

  const counts = (() => { // plain: inRange is rebuilt every render
    const c = { ...EMPTY_COUNTS };
    for (const r of inRange) {
      c.all += 1;
      for (const k of Object.keys(r.flags)) if (r.flags[k]) c[k] = (c[k] || 0) + 1;
    }
    return c;
  })();
  const keyOf = (r) => `${r.location}|${r.date}`;
  // A filter of an earlier visit that no longer has a pill (Deposited / Not deposited) → All.
  const pill = COLLECT_PILLS.some(p => p.id === filter) ? filter : 'all';
  const shown = pill === 'all' ? inRange : inRange.filter(r => r.flags[pill] || sticky.has(keyOf(r)));
  // Ticked days that can still be deposited (a day that became Pending again drops out).
  const toDeposit = inRange.filter(r => selected.has(keyOf(r)) && canDeposit(r));

  const replaceRow = (row) => {
    setRows(list => list.map(r => (keyOf(r) === keyOf(row) ? row : r)));
    setSticky(s => { const n = new Set(s); n.add(keyOf(row)); return n; });
  };

  const saveAmount = async (row, field, cents) => {
    try {
      const d = await api('PUT', '/row', { location: row.location, date: row.date, [field]: cents === null ? null : (cents / 100).toFixed(2) });
      replaceRow(d.row);
      return true;
    } catch (e) {
      setError(e.message);
      if (e.status === 409) load();
      return false;
    }
  };
  const saveNote = async (row, note) => {
    const d = await api('PUT', '/note', { location: row.location, date: row.date, note });
    replaceRow(d.row);
  };

  const makeDeposit = async () => {
    setDepositing(true); setError('');
    try {
      const d = await api('POST', '/deposits', { location, dates: toDeposit.map(r => r.date), note: depositNote });
      setInfo(`${d.deposit.title}: ${d.deposit.days} day(s) deposited.`);
      setConfirmDeposit(false);
      setDepositNote('');
      setSelected(new Set());
      await load();
    } catch (e) {
      setError(e.message);
      setConfirmDeposit(false);
    } finally { setDepositing(false); }
  };

  if (!ready) {
    return (
      <Page>
        <Banner tone="info">{notReadyText(settings)}</Banner>
      </Page>
    );
  }

  const total = (k) => toDeposit.reduce((a, r) => a + (r[k] || 0), 0);
  // Current total box (2026-12-10): every day in the range, whatever the pill.
  const rangeTotal = (k) => inRange.reduce((a, r) => a + (r[k] || 0), 0);
  const countedDays = inRange.filter(r => r.counted !== null && r.counted !== undefined).length;
  const year = Number(settings.today.slice(0, 4));
  const totalBox = location && inRange.length > 0 ? (
    <div style={{ background: '#fff', border: '1px solid #c9cccf', borderRadius: 12, padding: '10px 14px', fontSize: 13, boxSizing: 'border-box' }}>
      <div style={{ color: '#616161', paddingBottom: 6, borderBottom: '1px solid #e3e3e3' }}>Current total</div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid #e3e3e3' }}>
        <span>StoreCounted</span><span style={{ fontWeight: 650 }}>{fmtMoney(rangeTotal('storeCounted'))}</span>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0 4px' }}>
        <span>Counted</span><span style={{ fontWeight: 650 }}>{fmtMoney(rangeTotal('counted'))}</span>
      </div>
      <div style={{ color: '#8a8a8a', fontSize: 12 }}>
        {`${inRange.length} day(s), ${shortDate(win.from, year)} – ${shortDate(win.to, year)} · Counted ${countedDays}/${inRange.length}`}
      </div>
    </div>
  ) : null;
  const money = (c) => `${c < 0 ? '-' : ''}${(Math.abs(c) / 100).toFixed(2)}`;

  return (
    <Page>
      <style>{`
        .cc-total-inline { display: none; }
        @media (max-width: 1499px) {
          .cc-total-side { display: none; }
          .cc-total-inline { display: block; max-width: 320px; }
        }
      `}</style>
      <BlockStack gap="400">
        {error && <Banner tone="critical" onDismiss={() => setError('')}>{error}</Banner>}
        {info && <Banner tone="success" onDismiss={() => setInfo('')}>{info}</Banner>}
        {fetching && <Banner tone="info">Drawer cash is being fetched from Shopify. Reload in a minute to see every day.</Banner>}

        <Card>
          <InlineStack gap="400" wrap blockAlign="end">
            <SingleSelect
              label="Location"
              placeholder="Choose location"
              options={locations.map(l => ({ value: l, label: l }))}
              value={location}
              onChange={setLocation}
            />
            <CollectDateRange settings={settings} value={shownRange} onChange={(r) => setRange(r.preset === 'custom' ? r : { preset: r.preset })} />
          </InlineStack>
        </Card>

        {/* Narrow screens: the Current total box sits here, in the flow. */}
        {totalBox && <div className="cc-total-inline">{totalBox}</div>}

        {!location ? (
          <Card><Text tone="subdued">Choose a location to start.</Text></Card>
        ) : (
          <div style={{ position: 'relative' }}>
          {/* Wide screens: the box hangs in the margin left of the list and
              stays at the top while the days scroll (2026-12-10, Hera). */}
          {totalBox && (
            <div className="cc-total-side" style={{ position: 'absolute', top: 0, bottom: 0, right: '100%', marginRight: 16, width: 220 }}>
              <div style={{ position: 'sticky', top: 16 }}>{totalBox}</div>
            </div>
          )}
          <Card padding="0">
            <BlockStack gap="200">
              <div style={{ padding: '16px 16px 4px' }}>
                <InlineStack align="space-between" blockAlign="center" gap="300" wrap>
                  <FilterPills pills={COLLECT_PILLS} counts={counts} value={pill} onChange={setFilter} />
                  <Button variant="primary" onClick={() => setConfirmDeposit(true)} disabled={loading || toDeposit.length === 0}>
                    {toDeposit.length ? `Make Deposit (${toDeposit.length})` : 'Make Deposit'}
                  </Button>
                </InlineStack>
              </div>
              {loading && rows.length === 0
                ? <div style={{ padding: 16 }}><Text tone="subdued">Loading...</Text></div>
                : (
                  <DayList
                    rows={shown}
                    mode="collect"
                    currentYear={Number(settings.today.slice(0, 4))}
                    selectable={canDeposit}
                    selected={selected}
                    onSelect={setSelected}
                    onSaveAmount={saveAmount}
                    onSaveNote={saveNote}
                    emptyText={rows.length === 0 ? 'Every day is deposited.' : inRange.length === 0 ? 'No days to deposit in this range.' : 'No days with this status.'}
                  />
                )}
              <div style={{ height: 8 }} />
            </BlockStack>
          </Card>
          </div>
        )}
      </BlockStack>

      <Modal
        open={confirmDeposit}
        onClose={() => setConfirmDeposit(false)}
        title={`Make Deposit — ${location || ''}`}
        primaryAction={{ content: 'Make Deposit', onAction: makeDeposit, loading: depositing }}
        secondaryActions={[{ content: 'Cancel', onAction: () => setConfirmDeposit(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <Text>
              {`${toDeposit.length} day(s): ${toDeposit.map(r => dateParts(r.date).main).join(', ')}`}
            </Text>
            <Text>{`Counted ${money(total('counted'))} · StoreCounted ${money(total('storeCounted'))} · Removed ${money(total('removed'))}`}</Text>
            <TextField label="Deposit note (optional)" value={depositNote} onChange={setDepositNote} multiline={2} maxLength={1000} autoComplete="off" />
            <Text tone="critical">After the deposit, these days can no longer be changed. Notes can still be edited.</Text>
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}
