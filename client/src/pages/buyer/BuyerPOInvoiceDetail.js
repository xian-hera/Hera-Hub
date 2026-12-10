import React, { useState, useEffect } from 'react';
import {
  Page, Layout, Card, BlockStack, InlineStack, Text, Badge, Banner, Spinner, Modal, TextField
} from '@shopify/polaris';
import { useNavigate, useParams } from 'react-router-dom';
import InfoTooltip from '../../components/InfoTooltip';
import { useDD, poEntries, poPb, DDList, PBGreyPill } from '../shared/ddPill';
import { LineNoteIcon, LineNoteHover } from '../shared/lineNote';

// 2026-10-16 (Hera): money shown with thousands separators, e.g. 111,791.63.
const fmtMoney = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Adjustment shown under the Subtotal in every status (2026-12-10, Hera — the
// entered adjustment was only visible in the Pending-only CSV card, so once
// sent to the store nobody could see it). Before = Σ qty × cost before
// adjustment; Adjustment = Subtotal − Before (CAD), plus what was entered.
function AdjustmentLine({ items, subtotalCad, type, value, isUsd }) {
  if (!type) return null;
  const before = items.reduce((sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.cost_before_adjustment) || 0), 0);
  const delta = subtotalCad - before;
  const sign = (n) => (n < 0 ? '\u2212' : '+');
  const v = Number(value);
  const entered = type === 'percentage'
    ? ` (${sign(v)}${Math.abs(v)}%)`
    : (isUsd ? ` (${sign(v)}USD$${fmtMoney(Math.abs(v))} entered)` : '');
  return (
    <InlineStack align="end">
      <Text variant="bodySm" tone="subdued" as="span">
        Before adjustment CAD${fmtMoney(before)}{'\u00A0\u00A0\u00A0'}Adjustment {sign(delta)}CAD${fmtMoney(Math.abs(delta))}{entered}
      </Text>
    </InlineStack>
  );
}

const EFFECTIVE_COST_TOOLTIP_USD = `actual cost = invoice cost + adjustment + unit discount + converted to CAD`;
const EFFECTIVE_COST_TOOLTIP_CAD = `actual cost = invoice cost + adjustment + unit discount`;

// Filename for Export PDF downloads (item 4): {PO number}_{supplier}_
// {receiving location}_{date}.pdf — supplier's spaces become "-", and date
// is the buyer's manually-entered Invoice Date (stored as YYYY-MM-DD)
// reformatted to yymmdd, yy being the last 2 digits of the year.
function buildExportFilename(poNumberPart, supplierName, locationVal, dateStr) {
  const supplierPart = (supplierName || '').trim().replace(/\s+/g, '-');
  let datePart = '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').slice(0, 10));
  if (m) datePart = `${m[1].slice(2)}${m[2]}${m[3]}`;
  return `${poNumberPart || 'invoice'}_${supplierPart}_${locationVal || ''}_${datePart}.pdf`;
}

