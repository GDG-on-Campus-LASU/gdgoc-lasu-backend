/**
 * Tenures — the academic session a team served in, e.g. "2025/2026".
 *
 * The committee turns over every year, so a team member belongs to a session
 * rather than to the organisation in general. Last year's team is not deleted
 * when this year's arrives; it is still true, and an archive page can show it.
 *
 * Dependency-free on purpose: the setup and backfill scripts import this file
 * directly through Node's type stripping, which only works if there is nothing
 * to resolve at runtime.
 */

/** "2025/2026" — four digits, a slash, four digits. */
export const TENURE_PATTERN = '^\\d{4}/\\d{4}$';

/**
 * Used only when the database has nothing to say — an empty deployment with
 * no members and no stored setting. Every real answer comes from the data.
 *
 * It is the session running now, so it needs bumping each August. A stale
 * value here is not harmless: `npm run db:seed` stamps the whole imported
 * committee with it, which would file a serving team under a session that has
 * already ended.
 */
export const DEFAULT_TENURE = '2026/2027';

/**
 * A session's second year must follow its first.
 *
 * The pattern alone accepts "2025/2027" and "2026/2025", which are typos
 * rather than sessions, and a typo here silently hides a whole team from the
 * site: they would be filed under a tenure nothing ever asks for.
 */
export function isTenure(value: unknown): value is string {
  if (typeof value !== 'string' || !new RegExp(TENURE_PATTERN).test(value)) return false;

  const [first, second] = value.split('/').map(Number);
  return first !== undefined && second !== undefined && second === first + 1;
}

/** "2025/2026" -> "2026/2027". For suggesting the session being opened next. */
export function nextTenure(value: string): string {
  const first = Number(value.split('/')[0]);
  return `${first + 1}/${first + 2}`;
}

/**
 * The later of two tenures.
 *
 * Fixed-width years mean a plain string comparison already orders them, which
 * is why they are stored as strings rather than parsed into something richer.
 */
export function latestTenure(values: readonly string[]): string | null {
  return values.length === 0 ? null : [...values].sort().at(-1) ?? null;
}
