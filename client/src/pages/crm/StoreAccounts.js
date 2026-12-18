// Operation › Settings › Store Accounts (2026-12-18, Hera — claude/STORE_ACCESS_BY_ACCOUNT.md).
// Every Shopify account that used the Store page, with its fixed store.
//   - Normal account: fixed to its store (its first choice, or set here) +
//     extra stores added here; on Store home the pill only offers those.
//   - Super user: may switch to any store (the old behaviour).
//   - No store: chooses once on its next visit, then it is fixed.
import React, { useState, useEffect, useCallback } from 'react';
import {
  Page, Card, BlockStack, InlineStack, Text, Button, Banner, Spinner, Modal, TextField, Select, Checkbox, Badge,
} from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import { fetchWithAccount } from '../../accountMemory';
import { useLocationMap } from '../shared/locationMap';

const TH = { padding: '6px 8px', textAlign: 'left', fontWeight: 600, whiteSpace: 'nowrap', borderBottom: '1px solid #e1e3e5' };
const TD = { padding: '6px 8px', textAlign: 'left', verticalAlign: 'top', borderBottom: '1px solid #f1f1f1' };

async function api(method, url, body) {
  const res = await fetchWithAccount(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const fmtSeen = (ts) => {
  if (!ts) return '—';
  try { return new Date(ts).toLocaleString('en-US', { timeZone: 'America/Toronto', month: 'short', day: 'numeric', year: 'numeric' }); } catch (e) { return '—'; }
};

function StoreAccounts() {
  const navigate = useNavigate();
  const { names: locationNames } = useLocationMap();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [newId, setNewId] = useState('');
  const [adding, setAdding] = useState(false);
  const [edit, setEdit] = useState(null); // { accountId, homeLocation, extraLocations, isSuper, note }
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState('');

  const load = useCallback(async (refresh = false) => {
    try { setData(await api('GET', `/api/account-memory/store-access${refresh ? '?refresh=1' : ''}`)); } catch (e) { setError(e.message); }
  }, []);
  // Names come from each account's own session (2026-12-18) — see
  // noteStaffFromSession in server/routes/accountMemory.js.
  useEffect(() => { load(); }, [load]);

  const addSuper = async () => {
    setAdding(true);
    setError('');
    try {
      await api('POST', '/api/account-memory/store-access', { accountId: newId.trim(), isSuper: true });
      setNewId('');
      await load();
    } catch (e) { setError(e.message); } finally { setAdding(false); }
  };

  const save = async () => {
    setSaving(true);
    setEditError('');
    try {
      await api('PUT', `/api/account-memory/store-access/${encodeURIComponent(edit.accountId)}`, {
        homeLocation: edit.homeLocation, extraLocations: edit.extraLocations, isSuper: edit.isSuper, note: edit.note,
      });
      setEdit(null);
      await load();
    } catch (e) { setEditError(e.message); } finally { setSaving(false); }
  };

  const toggleExtra = (l) => setEdit(e => ({
    ...e,
    extraLocations: e.extraLocations.includes(l) ? e.extraLocations.filter(x => x !== l) : [...e.extraLocations, l],
  }));

  return (
    <Page
      title="Store Accounts"
      backAction={{ onAction: () => navigate('/crm/settings') }}
    >
      <BlockStack gap="400">
        {error && <Banner tone="critical" onDismiss={() => setError('')}>{error}</Banner>}
        {data && data.nameError && <Banner tone="warning">{data.nameError}</Banner>}
        <Card>
          <BlockStack gap="200">
            <Text>
              Each Shopify account is fixed to its store on the Store page. Its first choice becomes its store; after that the
              location pill can only switch between its store and the extra stores added here. A <b>super user</b> can switch to any store.
            </Text>
            {data && (
              <Text tone="subdued" variant="bodySm">
                Your account ID: {data.me || 'not identified (open the Hub from Shopify admin)'}
              </Text>
            )}
            <InlineStack gap="200" blockAlign="end">
              <div style={{ width: 240 }}>
                <TextField label="Add a super user (account ID)" value={newId} onChange={(v) => setNewId(v.replace(/\D/g, ''))} autoComplete="off" placeholder="e.g. 123456789" />
              </div>
              <Button onClick={addSuper} loading={adding} disabled={!newId.trim() || adding}>Add super user</Button>
            </InlineStack>
          </BlockStack>
        </Card>

        <Card>
          {!data ? (
            <InlineStack align="center"><Spinner /></InlineStack>
          ) : data.accounts.length === 0 ? (
            <Text tone="subdued">No accounts yet.</Text>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr>
                    <th style={TH}>Account ID</th>
                    <th style={TH}>Shopify account</th>
                    <th style={TH}>Note</th>
                    <th style={TH}>Store</th>
                    <th style={TH}>Extra stores</th>
                    <th style={TH}>Viewing now</th>
                    <th style={TH}>Last seen</th>
                    <th style={TH} />
                  </tr>
                </thead>
                <tbody>
                  {data.accounts.map(a => (
                    <tr key={a.accountId}>
                      <td style={TD}>
                        {a.accountId}
                        {data.me === a.accountId && <span style={{ color: '#6d7175' }}> (you)</span>}
                      </td>
                      <td style={TD}>
                        {a.staffName ? (
                          <>
                            <div style={{ fontWeight: 600 }}>{a.staffName}</div>
                            {a.staffEmail && <div style={{ color: '#6d7175', fontSize: 12 }}>{a.staffEmail}</div>}
                          </>
                        ) : <span style={{ color: '#8a8a8a' }}>Shown after the account opens the Hub</span>}
                      </td>
                      <td style={TD}>{a.note || <span style={{ color: '#8a8a8a' }}>—</span>}</td>
                      <td style={TD}>
                        {a.isSuper ? <Badge tone="info">Super user — any store</Badge>
                          : (a.homeLocation || <span style={{ color: '#8a8a8a' }}>Not set (chooses on next visit)</span>)}
                      </td>
                      <td style={TD}>{!a.isSuper && a.extraLocations.length ? a.extraLocations.join(', ') : '—'}</td>
                      <td style={TD}>{a.currentLocation || '—'}</td>
                      <td style={TD}>{fmtSeen(a.lastSeenAt)}</td>
                      <td style={{ ...TD, textAlign: 'right' }}>
                        <Button size="slim" onClick={() => { setEditError(''); setEdit({ ...a }); }}>Edit</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </BlockStack>

      {edit && (
        <Modal
          open
          onClose={() => setEdit(null)}
          title={`Account ${edit.accountId}${edit.staffName ? ` — ${edit.staffName}` : ''}`}
          primaryAction={{ content: 'Save', onAction: save, loading: saving, disabled: saving }}
          secondaryActions={[{ content: 'Cancel', onAction: () => setEdit(null) }]}
        >
          <Modal.Section>
            <BlockStack gap="300">
              {editError && <Banner tone="critical">{editError}</Banner>}
              <TextField label="Note" value={edit.note} onChange={(v) => setEdit(e => ({ ...e, note: v }))} autoComplete="off"
                placeholder="e.g. MTL08 store iPad" />
              <Checkbox label="Super user (can switch to any store)" checked={edit.isSuper} onChange={(v) => setEdit(e => ({ ...e, isSuper: v }))} />
              {!edit.isSuper && (
                <>
                  <Select
                    label="Store"
                    options={[{ label: 'Not set — the account chooses on its next visit', value: '' },
                      ...[...new Set([...locationNames, edit.homeLocation].filter(Boolean))].map(l => ({ label: l, value: l }))]}
                    value={edit.homeLocation}
                    onChange={(v) => setEdit(e => ({ ...e, homeLocation: v, extraLocations: e.extraLocations.filter(x => x !== v) }))}
                  />
                  <BlockStack gap="100">
                    <Text fontWeight="semibold">Extra stores</Text>
                    <Text tone="subdued" variant="bodySm">The account can also switch to these stores.</Text>
                    <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: 16 }}>
                      {locationNames.filter(l => l !== edit.homeLocation).map(l => (
                        <div key={l} style={{ width: 110 }}>
                          <Checkbox label={l} checked={edit.extraLocations.includes(l)} onChange={() => toggleExtra(l)} />
                        </div>
                      ))}
                    </div>
                  </BlockStack>
                </>
              )}
            </BlockStack>
          </Modal.Section>
        </Modal>
      )}
    </Page>
  );
}

export default StoreAccounts;