function BuyerPOInvoiceDetail() {
  const navigate = useNavigate();
  const { invoiceId } = useParams();
  // DD pills + grey PB pill next to the status pill (2026-10-21, Hera — claude/SCHEDULER_FEATURE_SPEC.md §7).
  const dd = useDD({ poIds: invoiceId ? [invoiceId] : [] });

  const [invoice, setInvoice] = useState(null);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exportingPdf, setExportingPdf] = useState(false);
  // Which stored cost field ('invoice_cost' | 'effective_cost') to compare
  // against Supplier cost for the highlight treatment — configured in
  // Settings, separately per supplier currency. Read at render time, so a
  // Settings change immediately changes how this already-committed invoice
  // is displayed too.
  const [costComparison, setCostComparison] = useState({ cad: 'invoice_cost', usd: 'invoice_cost' });

  // Undo commit (2026-10-09, Hera) — reverses this invoice's Shopify changes
  // (inventory, cost) and returns it to its pre-commit status. The button only
  // shows for invoices flagged `undoable` by the server. Requires typing
  // CONFIRM; the undo itself runs in the background on the server, so this
  // page polls while invoice.undoing is true and, once the invoice is no
  // longer a committed one (GET /committed/:id → 404), moves to its pending
  // detail page.
  const [undoModalOpen, setUndoModalOpen] = useState(false);
  // Note (2026-11-26, Hera): the store's reply (and Purchasing's own note)
  // stay on a committed/archived invoice — shown read-only here.
  const [noteModalOpen, setNoteModalOpen] = useState(false);
  const [undoConfirmText, setUndoConfirmText] = useState('');
  const [startingUndo, setStartingUndo] = useState(false);
  const undoing = !!(invoice && invoice.undoing);

  useEffect(() => {
    if (!undoing) return;
    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/po-invoices/committed/${invoiceId}`);
        if (res.status === 404) {
          navigate(`/buyer/po-receiving/pending/${invoiceId}`, { replace: true });
          return;
        }
        const data = await res.json();
        if (res.ok) {
          setInvoice(data.invoice);
          setItems(data.items);
        }
      } catch (e) { /* keep polling */ }
    }, 1500);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undoing, invoiceId]);

  const handleUndoCommit = async () => {
    setStartingUndo(true);
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/committed/${invoiceId}/undo`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setUndoModalOpen(false);
      setUndoConfirmText('');
      setInvoice(prev => ({ ...prev, undoing: true, undo_error: null }));
    } catch (e) {
      setError(e.message);
      setUndoModalOpen(false);
      setUndoConfirmText('');
    } finally {
      setStartingUndo(false);
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`/api/po-invoices/committed/${invoiceId}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setInvoice(data.invoice);
        setItems(data.items);
      } catch (e) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    })();
    fetch('/api/po-settings/cost-comparison')
      .then(r => r.json())
      .then(data => setCostComparison({ cad: data.cad || 'invoice_cost', usd: data.usd || 'invoice_cost' }))
      .catch(() => {});
  }, [invoiceId]);

  // Back (top-left) returns to Purchase Order List, the page this detail is
  // opened from (2026-09-29, Hera). Delete goes back there too.
  const handleDelete = async () => {
    if (!window.confirm('Delete this invoice record? This only removes the local history — it does not reverse the Shopify inventory or cost changes already made. This cannot be undone.')) return;
    try {
      const res = await fetch(`/api/po-invoices/committed/${invoiceId}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('Delete failed');
      navigate('/buyer/po-receiving/commit-later');
    } catch (e) {
      setError(e.message);
    }
  };

  const handleExportPdf = async () => {
    if (!invoiceId) return;
    setExportingPdf(true);
    setError('');
    try {
      const res = await fetch(`/api/po-invoices/${invoiceId}/export-pdf`);
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = buildExportFilename(
        invoice && (invoice.po_number || invoice.invoice_number),
        invoice && invoice.supplier_name,
        invoice && invoice.location,
        invoice && invoice.invoice_date
      );
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.message);
    } finally {
      setExportingPdf(false);
    }
  };

  if (loading) {
    return (
      <Page title="Invoice" backAction={{ onAction: () => navigate('/buyer/po-receiving/commit-later') }}>
        <Layout><Layout.Section><InlineStack align="center"><Spinner /></InlineStack></Layout.Section></Layout>
      </Page>
    );
  }
  if (!invoice) {
    return (
      <Page title="Invoice" backAction={{ onAction: () => navigate('/buyer/po-receiving/commit-later') }}>
        <Layout><Layout.Section>{error && <Banner tone="critical">{error}</Banner>}</Layout.Section></Layout>
      </Page>
    );
  }

  const isUsdSupplier = invoice.supplier_currency === 'USD';

  // Comparison only ever happens when BOTH Invoice cost and Supplier cost are
  // real values — a row with no CSV cost (fallback-derived, raw_cost null)
  // is never compared/highlighted, regardless of which field Settings has
  // configured for this currency to compare against.
  const isHighlighted = (it) => {
    if (it.raw_cost === null || it.raw_cost === undefined) return false;
    if (it.supplier_cost_raw === null || it.supplier_cost_raw === undefined) return false;
    const mode = isUsdSupplier ? costComparison.usd : costComparison.cad;
    const compareField = mode === 'effective_cost' ? it.effective_cost : it.raw_cost;
    if (compareField === null || compareField === undefined) return false;
    return Number(compareField).toFixed(2) !== Number(it.supplier_cost_raw).toFixed(2);
  };

  // Committed qty — the quantity actually applied to Shopify at commit time:
  // the manager's store count when this item went through store counting,
  // otherwise the original invoice quantity unchanged (same actualQty
  // fallback commitInvoice() itself uses). store_count is never cleared once
  // a committed item has it, so this stays accurate for the item's whole
  // history.
  const committedQty = (it) => (it.store_count !== null && it.store_count !== undefined) ? it.store_count : it.quantity;
  // A row whose committed qty ended up different from the original invoice
  // quantity — same red-bold-value / light-red-row treatment, and same
  // below-cost-mismatch sort/highlight priority, as the store_counted
  // mismatch styling on the pending invoice page.
  const isQtyMismatch = (it) => Number(committedQty(it)) !== Number(it.quantity);

  // Priority: missing SKU first (shouldn't occur on a committed invoice, but
  // kept for consistency with the Import page's ordering), then a cost
  // mismatch highlighted row, then a committed-qty mismatch (lower priority
  // than cost — a row that's both stays sorted/highlighted as a cost
  // mismatch), then everything else.
  const sortedItems = [...items].sort((a, b) => {
    const missingDiff = (b.is_missing ? 1 : 0) - (a.is_missing ? 1 : 0);
    if (missingDiff !== 0) return missingDiff;
    const costDiff = (isHighlighted(b) ? 1 : 0) - (isHighlighted(a) ? 1 : 0);
    if (costDiff !== 0) return costDiff;
    return (isQtyMismatch(b) ? 1 : 0) - (isQtyMismatch(a) ? 1 : 0);
  });
  const subtotalCad = items.reduce((sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.effective_cost) || 0), 0);
  // USD subtotal (2026-10-16, Hera): the USD equivalent of the CAD subtotal
  // (CAD ÷ FX rate). Was: sum of quantity × Invoice Cost only (0.00 when
  // Invoice Cost is empty).
  const usdFx = Number(invoice.fx_rate) || 0;
  const subtotalUsd = isUsdSupplier && usdFx > 0 ? subtotalCad / usdFx : null;
  // The Unit Discount column only shows when the CSV had one (some item has a value).
  const showUnitDiscount = items.some(it => String(it.unit_discount_raw ?? '').trim() !== '');

  return (
    <Page
      title={invoice.po_number || invoice.invoice_number}
      titleMetadata={
        <InlineStack gap="150" blockAlign="center" wrap>
          <Badge tone="success">committed</Badge>
          {invoice.is_promotional && <Badge>Promotional</Badge>}
          <DDList entries={poEntries(dd, invoiceId)} />
          <PBGreyPill pb={poPb(dd, invoiceId)} />
        </InlineStack>
      }
      backAction={{ onAction: () => navigate('/buyer/po-receiving/commit-later') }}
      secondaryActions={[
        // Left of Export PDF. Only for invoices committed after Undo shipped
        // (server flag `undoable`); while an undo runs it shows as busy.
        ...((invoice.undoable || undoing) ? [{
          content: undoing ? 'Undoing...' : 'Undo commit',
          onAction: () => { setUndoConfirmText(''); setUndoModalOpen(true); },
          loading: undoing,
          disabled: undoing,
        }] : []),
        // Note (2026-11-26) — only when the invoice has one, read-only.
        ...((invoice.buyer_note || invoice.manager_note) ? [{
          content: 'Note •',
          onAction: () => setNoteModalOpen(true),
        }] : []),
        { content: 'Export PDF', onAction: handleExportPdf, loading: exportingPdf, disabled: exportingPdf },
        { content: 'Delete', destructive: true, onAction: handleDelete },
      ]}
    >
      <Layout>
        <Layout.Section>
          <BlockStack gap="300">
            {error && <Banner tone="critical" onDismiss={() => setError('')}>{error}</Banner>}

            {undoing && (
              <Banner tone="info">Undoing this commit... It is OK to leave this page.</Banner>
            )}
            {!undoing && invoice.undo_error && (
              <Banner tone="critical">
                <div style={{ whiteSpace: 'pre-line' }}>
                  Undo failed: {invoice.undo_error}
                  {'\n'}Click Undo commit to continue. Line items that were already reversed will not be reversed again.
                </div>
              </Banner>
            )}

            {invoice.invoice_number && (
              <Text tone="subdued" variant="bodySm">Invoice Number: {invoice.invoice_number}</Text>
            )}

            <InlineStack gap="500" wrap>
              <Text>{invoice.supplier_name}</Text>
              <Text tone="subdued">{invoice.supplier_currency}</Text>
              <Text tone="subdued">{invoice.supplier_currency === 'USD' ? invoice.fx_rate : '/'}</Text>
              <Text tone="subdued">{(invoice.product_types || []).join(', ')}</Text>
              <Text tone="subdued">{invoice.location}</Text>
              {invoice.invoice_date && (
                <Text tone="subdued">{String(invoice.invoice_date).slice(0, 10)}</Text>
              )}
            </InlineStack>
            {invoice.adjustment_type && (
              <Text tone="subdued">
                Adjustment: {invoice.adjustment_type === 'percentage' ? `${invoice.adjustment_value}%` : `$${invoice.adjustment_value}`}
              </Text>
            )}

            <Card>
              <BlockStack gap="200">
                <InlineStack align="end">
                  <Text variant="bodyMd" as="span">
                    Subtotal{subtotalUsd !== null ? ` USD$${fmtMoney(subtotalUsd)}` : ''}
                    {'\u00A0\u00A0\u00A0'}
                    <span style={{ fontWeight: 700 }}>CAD${fmtMoney(subtotalCad)}</span>
                  </Text>
                </InlineStack>
                <AdjustmentLine items={items} subtotalCad={subtotalCad} isUsd={isUsdSupplier}
                  type={invoice.adjustment_type} value={invoice.adjustment_value} />
                {/* Store line-item notes (2026-10-22): hover a row with a note → its text. */}
                <LineNoteHover>
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                    <thead>
                      <tr style={{ borderBottom: '2px solid #e1e3e5' }}>
                        {/* Column order (2026-10-21, Hera), same as the pending-invoice
                            page: SKU, Name, Supplier ID (was Product ID), Invoice Cost,
                            [Unit Discount], Actual Cost (was Effective Cost), List Cost
                            (was Supplier Cost), Qty, then Committed qty. */}
                        {['SKU', 'Name', 'Supplier ID'].map(h => (
                          <th key={h} style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>{h}</th>
                        ))}
                        <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Invoice Cost</th>
                        {showUnitDiscount && (
                          <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Unit Discount</th>
                        )}
                        <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>
                          <InfoTooltip text={isUsdSupplier ? EFFECTIVE_COST_TOOLTIP_USD : EFFECTIVE_COST_TOOLTIP_CAD}>
                            Actual Cost
                          </InfoTooltip>
                        </th>
                        <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>List Cost</th>
                        <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Qty</th>
                        <th style={{ padding: '8px 10px', textAlign: 'left', color: '#6d7175' }}>Committed qty</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedItems.map((it) => {
                        const highlighted = isHighlighted(it);
                        const compareMode = isUsdSupplier ? costComparison.usd : costComparison.cad;
                        const hasRawCost = it.raw_cost !== null && it.raw_cost !== undefined;
                        const hasEffectiveCost = it.effective_cost !== null && it.effective_cost !== undefined;
                        const rawCostCad = isUsdSupplier && hasRawCost ? Number(it.raw_cost) * Number(invoice.fx_rate || 1) : null;
                        const showStrike = isUsdSupplier && rawCostCad !== null && hasEffectiveCost
                          && rawCostCad.toFixed(2) !== Number(it.effective_cost).toFixed(2);
                        const qtyMismatch = isQtyMismatch(it);
                        // Cost mismatch (yellow) always wins when a row is both —
                        // the committed-qty mismatch still gets its red bold
                        // value, just not the row-wide highlight color.
                        const rowBackground = highlighted ? '#fff8e1' : (qtyMismatch ? '#fdeceb' : undefined);
                        return (
                          <tr key={it.id} data-line-note={it.line_note || undefined} style={{ borderBottom: '1px solid #f1f1f1', background: rowBackground }}>
                            <td style={{ padding: '10px' }}>{it.sku}</td>
                            <td style={{ padding: '10px' }}>{it.name}</td>
                            <td style={{ padding: '10px' }}>{it.code}</td>
                            <td style={{ padding: '10px', fontWeight: highlighted && compareMode === 'invoice_cost' ? 'bold' : undefined }}>
                              {hasRawCost ? Number(it.raw_cost).toFixed(2) : '—'}
                            </td>
                            {showUnitDiscount && (
                              <td style={{ padding: '10px' }}>{String(it.unit_discount_raw ?? '').trim() || '—'}</td>
                            )}
                            <td style={{ padding: '10px', fontWeight: highlighted && compareMode === 'effective_cost' ? 'bold' : undefined }}>
                              {!hasEffectiveCost ? (
                                <Text tone="critical">missing</Text>
                              ) : (
                                <>
                                  {showStrike && (
                                    <span style={{ textDecoration: 'line-through', color: '#8c9196', fontSize: '11px', marginRight: '6px' }}>
                                      {rawCostCad.toFixed(2)}
                                    </span>
                                  )}
                                  {Number(it.effective_cost).toFixed(2)}
                                </>
                              )}
                            </td>
                            <td style={{ padding: '10px', fontWeight: highlighted ? 'bold' : undefined }}>
                              {it.supplier_cost_raw !== null && it.supplier_cost_raw !== undefined ? Number(it.supplier_cost_raw).toFixed(2) : '—'}
                            </td>
                            <td style={{ padding: '10px' }}>{it.quantity}</td>
                            <td style={{
                              padding: '10px',
                              color: qtyMismatch ? '#d72c0d' : undefined,
                              fontWeight: qtyMismatch ? 700 : undefined,
                            }}>
                              {committedQty(it)}
                              <LineNoteIcon note={it.line_note} />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                </LineNoteHover>
              </BlockStack>
            </Card>
          </BlockStack>
        </Layout.Section>
      </Layout>

      {/* Read-only Note (2026-11-26, Hera) — same layout as the Note modal on
          the open invoice page, without Add / Delete. */}
      <Modal
        open={noteModalOpen}
        onClose={() => setNoteModalOpen(false)}
        title="Note"
        secondaryActions={[{ content: 'Close', onAction: () => setNoteModalOpen(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            {invoice.buyer_note && (
              <BlockStack gap="100">
                <Text variant="bodySm" tone="subdued">Your note{invoice.buyer_note_at ? ` — ${new Date(invoice.buyer_note_at).toLocaleString()}` : ''}</Text>
                <Text>{invoice.buyer_note}</Text>
              </BlockStack>
            )}
            {invoice.manager_note && (
              <BlockStack gap="100">
                <Text variant="bodySm" tone="subdued">Manager reply{invoice.manager_note_at ? ` — ${new Date(invoice.manager_note_at).toLocaleString()}` : ''}</Text>
                <Text>{invoice.manager_note}</Text>
              </BlockStack>
            )}
          </BlockStack>
        </Modal.Section>
      </Modal>

      <Modal
        open={undoModalOpen}
        onClose={() => { if (!startingUndo) setUndoModalOpen(false); }}
        title="Undo this commit?"
        primaryAction={{
          content: 'Undo commit',
          destructive: true,
          onAction: handleUndoCommit,
          loading: startingUndo,
          disabled: undoConfirmText !== 'CONFIRM' || startingUndo,
        }}
        secondaryActions={[{ content: 'Cancel', onAction: () => setUndoModalOpen(false), disabled: startingUndo }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <Text>
              This will subtract the inventory this commit added in Shopify, restore each SKU's cost to what it was
              before the commit (even if it has changed since), and return this invoice to its status before it was
              committed ({String(invoice.status_before_commit || 'pending').replace(/_/g, ' ')}).
            </Text>
            <Text>Type CONFIRM to proceed.</Text>
            <TextField
              label="" labelHidden autoComplete="off"
              value={undoConfirmText} onChange={setUndoConfirmText}
              placeholder="CONFIRM"
            />
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}

export default BuyerPOInvoiceDetail;
