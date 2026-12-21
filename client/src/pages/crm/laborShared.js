// Labor Efficiency — shared formatting (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
// Used by Operation › Labor Efficiency and Store › Labor Efficiency.
import React, { useState } from 'react';
import { Popover } from '@shopify/polaris';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// '2026-11-23', '2026-12-06' → 'Nov 23 – Dec 6, 2026' (year shown once when the same)
export function periodLabel(start, end) {
  const [y1, m1, d1] = start.split('-').map(Number);
  const [y2, m2, d2] = end.split('-').map(Number);
  const a = `${MONTHS[m1 - 1]} ${d1}${y1 !== y2 ? `, ${y1}` : ''}`;
  return `${a} – ${MONTHS[m2 - 1]} ${d2}, ${y2}`;
}

export const fmtMoney = (n) => (n == null ? '—'
  : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`);
export const fmtMoney2 = (n) => (n == null ? '—'
  : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
export const fmtHours = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 }));
export const fmtPct = (n) => (n == null ? '—' : `${Number(n).toFixed(1)}%`);

export function fmtDateTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString('en-US', {
      timeZone: 'America/Toronto', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  } catch (e) { return ''; }
}

// SPLH removed from both pages (2026-12-21, Hera).
export const METRIC_HELP = 'Labor % (lower is better) = Labor cost ÷ Net sales';
export const QUARTER_HELP = 'Quarter % = Labor % of the current calendar quarter to date (Jan–Mar, Apr–Jun, Jul–Sep, Oct–Dec; total labor cost ÷ total net sales). Hover (tap on a phone) to see the previous full quarter';

// Quarter % value (2026-12-21, Hera): the quarter-to-date %, and on hover
// (mouse) or tap (phone) a small box with the previous full quarter.
// quarter = { current, previous } from the server; pick = (q) => { laborPct } | undefined.
export function QuarterValue({ quarter, pick, big }) {
  const [open, setOpen] = useState(false);
  if (!quarter || !quarter.current) return <span>—</span>;
  const cur = pick(quarter.current);
  const prev = quarter.previous ? pick(quarter.previous) : null;
  const q = quarter.current;
  const pq = quarter.previous;
  const style = big
    ? { fontSize: 26, fontWeight: 650, lineHeight: '34px', borderBottom: '1px dotted #8a8a8a', cursor: 'pointer' }
    : { borderBottom: '1px dotted #8a8a8a', cursor: 'pointer' };
  return (
    <Popover
      active={open}
      onClose={() => setOpen(false)}
      preferredAlignment="right"
      activator={(
        <span
          style={style}
          onPointerEnter={(e) => { if (e.pointerType === 'mouse') setOpen(true); }}
          onPointerLeave={(e) => { if (e.pointerType === 'mouse') setOpen(false); }}
          onClick={() => setOpen(v => !v)}
        >
          {fmtPct(cur ? cur.laborPct : null)}
        </span>
      )}
    >
      <div style={{ padding: '10px 14px', fontSize: 13, lineHeight: '20px', textAlign: 'left', whiteSpace: 'nowrap' }}>
        <div>
          Quarter to date ({periodLabel(q.start, q.dataEnd || q.start)}): <b>{fmtPct(cur ? cur.laborPct : null)}</b>
        </div>
        <div>
          Previous quarter ({pq ? periodLabel(pq.start, pq.end) : '—'}): <b>{fmtPct(prev ? prev.laborPct : null)}</b>
        </div>
      </div>
    </Popover>
  );
}
