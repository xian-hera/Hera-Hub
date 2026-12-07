// Purchasing › GMROI › Settings (2026-12-07, Hera — claude/GMROI_SPEC.md).
//   1. Excluded group: its product types are left out of GMROI (default: the
//      user group named "Hide" — Free Gift, Gift Card, Hera Beauty).
//   2. Colours per department: GMROI below "Red below" is red, from
//      "Green from" up is green (annualised GMROI). Empty = no colour.
//   3. Data update: status of the nightly sync + "Update now".
//   4. Supplier rule (2026-12-07, Hera; by product type since rev. 2):
//      read-only description of how an SKU with several supplier metafields
//      is put under one supplier, and the list of SKUs no rule fits (counted
//      under their first supplier). The rule itself is in services/gmroi.js.
import React, { useState, useEffect, useCallback } from 'react';
import {
  Page, Layout, Card, BlockStack, InlineStack, Text, Select, TextField, Banner, Button,
} from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';

function BuyerGMROISettings() {
  const navigate = useNavigate();
  const [groups, setGroups] = useState(null);
  const [excluded, setExcluded] = useState('none');
  const [thresholds, setThresholds] = useState({});
  const [status, setStatus] = useState(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null); // { tone, text }
  const [conflicts, setConflicts] = useState(null); // { rows } | { error }

  const load = useCallback(async () => {
    try {
      const [sr, mr] = await Promise.all([fetch('/api/gmroi/settings'), fetch('/api/gmroi/meta')]);
      const s = await sr.json();
      const m = await mr.json();
      if (!sr.ok) throw new Error(s.error || 'Could not load the settings.');
      setGroups(s.groups);
      setExcluded(s.settings.excludedGroupId ? String(s.settings.excludedGroupId) : 'none');
      const t = {};
      for (const g of s.groups) {
        const x = s.settings.thresholds[g.id] || {};
        t[g.id] = { low: x.low === null || x.low === undefined ? '' : String(x.low), high: x.high === null || x.high === undefined ? '' : String(x.high) };
      }
      setThresholds(t);
      if (mr.ok) setStatus(m.status);
    } catch (e) {
      setMessage({ tone: 'critical', text: e.message });
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    fetch('/api/gmroi/supplier-conflicts')
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Could not load.'); return d; })
      .then(d => setConflicts({ rows: d.rows }))
      .catch(e => setConflicts({ error: e.message }));
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const r = await fetch('/api/gmroi/meta');
      const d = await r.json();
      if (r.ok) setStatus(d.status);
    } catch (e) { /* ignore */ }
  }, []);

  useEffect(() => {
    if (!status || !status.running) return undefined;
    const t = setTimeout(loadStatus, 10000);
    return () => clearTimeout(t);
  }, [status, loadStatus]);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const r = await fetch('/api/gmroi/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ excludedGroupId: excluded === 'none' ? null : Number(excluded), thresholds }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Could not save.');
      setMessage({ tone: 'success', text: 'Saved.' });
    } catch (e) {
      setMessage({ tone: 'critical', text: e.message });
    } finally {
      setSaving(false);
    }
  };

  const updateNow = async () => {
    try {
      await fetch('/api/gmroi/sync', { method: 'POST' });
      setTimeout(loadStatus, 1500);
    } catch (e) { /* ignore */ }
  };

  const setT = (id, field, value) => setThresholds(t => ({ ...t, [id]: { ...(t[id] || {}), [field]: value } }));
  const departments = (groups || []).filter(g => String(g.id) !== excluded);

  return (
    <Page title="GMROI Settings" backAction={{ onAction: () => navigate('/buyer/gmroi') }}>
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            {message && <Banner tone={message.tone} onDismiss={() => setMessage(null)}>{message.text}</Banner>}
            {!groups ? <Text tone="subdued">Loading...</Text> : (
              <>
                <Card>
                  <BlockStack gap="300">
                    <Text variant="headingMd" as="h2">Excluded group</Text>
                    <Text tone="subdued" as="p">
                      The product types of this user group are not counted anywhere in GMROI. Every other user group is a department.
                    </Text>
                    <div style={{ maxWidth: 320 }}>
                      <Select
                        label="Group"
                        labelHidden
                        value={excluded}
                        onChange={setExcluded}
                        options={[{ label: 'None', value: 'none' }, ...groups.map(g => ({ label: `${g.name} (${(g.types || []).join(', ')})`, value: String(g.id) }))]}
                      />
                    </div>
                  </BlockStack>
                </Card>

                <Card>
                  <BlockStack gap="300">
                    <Text variant="headingMd" as="h2">GMROI colours</Text>
                    <Text tone="subdued" as="p">Per department (user group), for the annualised GMROI. Applies to the types of that group. Leave empty for no colour.</Text>
                    {departments.map(g => (
                      <InlineStack key={g.id} gap="300" blockAlign="center">
                        <div style={{ width: 120 }}><Text as="span" fontWeight="semibold">{g.name}</Text></div>
                        <div style={{ width: 130 }}>
                          <TextField label="Red below" type="number" value={(thresholds[g.id] || {}).low || ''} onChange={v => setT(g.id, 'low', v)} autoComplete="off" />
                        </div>
                        <div style={{ width: 130 }}>
                          <TextField label="Green from" type="number" value={(thresholds[g.id] || {}).high || ''} onChange={v => setT(g.id, 'high', v)} autoComplete="off" />
                        </div>
                      </InlineStack>
                    ))}
                  </BlockStack>
                </Card>

                <InlineStack align="end">
                  <Button variant="primary" onClick={save} loading={saving}>Save</Button>
                </InlineStack>
              </>
            )}

            <Card>
              <BlockStack gap="300">
                <Text variant="headingMd" as="h2">Supplier rule</Text>
                <Text as="p">
                  Every SKU is counted under one supplier. It comes from the metafields Supplier A, B and C
                  (custom.supplier_a_name / _b_name / _c_name):
                </Text>
                <ul style={{ margin: 0, paddingLeft: 20, fontSize: 13, lineHeight: '20px' }}>
                  <li>Only one supplier filled (or the same supplier in several fields) → that supplier.</li>
                  <li>No supplier at all → “Unknown supplier”.</li>
                  <li>Two or three <b>different</b> suppliers → by product type:
                    <ul style={{ margin: 0, paddingLeft: 20 }}>
                      <li>
                        <b>HAIR &amp; SKIN CARE</b> (2 or 3 suppliers): if <b>EBD GROUP INC</b> and <b>ASUNG TRADING INC</b> are
                        both among them → the supplier in <b>Supplier C</b>; otherwise → the supplier in <b>Supplier B</b>.
                      </li>
                      <li><b>MAKEUP</b> (2 or 3 suppliers) → the supplier in <b>Supplier A</b>.</li>
                      <li><b>TOOLS &amp; ACCESSORIES</b> (exactly 2 suppliers) → the supplier in <b>Supplier B</b>.</li>
                    </ul>
                  </li>
                  <li>
                    Anything else is a <b>conflict</b>: several suppliers on another type, Tools &amp; Accessories with 3
                    suppliers, or the field the rule picks is empty. The SKU is counted under its first filled field
                    (normally Supplier A) and listed below. Fix the metafields in Shopify; the next update (or
                    “Update now”) applies them.
                  </li>
                </ul>
                <Text tone="subdued" as="p" variant="bodySm">Supplier names are compared without upper / lower case. Hide group types are not listed.</Text>
                {!conflicts ? <Text tone="subdued">Loading...</Text>
                  : conflicts.error ? <Text tone="critical" as="p">{conflicts.error}</Text>
                  : !conflicts.rows.length ? <Text as="p" fontWeight="semibold">No conflicts.</Text>
                  : (
                    <BlockStack gap="200">
                      <Text as="p" fontWeight="semibold">{conflicts.rows.length} SKU{conflicts.rows.length === 1 ? '' : 's'} with a conflict</Text>
                      <div style={{ overflowX: 'auto', maxHeight: 420, overflowY: 'auto', border: '1px solid #e1e3e5', borderRadius: 8 }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                          <thead>
                            <tr>
                              {['SKU', 'Name', 'Type', 'Supplier A', 'Supplier B', 'Supplier C', 'Why', 'Counted under'].map(h => (
                                <th key={h} style={{ textAlign: 'left', padding: '6px 8px', background: '#f7f7f7', color: '#616161', fontWeight: 600, borderBottom: '1px solid #e1e3e5', whiteSpace: 'nowrap', position: 'sticky', top: 0 }}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {conflicts.rows.map(r => (
                              <tr key={r.variantId}>
                                {[r.barcode || r.sku || '—', r.name, r.type || '—', r.a || '—', r.b || '—', r.c || '—', r.reason, r.countedUnder].map((v, i) => (
                                  <td key={i} style={{ padding: '6px 8px', borderBottom: '1px solid #f1f1f1', verticalAlign: 'top' }}>{v}{i === 1 && r.discontinued ? ' (DC)' : ''}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </BlockStack>
                  )}
              </BlockStack>
            </Card>

            <Card>
              <BlockStack gap="300">
                <Text variant="headingMd" as="h2">Data update</Text>
                {!status ? <Text tone="subdued">Loading...</Text> : (
                  <BlockStack gap="100">
                    <Text as="p">Sales and inventory up to: <b>{status.lastDay || '—'}</b> (data from {status.dataFrom}; opening inventory {status.backfillFrom})</Text>
                    <Text as="p">Products read on: {status.attrDay || '—'}</Text>
                    <Text as="p" tone="subdued">
                      {status.running ? `Running now: ${status.phase || ''}${status.day ? ` — ${status.day}` : ''}` : 'Runs every night at 04:20 and shortly after the server starts.'}
                    </Text>
                    {status.error && <Text as="p" tone="critical">Last error: {status.error}</Text>}
                  </BlockStack>
                )}
                <InlineStack>
                  <Button onClick={updateNow} disabled={!status || status.running}>Update now</Button>
                </InlineStack>
              </BlockStack>
            </Card>
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}

export default BuyerGMROISettings;
