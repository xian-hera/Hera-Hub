// Store → New Arrival (2026-09-29, Hera). Spec: claude/STORE_NEW_ARRIVAL_FEATURE.md
// Two tabs: products already in stock at this store ("Available in store")
// and products not stocked here yet ("Incoming"). One card per product type
// (A→Z), newest first inside a card. Tap the picture to see it large; tap
// anywhere to close.
// Since 2026-10-07 New Arrival is per SKU, but SKUs are always shown under
// their product (Hera, rev.): picture, vendor, title, then one line per new
// SKU — "└ Color Blonde  Length 20"" with its own New until. A product whose
// SKUs are split shows up in both tabs with only that tab's SKUs. Products
// without options show New until on the product line, as before.
// 2026-12-04 (Hera): the page got very long. Each type card now starts
// folded — only its first product shows, with "Show all N products" to
// unfold (header click too) — and each product's SKU lines start folded
// behind "N variants" (a product with a single SKU line shows it as before).
import React, { useState, useEffect, useCallback } from 'react';
import { Page, Card, BlockStack, InlineStack, Text, Tabs, Banner, Spinner, Divider, Box } from '@shopify/polaris';
import { useNavigate } from 'react-router-dom';
import { getManagerLocation } from '../../accountMemory';

const TABS = [
  { id: 'available', content: 'Available in store', note: 'Products below should be attached the NEW tag on their price tag.' },
  { id: 'incoming', content: 'Incoming', note: 'Products below are not stocked in your store yet.' },
];

function NewUntil({ value }) {
  return (
    <span style={{ whiteSpace: 'nowrap' }}>
      <Text variant="bodySm" as="span" tone="subdued">New until </Text>
      <Text variant="bodySm" as="span" fontWeight="semibold">{value || 'TBD'}</Text>
    </span>
  );
}

// One line per new SKU under the product (2026-10-07).
function VariantLine({ v }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '4px 0' }}>
      <span style={{ color: '#6d7175', flex: '0 0 auto' }}>└</span>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexWrap: 'wrap', columnGap: 14, rowGap: 2 }}>
        {v.options.map((o, i) => (
          <span key={i} style={{ wordBreak: 'break-word' }}>
            <Text variant="bodyMd" as="span" fontWeight="semibold">{o.name}</Text>
            <Text variant="bodyMd" as="span">{' '}{o.value}</Text>
          </span>
        ))}
      </div>
      <NewUntil value={v.newUntil} />
    </div>
  );
}

// Chevron for the fold toggles (2026-12-04).
function Chevron({ open }) {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="#6d7175" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: '0 0 auto' }}>
      {open ? <path d="M3 9l4-4 4 4" /> : <path d="M3 5l4 4 4-4" />}
    </svg>
  );
}

const LINK_BTN = {
  border: 'none', background: 'none', padding: '4px 0', cursor: 'pointer', font: 'inherit', color: '#005bd3',
  display: 'inline-flex', alignItems: 'center', gap: 6, touchAction: 'manipulation',
};

// New until of folded SKU lines: one date, or earliest – latest.
function newUntilRange(variants) {
  const ds = variants.map(v => v.newUntil).filter(Boolean).sort();
  if (!ds.length) return 'TBD';
  return ds[0] === ds[ds.length - 1] ? ds[0] : `${ds[0]} – ${ds[ds.length - 1]}`;
}

function ProductRow({ item, onOpenImage, first }) {
  const variants = item.hasOptions ? (item.variants || []) : [];
  // SKU lines folded by default (2026-12-04, Hera); one line needs no fold.
  const [open, setOpen] = useState(false);
  const foldable = variants.length > 1;
  return (
    <div style={{ padding: '12px 0', borderTop: first ? 'none' : '1px solid #e1e3e5' }}>
    <div style={{ display: 'flex', gap: 12 }}>
      <button
        type="button"
        onClick={() => item.imageUrl && onOpenImage(item)}
        aria-label={item.imageUrl ? `View picture of ${item.title}` : 'No picture'}
        style={{
          width: 64, height: 64, flex: '0 0 64px', padding: 0, border: '1px solid #e1e3e5', borderRadius: 8,
          background: '#f6f6f7', overflow: 'hidden', cursor: item.imageUrl ? 'pointer' : 'default',
        }}
      >
        {item.thumbUrl
          ? <img src={item.thumbUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
          : <span style={{ fontSize: 11, color: '#8c9196' }}>No image</span>}
      </button>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {item.vendor && <Text variant="bodySm" tone="subdued">{item.vendor}</Text>}
        <div style={{ wordBreak: 'break-word' }}><Text variant="bodyMd" fontWeight="semibold">{item.title}</Text></div>
        {!item.hasOptions && (
          <div style={{ marginTop: 'auto', paddingTop: 4, textAlign: 'right' }}>
            <Text variant="bodySm" as="span" tone="subdued">New until </Text>
            <Text variant="bodySm" as="span" fontWeight="semibold">{item.newUntil || 'TBD'}</Text>
          </div>
        )}
      </div>
    </div>
    {variants.length > 0 && (
      // Lines start under the title (64px picture + 12px gap).
      <div style={{ paddingLeft: 76, marginTop: 6 }}>
        {foldable && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} style={{ ...LINK_BTN, flex: 1, minWidth: 0 }}>
              <span>{open ? 'Hide' : 'Show'} {variants.length} variants</span>
              <Chevron open={open} />
            </button>
            {!open && <NewUntil value={newUntilRange(variants)} />}
          </div>
        )}
        {(!foldable || open) && variants.map(v => <VariantLine key={v.id} v={v} />)}
      </div>
    )}
    </div>
  );
}

