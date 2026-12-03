import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Page, BlockStack, InlineStack, Text, Banner, Card } from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import { getManagerLocation } from '../../accountMemory';
import { api, deadlineText, shortDate, SUBDUED, ConfirmBox } from '../warehouse/supplyShared';

// Store › Tasks › Store Supply (2026-11-09, Hera — claude/STORE_SUPPLY_SPEC.md).
// Left: WH's items by group (collapsible), + adds one to Selected. Right:
// Request with − / + qty (Max enforced) and ×. The list is a draft saved on
// the server (one per store, shared by every device). Since 2026-11-10
// (Hera) there is no Submit Request button: the draft is submitted
// automatically when the deadline closes (services/storeSupply.rollCycle), so
// the store can keep adding until then. A request submitted earlier (before
// this change) is still shown read-only until the deadline closes.
// 2026-12-03 (Hera — claude/STORE_SUPPLY_SUBMIT.md): the store submits by
// hand again. + adds an item to Request (autosaved, not submitted); Submit
// sends the Request items to WH (Supply Requests › Next Batch, so WH can
// prepare early) and moves them to Submitted, read-only. The store can submit
// more until the deadline; what it has not submitted stays in Request for the
// next cycle. Max is per cycle (what is still allowed after earlier submits).
// Look (2026-11-10, Hera): same as the other Hub pages — Polaris Card /
// Text / Button, 13 px text, thin card borders (not the mockup's sizes).

const GREEN = '#40d37f'; // + button (2026-11-10, Hera; was #008060)
const RED = '#d72c0d';

// more = some of this item was already submitted this cycle → "Max {n} more"
const subLine = (packSize, max, maxRed, more) => {
  const parts = [];
  if (packSize) parts.push(<span key="p">1 = {packSize}</span>);
  if (max != null) parts.push(<span key="m" style={maxRed ? { color: RED, fontWeight: 600 } : undefined}>Max {max}{more ? ' more' : ''}</span>);
  return parts.length ? parts.reduce((acc, p, i) => (i ? [...acc, <span key={`d${i}`}> · </span>, p] : [p]), []) : null;
};

const ROUND = {
  width: 26, height: 26, borderRadius: '50%', border: 'none', padding: 0, fontSize: 15, lineHeight: '26px',
  cursor: 'pointer', flex: '0 0 auto', touchAction: 'manipulation',
};

function Chevron({ open }) {
  return (
    <span aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, flex: '0 0 auto' }}>
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke={SUBDUED} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {open ? <path d="M3 9l4-4 4 4" /> : <path d="M3 5l4 4 4-4" />}
      </svg>
    </span>
  );
}

// Item card: like the Schedule's task cards — 1 px border, 13 px text.
const CARD = {
  position: 'relative', background: '#fff', border: '1px solid #c9cccf', borderRadius: 10, padding: '8px 10px',
  boxSizing: 'border-box', minHeight: 52, display: 'flex', alignItems: 'center', gap: 8, fontSize: 13,
};

function SelectedCard({ line, onQty, onRemove, more }) {
  const atMax = line.max != null && line.qty >= line.max;
  const [txt, setTxt] = useState(String(line.qty));
  useEffect(() => { setTxt(String(line.qty)); }, [line.qty]);
  const commit = (raw) => {
    let n = parseInt(raw, 10);
    if (!Number.isInteger(n) || n < 1) n = 1;
    if (line.max != null && n > line.max) n = line.max;
    setTxt(String(n));
    if (n !== line.qty) onQty(n);
  };
  return (
    // name on top; pack size / Max bottom-left, qty bottom-right
    <div style={{ ...CARD, flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
      <button type="button" aria-label="Remove" onClick={onRemove}
        style={{ position: 'absolute', top: 2, right: 4, border: 'none', background: 'none', color: RED, fontSize: 16, fontWeight: 600, cursor: 'pointer', padding: 2, lineHeight: 1 }}>×</button>
      <div style={{ fontWeight: 600, wordBreak: 'break-word', paddingRight: 18 }}>{line.name}</div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
      <div style={{ fontSize: 12, color: SUBDUED, minWidth: 0 }}>{subLine(line.packSize, line.max, atMax || line.capped, more)}</div>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: '0 0 auto' }}>
        <button type="button" aria-label="Less" disabled={line.qty <= 1} onClick={() => onQty(line.qty - 1)}
          style={{ ...ROUND, background: line.qty <= 1 ? '#efefef' : '#e3e3e3', color: line.qty <= 1 ? '#c4c4c4' : '#303030' }}>−</button>
        <input value={txt} inputMode="numeric" aria-label={`${line.name} qty`}
          onChange={(e) => setTxt(e.target.value.replace(/[^0-9]/g, ''))}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          style={{ width: 40, textAlign: 'center', font: 'inherit', fontSize: 13, fontWeight: 600, padding: '3px 2px', border: '1px solid #8a8a8a', borderRadius: 8 }} />
        <button type="button" aria-label="More" disabled={atMax} onClick={() => onQty(line.qty + 1)}
          style={{ ...ROUND, background: atMax ? '#efefef' : '#e3e3e3', color: atMax ? '#c4c4c4' : '#303030' }}>+</button>
      </span>
      </div>
    </div>
  );
}

