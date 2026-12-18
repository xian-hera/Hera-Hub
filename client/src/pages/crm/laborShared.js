// Labor Efficiency — shared formatting (2026-12-18, Hera — claude/LABOR_EFFICIENCY_SPEC.md).
// Used by Operation › Labor Efficiency and Store › Labor Efficiency.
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

export const METRIC_HELP = 'Labor % = Labor cost ÷ Net sales (lower is better) · SPLH = Net sales ÷ labor hours (higher is better)';
