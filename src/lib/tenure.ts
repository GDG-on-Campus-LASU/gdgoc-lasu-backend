
export const TENURE_PATTERN = '^\\d{4}/\\d{4}$';

export const DEFAULT_TENURE = '2026/2027';

export function isTenure(value: unknown): value is string {
  if (typeof value !== 'string' || !new RegExp(TENURE_PATTERN).test(value)) return false;

  const [first, second] = value.split('/').map(Number);
  return first !== undefined && second !== undefined && second === first + 1;
}

export function nextTenure(value: string): string {
  const first = Number(value.split('/')[0]);
  return `${first + 1}/${first + 2}`;
}

export function latestTenure(values: readonly string[]): string | null {
  return values.length === 0 ? null : [...values].sort().at(-1) ?? null;
}
