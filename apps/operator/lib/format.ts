// ============================================================
// Display only.
//
// Money arrives as integer cents and is turned into dollars HERE,
// at the last possible moment, and never turned back. Nothing in
// this app does arithmetic on a formatted string.
//
// Dates are formatted in the TENANT's timezone. A counter in Utah
// and a laptop in London must show the same pickup date for the
// same booking.
// ============================================================

export function money(cents: number | null | undefined, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency })
    .format((cents ?? 0) / 100);
}

export function money0(cents: number | null | undefined, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency, maximumFractionDigits: 0,
  }).format((cents ?? 0) / 100);
}

/** A calendar date string, rendered in the tenant's zone. */
export function day(iso: string | null | undefined, timezone: string): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: timezone,
  }).format(new Date(`${iso.slice(0, 10)}T12:00:00Z`));
}

export function dayRange(start: string | null, end: string | null, timezone: string): string {
  if (!start) return '—';
  if (!end || start === end) return day(start, timezone);
  return `${day(start, timezone)} – ${day(end, timezone)}`;
}

/**
 * A date of birth. Deliberately NOT day(): the weekday is noise and
 * the YEAR is the entire point — this is what a counter hand checks
 * against the category's minimum operator age.
 */
export function birthDate(iso: string | null | undefined, timezone: string): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: timezone,
  }).format(new Date(`${iso.slice(0, 10)}T12:00:00Z`));
}

/** Whole years old today, in the tenant's timezone. */
export function ageToday(iso: string | null | undefined, timezone: string): number | null {
  if (!iso) return null;
  const today = new Date(
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date()),
  );
  const born = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  let age = today.getUTCFullYear() - born.getUTCFullYear();
  const monthDiff = today.getUTCMonth() - born.getUTCMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getUTCDate() < born.getUTCDate())) age -= 1;
  return age;
}

/** A true instant — a payment, a check-in — in the tenant's zone. */
export function instant(iso: string | null | undefined, timezone: string): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: timezone,
  }).format(new Date(iso));
}

export function relativeMinutes(iso: string | null | undefined): number | null {
  if (!iso) return null;
  return Math.round((new Date(iso).getTime() - Date.now()) / 60000);
}

export const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  pending_payment: 'Awaiting payment',
  confirmed: 'Confirmed',
  checked_out: 'Out now',
  returned: 'Returned',
  closed: 'Closed',
  cancelled: 'Cancelled',
  no_show: 'No-show',
};

export const STATE_LABEL: Record<string, string> = {
  in_service: 'In service',
  maintenance: 'Maintenance',
  offline: 'Offline',
  retired: 'Retired',
};

export function pct(bps: number): string {
  return `${(bps / 100).toFixed(0)}%`;
}
