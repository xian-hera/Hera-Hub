// Store › Labor Efficiency (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
// This store's last complete two-week period and the one before it.
// 2026-12-21 (Hera): SPLH removed; Quarter card = Labor % of the calendar
// quarter to date, previous full quarter on hover / tap.
import React, { useState, useEffect } from 'react';
import { Page, Card, BlockStack, InlineStack, Text, Banner, Spinner } from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import { getManagerLocation } from '../../accountMemory';
import { periodLabel, fmtMoney, fmtHours, fmtPct, METRIC_HELP, QUARTER_HELP, QuarterValue } from '../crm/laborShared';

function Stat({ label, value, sub, big }) {
  return (
    <div style={{ minWidth: 120 }}>
      <Text tone="subdued" variant="bodySm">{label}</Text>
      <div style={{ fontSize: big ? 26 : 18, fontWeight: 650, lineHeight: big ? '34px' : '26px' }}>{value}</div>
      {sub}
    </div>
  );
}

// Change vs the previous period; for Labor % lower is better (unit '$' was for SPLH, no longer shown).
function Change({ cur, prev, lowerIsBetter, unit }) {
  if (cur == null || prev == null) return null;
  const diff = cur - prev;
  if (Math.abs(diff) < 0.005) return <Text tone="subdued" variant="bodySm">same as before</Text>;
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  const txt = unit === '%' ? `${diff > 0 ? '+' : '−'}${Math.abs(diff).toFixed(1)} pts` : `${diff > 0 ? '+' : '−'}$${Math.abs(diff).toFixed(2)}`;
  return <span style={{ fontSize: 13, color: good ? '#0c7a43' : '#c5280c' }}>{txt} vs previous</span>;
}

function PeriodBox({ title, p, prev }) {
  const r = p && p.rows[0];
  const q = prev && prev.rows[0];
  return (
    <Card>
      <BlockStack gap="300">
        <BlockStack gap="050">
          <Text variant="headingMd" as="h3">{title}</Text>
          {p && <Text tone="subdued">{periodLabel(p.start, p.end)}</Text>}
        </BlockStack>
        {!p || !p.calculatedAt ? (
          <Text tone="subdued">Not calculated yet.</Text>
        ) : !r ? (
          <Text tone="subdued">No data for this store in this period.</Text>
        ) : (
          <InlineStack gap="600" wrap blockAlign="start">
            <Stat big label="Labor %" value={fmtPct(r.laborPct)} sub={q && <Change cur={r.laborPct} prev={q.laborPct} lowerIsBetter unit="%" />} />
            <Stat label="Labor cost" value={fmtMoney(r.laborCost)} />
            <Stat label="Net sales" value={fmtMoney(r.netSales)} />
            <Stat label="Hours" value={fmtHours(r.hours)} />
          </InlineStack>
        )}
      </BlockStack>
    </Card>
  );
}

function ManagerLaborEfficiency() {
  const navigate = useNavigate();
  const location = getManagerLocation() || '';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!location) return;
    fetch(`/api/labor/store?location=${encodeURIComponent(location)}`)
      .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Could not load'); return d; })
      .then(setData)
      .catch(e => setError(e.message));
  }, [location]);

  const back = () => navigate('/manager');
  if (!location) {
    return <Page title="Labor Efficiency" backAction={{ onAction: back }}><Banner tone="warning">Please select a location on Manager Home first.</Banner></Page>;
  }
  const [latest, previous] = data ? data.periods : [];
  return (
    <Page title="Labor Efficiency" subtitle={location} backAction={{ onAction: back }}>
      <BlockStack gap="400">
        {error && <Banner tone="critical">{error}</Banner>}
        {!data && !error ? (
          <InlineStack align="center"><Spinner /></InlineStack>
        ) : data && (
          <>
            <PeriodBox title="Latest period" p={latest} prev={previous} />
            <PeriodBox title="Previous period" p={previous} />
            {data.quarter && (
              <Card>
                <BlockStack gap="200">
                  <BlockStack gap="050">
                    <Text variant="headingMd" as="h3">Quarter %</Text>
                    <Text tone="subdued">
                      Quarter to date: {periodLabel(data.quarter.current.start, data.quarter.current.dataEnd || data.quarter.current.start)}
                    </Text>
                  </BlockStack>
                  {!data.quarter.current.calculatedAt ? (
                    <Text tone="subdued">Not calculated yet.</Text>
                  ) : (
                    <div>
                      <QuarterValue big quarter={data.quarter} pick={(qq) => qq.byLocation[location]} />
                      <div style={{ marginTop: 4 }}><Text tone="subdued" variant="bodySm">Tap (or hover) to see the previous full quarter.</Text></div>
                    </div>
                  )}
                </BlockStack>
              </Card>
            )}
            <Text tone="subdued" variant="bodySm">{METRIC_HELP}. {QUARTER_HELP}. Net sales = this store&apos;s POS sales.</Text>
          </>
        )}
      </BlockStack>
    </Page>
  );
}

export default ManagerLaborEfficiency;