function ManagerStoreSupply() {
  const navigate = useNavigate();
  const location = getManagerLocation() || '';
  const [view, setView] = useState(null);
  const [lines, setLines] = useState([]);        // draft: [{ itemId, name, packSize, max, qty, capped }]
  const [open, setOpen] = useState({});          // group id → expanded
  const [error, setError] = useState('');
  const [saveState, setSaveState] = useState(''); // '' | 'saving' | 'saved'
  const saveTimer = useRef(null);
  const pending = useRef(null);
  const [confirmSubmit, setConfirmSubmit] = useState(false); // Submit (2026-12-03)
  const [submitting, setSubmitting] = useState(false);

  const apply = useCallback((d) => {
    setView(d);
    // the Request area (not submitted yet) — 2026-12-03 always a draft list
    setLines((d.request && d.request.lines) || []);
    setOpen(prev => (Object.keys(prev).length || !d.groups || !d.groups.length ? prev : { [d.groups[0].id]: true }));
  }, []);

  const load = useCallback(async () => {
    if (!location) return;
    try { apply(await api('GET', `/store?location=${encodeURIComponent(location)}`)); } catch (e) { setError(e.message); }
  }, [location, apply]);
  useEffect(() => { load(); }, [load]);

  // Draft autosave (debounced); flushed when leaving the page.
  const flush = useCallback(async () => {
    clearTimeout(saveTimer.current);
    const body = pending.current;
    if (!body) return;
    pending.current = null;
    setSaveState('saving');
    try { await api('PUT', '/store/draft', body); setSaveState('saved'); } catch (e) { setError(e.message); setSaveState(''); if (e.status === 409) load(); }
  }, [load]);
  useEffect(() => () => { if (pending.current) { const b = pending.current; pending.current = null; fetch('/api/store-supply/store/draft', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), keepalive: true }); } }, []);
  const change = (next) => {
    setLines(next);
    pending.current = { location, lines: next.map(l => ({ itemId: l.itemId, qty: l.qty })) };
    setSaveState('saving');
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(flush, 600);
  };

  const back = () => { flush(); navigate('/manager?tab=tasks'); };

  // Submit (2026-12-03, Hera): sends the Request items (the list on screen,
  // so an autosave still waiting is included) and shows the page the server
  // returns: Request empty, the items under Submitted.
  const submit = async () => {
    clearTimeout(saveTimer.current);
    pending.current = null;
    setSubmitting(true);
    try {
      apply(await api('POST', '/store/submit', { location, lines: lines.map(l => ({ itemId: l.itemId, qty: l.qty })) }));
      setSaveState('');
      setConfirmSubmit(false);
    } catch (e) {
      setError(e.message);
      setConfirmSubmit(false);
      load();
    } finally { setSubmitting(false); }
  };

  if (!location) {
    return <Page title="Store Supply" backAction={{ onAction: back }}><Banner tone="warning">Please select a location on Manager Home first.</Banner></Page>;
  }
  if (!view) {
    return <Page title="Store Supply" backAction={{ onAction: back }}>{error ? <Banner tone="critical">{error}</Banner> : <InlineStack align="center"><Text tone="subdued">Loading...</Text></InlineStack>}</Page>;
  }

  const last = view.lastSubmission;
  // Submitted this cycle (read-only); was a "You have already submitted"
  // banner + read-only list replacing the page until 2026-12-03.
  const submittedLines = (view.submitted && view.submitted.lines) || [];
  const submittedQty = new Map();
  submittedLines.forEach(l => { if (l.itemId != null) submittedQty.set(l.itemId, (submittedQty.get(l.itemId) || 0) + l.qty); });
  const added = new Set(lines.map(l => l.itemId));

  return (
    <Page title="Store Supply" backAction={{ onAction: back }}>
      <style>{`
        .ss-cols { display: grid; grid-template-columns: minmax(0, 1fr) 1px minmax(0, 1fr); column-gap: 20px; align-items: start; }
        .ss-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
        @media (max-width: 767px) {
          .ss-cols { grid-template-columns: minmax(0, 1fr); row-gap: 20px; }
          .ss-divider { display: none; }
          .ss-grid { grid-template-columns: minmax(0, 1fr); }
        }
      `}</style>
      <BlockStack gap="400">
        {/* Deadline bar — a Polaris Card (2026-11-10, was a big grey box) */}
        <Card>
          <BlockStack gap="100">
            <InlineStack gap="200" blockAlign="center">
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="#2c6ecb" strokeWidth="1.6" aria-hidden="true">
                <rect x="3" y="4.5" width="14" height="12.5" rx="2" /><path d="M3 8.5h14M7 2.5v4M13 2.5v4" />
              </svg>
              <Text as="span">Current Deadline</Text>
              <Text as="span" fontWeight="semibold">{view.setUp ? deadlineText(view.deadline) : '—'}</Text>
            </InlineStack>
            <Text as="p" tone="subdued">
              Last Submission {last ? shortDate(last.at) : '—'}{last && last.auto ? ', automatically submitted due to cycle close.' : ''}
            </Text>
          </BlockStack>
        </Card>

        {error && <Banner tone="critical" onDismiss={() => setError('')}>{error}</Banner>}

        {!view.setUp ? (
          <Text tone="subdued">Store Supply is not open yet.</Text>
        ) : (
          <div className="ss-cols">
            {/* Items */}
            <BlockStack gap="400">
              {view.groups.length === 0 && <Text tone="subdued">No supplies to choose yet.</Text>}
              {view.groups.map(g => {
                const isOpen = !!open[g.id];
                return (
                  <BlockStack key={g.id} gap="200">
                    <button type="button" onClick={() => setOpen(o => ({ ...o, [g.id]: !o[g.id] }))}
                      style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', border: 'none', borderBottom: '1px solid #e3e3e3', background: 'none', padding: '4px 0', cursor: 'pointer', font: 'inherit', textAlign: 'left', color: '#303030' }}>
                      <Text variant="headingMd" as="span">{g.name}</Text>
                      <Chevron open={isOpen} />
                    </button>
                    {isOpen && (
                      g.items.length === 0 ? <Text tone="subdued">No items.</Text> : (
                        <div className="ss-grid">
                          {g.items.map(it => {
                            const isAdded = added.has(it.id);
                            // Out of Stock (2026-11-10, Hera): greyed like an added
                            // item, "Out of Stock" instead of the pack size, can't
                            // be requested; the server lists them last.
                            const out = it.status === 'out_of_stock';
                            // Max used up by this cycle's submits (2026-12-03)
                            const full = !out && it.max === 0;
                            const grey = isAdded || out || full;
                            return (
                              <div key={it.id} style={{ ...CARD, ...(grey ? { background: 'transparent', borderColor: '#e3e3e3' } : {}) }}>
                                <div style={{ flex: 1, minWidth: 0, color: grey ? '#8a8a8a' : '#303030' }}>
                                  <div style={{ fontWeight: 600, wordBreak: 'break-word' }}>{it.name}</div>
                                  <div style={{ fontSize: 12, color: grey ? '#b5b5b5' : SUBDUED }}>{out ? 'Out of Stock' : subLine(it.packSize, it.maxTotal != null ? it.maxTotal : it.max)}</div>
                                </div>
                                {out ? null : full ? (
                                  <span style={{ color: '#8a8a8a', fontSize: 12 }}>Max reached</span>
                                ) : isAdded ? (
                                  <span style={{ color: '#8a8a8a', fontSize: 12 }}>Added</span>
                                ) : (
                                  <button type="button" aria-label={`Add ${it.name}`}
                                    onClick={() => change([...lines, { itemId: it.id, name: it.name, packSize: it.packSize, max: it.max, qty: 1 }])}
                                    // an SVG plus, centred exactly in the circle (the text "+" sat low)
                                    style={{ ...ROUND, width: 28, height: 28, background: GREEN, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                                    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M2 8h12" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" /></svg>
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )
                    )}
                  </BlockStack>
                );
              })}
            </BlockStack>

            <div className="ss-divider" style={{ background: '#e3e3e3', alignSelf: 'stretch', minHeight: 200 }} />

            {/* Selected */}
            <BlockStack gap="200">
              {/* "Selected" → "Request" (2026-11-10, Hera). Submit button back on
                  2026-12-03 (Hera), top-right, black. */}
              <BlockStack gap="100">
                <InlineStack align="space-between" blockAlign="center" gap="200">
                  <InlineStack gap="200" blockAlign="center">
                    <Text variant="headingMd" as="span">Request</Text>
                    {saveState && <span style={{ fontSize: 12, color: SUBDUED }}>{saveState === 'saving' ? 'Saving...' : 'Saved'}</span>}
                  </InlineStack>
                  <button type="button" disabled={lines.length === 0 || submitting} onClick={() => setConfirmSubmit(true)}
                    style={{
                      border: 'none', borderRadius: 8, padding: '7px 18px', font: 'inherit', fontSize: 13, fontWeight: 650,
                      background: lines.length === 0 ? '#d4d4d4' : '#000', color: '#fff',
                      cursor: lines.length === 0 ? 'default' : 'pointer', touchAction: 'manipulation',
                    }}>Submit</button>
                </InlineStack>
                {/* was "Full request will be submitted automatically at the deadline. If you have urgent need, contact warehouse directly." (until 2026-12-03) */}
                <Text as="p" tone="subdued">You can always add new request and Submit for current supply cycle (until next deadline), once submitted, you can not modify it.</Text>
              </BlockStack>
              {lines.length === 0 ? (
                <Text tone="subdued">Nothing selected yet. Tap + on an item to add it.</Text>
              ) : (
                <div className="ss-grid">
                  {lines.map((l, i) => (
                    <SelectedCard key={l.itemId} line={l} more={submittedQty.has(l.itemId)}
                      onQty={(n) => change(lines.map((x, j) => (j === i ? { ...x, qty: n, capped: false } : x)))}
                      onRemove={() => change(lines.filter((_, j) => j !== i))} />
                  ))}
                </div>
              )}

              {/* Submitted this cycle (2026-12-03, Hera) — read-only */}
              {submittedLines.length > 0 && (
                <BlockStack gap="200">
                  <div style={{ marginTop: 12 }}><Text variant="headingMd" as="h3">Submitted</Text></div>
                  <div className="ss-grid">
                    {submittedLines.map(l => (
                      <div key={`${l.itemId}-${l.name}`} style={CARD}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 600, wordBreak: 'break-word' }}>{l.name}</div>
                          {l.packSize && <div style={{ fontSize: 12, color: SUBDUED }}>1 = {l.packSize}</div>}
                        </div>
                        <span style={{ fontWeight: 650, fontSize: 16 }}>{l.qty}</span>
                      </div>
                    ))}
                  </div>
                </BlockStack>
              )}
            </BlockStack>
          </div>
        )}
      </BlockStack>

      <ConfirmBox open={confirmSubmit} busy={submitting} title="Submit Request?" confirmLabel="Submit"
        onCancel={() => setConfirmSubmit(false)} onConfirm={submit}>
        {lines.length} item{lines.length === 1 ? '' : 's'} will be sent to the warehouse. Once submitted, you can not modify them.
      </ConfirmBox>

      <div className="mobile-bottom-safe-area" aria-hidden="true" />
    </Page>
  );
}

export default ManagerStoreSupply;
