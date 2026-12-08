/**
 * Normalises a stored day to an ISO day string.
 *
 * Event and post dates are stored as "YYYY-MM-DD" strings, so this is usually
 * a slice. It also accepts a Date for documents imported from elsewhere — a
 * Postgres `date` column, say — where the value arrives at *local* midnight:
 * formatting one with toISOString() shifts the day backwards for anyone west
 * of UTC, so read the local calendar fields instead.
 */
export function toIsoDay(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value.slice(0, 10);

  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
