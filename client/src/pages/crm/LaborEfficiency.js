// Operation › Labor Efficiency (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
// Every store, per two-week period (newest first, the current one in
// progress): Labor cost (Connecteam wages × factor), Hours, Net sales (POS),
// Labor % and SPLH. Settings: period start date + factor.
// 2026-12-21: two pay-period areas — MTL Area / Non-MTL tabs, each with its
// own period start date (Settings).
import React, { useState, useEffect, useCallback } from 'react';
import {
  Page, Card, BlockStack, InlineStack, Text, Button, Banner, Spinner, Badge, Modal, TextField, Tooltip,
} from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import { periodLabel, fmtMoney, fmtHours, fmtPct, fmtMoney2, fmtDateTime, METRIC_HELP } from './laborShared';

const TH = { padding: '6px 8px', textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap', borderBottom: '1px solid #e1e3e5' };
const TD = { padding: '6px 8px', textAlign: 'right', whiteSpace: 'nowrap', borderBottom: '1px solid #f1f1f1' };

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Head Count (2026-12-18, Hera): distinct employees who worked / were paid;
// hover → the names, one per line. "—" until the period is recalculated.
function HeadCount({ staff }) {
  if (!staff) return <span title="Recalculate this period to see the Head Count">—</span>;
  if (!staff.length) return <span>0</span>;
  return (
    <Tooltip
      width="wide"
      content={<div style={{ maxHeight: 360, overflowY: 'auto', textAlign: 'left' }}>{staff.map(x => <div key={x.id}>{x.name}</div>)}</div>}
    >
      <span style={{ borderBottom: '1px dotted #8a8a8a', cursor: 'default' }}>{staff.length}</span>
    </Tooltip>
  );
}

function PeriodCard({ p, onRecalc, busy }) {
  const d = p.diagnostics || {};
  const unpaid = p.total ? p.total.unpaidHours : 0;
  return (
    <Card>
      <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center" wrap>
          <InlineStack gap="200" blockAlign="center">
            <Text variant="headingMd" as="h3">{periodLabel(p.start, p.end)}</Text>
            {p.inProgress && <Badge tone="attention">In progress</Badge>}
          </InlineStack>
          <InlineStack gap="300" blockAlign="center">
            {p.calculatedAt && <Text tone="subdued" variant="bodySm">Calculated {fmtDateTime(p.calculatedAt)}</Text>}
            <Button size="slim" onClick={() => onRecalc(p.start)} loading={busy} disabled={busy}>
              {p.calculatedAt ? 'Recalculate' : 'Calculate'}
            </Button>
          </InlineStack>
        </InlineStack>

        {!p.calculatedAt ? (
          <Text tone="subdued">Not calculated yet.</Text>
        ) : p.rows.length === 0 ? (
          <Text tone="subdued">No data for this period.</Text>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr>
                  <th style={{ ...TH, textAlign: 'left' }}>Store</th>
                  <th style={TH}>Labor cost</th>
                  <th style={TH}>Hours</th>
                  <th style={TH}>Head Count</th>
                  <th style={TH}>Net sales</th>
                  <th style={TH}>Labor %</th>
                  <th style={TH}>SPLH</th>
                </tr>
              </thead>
              <tbody>
                {p.rows.map(r => (
                  <tr key={r.location}>
                    <td style={{ ...TD, textAlign: 'left', fontWeight: 600 }}>{r.location}</td>
                    <td style={TD}>{fmtMoney(r.laborCost)}</td>
                    <td style={TD}>{fmtHours(r.hours)}{r.unpaidHours > 0 && <span title="Hours with no pay rate in Connecteam" style={{ color: '#b98900' }}> *</span>}</td>
                    <td style={TD}><HeadCount staff={r.staff} /></td>
                    <td style={TD}>{fmtMoney(r.netSales)}</td>
                    <td style={{ ...TD, fontWeight: 600 }}>{fmtPct(r.laborPct)}</td>
                    <td style={TD}>{fmtMoney2(r.splh)}</td>
                  </tr>
                ))}
                {p.total && (
                  <tr style={{ background: '#f7f7f7' }}>
                    <td style={{ ...TD, textAlign: 'left', fontWeight: 700 }}>Total</td>
                    <td style={{ ...TD, fontWeight: 700 }}>{fmtMoney(p.total.laborCost)}</td>
                    <td style={{ ...TD, fontWeight: 700 }}>{fmtHours(p.total.hours)}</td>
                    <td style={{ ...TD, fontWeight: 700 }}><HeadCount staff={p.total.staff} /></td>
                    <td style={{ ...TD, fontWeight: 700 }}>{fmtMoney(p.total.netSales)}</td>
                    <td style={{ ...TD, fontWeight: 700 }}>{fmtPct(p.total.laborPct)}</td>
                    <td style={{ ...TD, fontWeight: 700 }}>{fmtMoney2(p.total.splh)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {p.calculatedAt && (unpaid > 0 || d.unassignedHours > 0 || (d.warnings || []).length > 0) && (
          <BlockStack gap="100">
            {unpaid > 0 && (
              <Text variant="bodySm" tone="caution">
                * {fmtHours(unpaid)} h have no pay rate in Connecteam — counted in Hours, not in Labor cost.
              </Text>
            )}
            {d.unassignedHours > 0 && (
              <Text variant="bodySm" tone="caution">
                {fmtHours(d.unassignedHours)} h ({fmtMoney(d.unassignedCost)}) could not be given to a store — no store in the job, the time clock or the employee&apos;s Branch
                {(d.unassignedUsers || []).length > 0 && `: ${d.unassignedUsers.map(u => `${u.name || u.userId} (${fmtHours(u.hours)} h)`).join(', ')}`}.
              </Text>
            )}
            {(d.warnings || []).map((w, i) => <Text key={i} variant="bodySm" tone="critical">{w}</Text>)}
          </BlockStack>
        )}
      </BlockStack>
    </Card>
  );
}

function LaborEfficiency() {
  const navigate = useNavigate();
  const [count, setCount] = useState(6);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(null); // period start being recalculated
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [form, setForm] = useState({ mtlAnchor: '', nonMtlAnchor: '', factor: '' });
  // Two pay-period areas (2026-12-21, Hera): MTL stores / the others, each
  // with its own period start date — one list per area.
  const [area, setArea] = useState('MTL');
  const [saving, setSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await api('GET', `/api/labor/periods?area=${area}&count=${count}`));
    } catch (e) { setError(e.message); }
  }, [count, area]);
  useEffect(() => { load(); }, [load]);

  const recalc = async (start) => {
    setBusy(start);
    setError('');
    try {
      await api('POST', '/api/labor/recalc', { start, area });
      await load();
    } catch (e) { setError(e.message); } finally { setBusy(null); }
  };

  const openSettings = () => {
    setForm({
      mtlAnchor: data?.settings?.mtlAnchor || '',
      nonMtlAnchor: data?.settings?.nonMtlAnchor || '',
      factor: String(data?.settings?.factor ?? 1),
    });
    setSettingsError('');
    setSettingsOpen(true);
  };
  const saveSettings = async () => {
    setSaving(true);
    setSettingsError('');
    try {
      await api('PUT', '/api/labor/settings', { mtlAnchor: form.mtlAnchor, nonMtlAnchor: form.nonMtlAnchor, factor: Number(form.factor) });
      setSettingsOpen(false);
      await load();
    } catch (e) { setSettingsError(e.message); } finally { setSaving(false); }
  };

  return (
    <Page
      title="Labor Efficiency"
      backAction={{ onAction: () => navigate('/crm') }}
      secondaryActions={[{ content: 'Settings', onAction: openSettings, disabled: !data }]}
    >
      <BlockStack gap="400">
        {error && <Banner tone="critical" onDismiss={() => setError('')}>{error}</Banner>}
        <Text tone="subdued" variant="bodySm">
          {METRIC_HELP}. Labor cost = Connecteam wages{data && data.settings.factor !== 1 ? ` × ${data.settings.factor}` : ''}. Net sales = POS sales of the store (online not included). HQ is not included.
        </Text>
        <div style={{ display: 'flex', gap: 6 }}>
          {[{ id: 'MTL', label: 'MTL Area' }, { id: 'NON_MTL', label: 'Non-MTL' }].map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => { if (t.id !== area) { setData(null); setArea(t.id); } }}
              style={{
                border: 'none', borderRadius: 8, padding: '6px 14px', fontSize: 14, cursor: 'pointer',
                fontWeight: t.id === area ? 650 : 500,
                background: t.id === area ? '#303030' : '#e3e3e3', color: t.id === area ? '#fff' : '#303030',
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
        {!data ? (
          <InlineStack align="center"><Spinner /></InlineStack>
        ) : (
          <>
            {data.periods.map(p => (
              <PeriodCard key={p.start} p={p} onRecalc={recalc} busy={busy === p.start} />
            ))}
            <InlineStack align="center">
              <Button onClick={() => setCount(c => c + 6)}>Show earlier periods</Button>
            </InlineStack>
          </>
        )}
      </BlockStack>

      <Modal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        title="Labor Efficiency settings"
        primaryAction={{ content: 'Save', onAction: saveSettings, loading: saving, disabled: saving }}
        secondaryActions={[{ content: 'Cancel', onAction: () => setSettingsOpen(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            {settingsError && <Banner tone="critical">{settingsError}</Banner>}
            <TextField
              label="MTL Area — period start date"
              type="date"
              value={form.mtlAnchor}
              onChange={(v) => setForm(f => ({ ...f, mtlAnchor: v }))}
              helpText="Stores whose name starts with MTL. The first day of any two-week pay period; periods repeat every 14 days from it."
              autoComplete="off"
            />
            <TextField
              label="Non-MTL — period start date"
              type="date"
              value={form.nonMtlAnchor}
              onChange={(v) => setForm(f => ({ ...f, nonMtlAnchor: v }))}
              helpText="Every other store (OTT, QC, CAL, EDM…)."
              autoComplete="off"
            />
            <TextField
              label="Labor cost factor"
              type="number"
              step={0.01}
              value={form.factor}
              onChange={(v) => setForm(f => ({ ...f, factor: v }))}
              helpText="Labor cost = Connecteam wages × factor (e.g. 1.12 to add employer costs). 1.0 = wages only. Applies to every period."
              autoComplete="off"
            />
            <Text variant="bodySm" tone="subdued">
              After changing a start date, periods are recalculated tonight, or press Calculate on a period.
            </Text>
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}

export default LaborEfficiency;
