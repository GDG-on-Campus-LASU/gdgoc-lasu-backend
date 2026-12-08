/**
 * Postgres `date` columns arrive as JS Dates at *local* midnight. Formatting
 * one with toISOString() shifts the day backwards for anyone west of UTC — a
 * 11 December event would publish as the 10th. Read the local calendar fields.
 */
export function toIsoDay(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value.slice(0, 10);

  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