function ManagerNewArrival() {
  const navigate = useNavigate();
  const location = getManagerLocation();
  const [tab, setTab] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [image, setImage] = useState(null); // item whose picture is open
  // Type cards unfolded, per tab ("available:BRAID" → true); all start folded (2026-12-04).
  const [openTypes, setOpenTypes] = useState({});

  const load = useCallback(async () => {
    setError('');
    try {
      const res = await fetch(`/api/store-new-arrivals?location=${encodeURIComponent(location)}`);
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Load failed');
      setData(d);
    } catch (e) {
      setError(e.message);
    }
  }, [location]);
  useEffect(() => { load(); }, [load]);

  const current = TABS[tab];
  const cards = data ? data[current.id] || [] : [];

  return (
    <Page title="New Arrival" backAction={{ onAction: () => navigate('/manager') }}>
      <BlockStack gap="400">
        {/* Cards are edge-to-edge on phones (Polaris); the tabs and note get
            the same side padding as the page title. */}
        <Box paddingInlineStart={{ xs: '400', sm: '0' }} paddingInlineEnd={{ xs: '400', sm: '0' }}>
          <BlockStack gap="300">
            <Tabs tabs={TABS.map(t => ({ id: t.id, content: t.content }))} selected={tab} onSelect={setTab} />
            <Text tone="subdued">{current.note}</Text>
          </BlockStack>
        </Box>
        {error && <Banner tone="critical" onDismiss={() => setError('')}>{error}</Banner>}
        {!data && !error && <InlineStack align="center"><Spinner /></InlineStack>}
        {data && cards.length === 0 && (
          <Card><Text tone="subdued" alignment="center">No products.</Text></Card>
        )}
        {cards.map(card => {
          // Folded: only the first (newest) product (2026-12-04, Hera).
          const key = `${current.id}:${card.type}`;
          const isOpen = !!openTypes[key];
          const more = card.items.length > 1;
          const shown = isOpen ? card.items : card.items.slice(0, 1);
          const toggle = () => setOpenTypes(o => ({ ...o, [key]: !o[key] }));
          return (
            <Card key={key}>
              <BlockStack gap="300">
                <button type="button" onClick={more ? toggle : undefined} aria-expanded={more ? isOpen : undefined}
                  style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', textAlign: 'left', cursor: more ? 'pointer' : 'default', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, color: 'inherit' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 8 }}>
                    <Text variant="headingSm" as="h2">{card.type}</Text>
                    <Text variant="bodySm" as="span" tone="subdued">{card.items.length} product{card.items.length === 1 ? '' : 's'}</Text>
                  </span>
                  {more && <Chevron open={isOpen} />}
                </button>
                <Divider />
                <div>
                  {shown.map((item, i) => (
                    <ProductRow key={item.id} item={item} first={i === 0} onOpenImage={setImage} />
                  ))}
                </div>
                {more && (
                  <div style={{ borderTop: '1px solid #e1e3e5', paddingTop: 4 }}>
                    <button type="button" onClick={toggle} style={LINK_BTN}>
                      <span>{isOpen ? 'Show less' : `Show all ${card.items.length} products`}</span>
                      <Chevron open={isOpen} />
                    </button>
                  </div>
                )}
              </BlockStack>
            </Card>
          );
        })}
      </BlockStack>

      {/* Large picture — tap anywhere to close. Bottom padding keeps it clear
          of Shopify's native buttons on Android (same as other manager
          popups, 2026-09-24). */}
      {image && (
        <div
          onClick={() => setImage(null)}
          role="dialog"
          aria-label={image.title}
          style={{
            position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.8)',
            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
            padding: '16px 16px 96px', boxSizing: 'border-box', cursor: 'pointer',
          }}
        >
          <img
            src={image.imageUrl}
            alt={image.title}
            style={{ maxWidth: '100%', maxHeight: 'calc(100vh - 176px)', objectFit: 'contain', borderRadius: 8, background: '#fff' }}
          />
          <div style={{ color: '#fff', marginTop: 12, fontSize: 14, textAlign: 'center' }}>{image.title}</div>
        </div>
      )}

      {/* Generous bottom space (Hera 2026-09-29): the last card must not sit
          on the screen edge or under a bottom nav bar. 120px plus whatever
          safe-area inset Shopify reports (the plain 80px fallback alone was
          too tight, and a small reported inset made it even tighter). */}
      <div style={{ height: 'calc(120px + var(--shopify-safe-area-inset-bottom, 0px))' }} aria-hidden="true" />
    </Page>
  );
}

export default ManagerNewArrival;
