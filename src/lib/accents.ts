/**
 * The four Google brand colours, by name.
 *
 * Rows store an accent name; components want CSS. Mapping here means the
 * database never holds a CSS string, so no stored value can inject arbitrary
 * declarations into the inline `style` attributes these feed.
 */
export const ACCENTS = ['blue', 'green', 'red', 'yellow'] as const;

export type Accent = (typeof ACCENTS)[number];

const CSS_VAR: Record<Accent, string> = {
  blue: 'var(--google-blue)',
  green: 'var(--google-green)',
  red: 'var(--google-red)',
  yellow: 'var(--google-yellow)',
};

const GLOW: Record<Accent, string> = {
  blue: 'rgba(66, 133, 244, 0.22)',
  green: 'rgba(52, 168, 83, 0.22)',
  red: 'rgba(234, 67, 53, 0.22)',
  yellow: 'rgba(251, 188, 5, 0.22)',
};

export function isAccent(value: unknown): value is Accent {
  return typeof value === 'string' && (ACCENTS as readonly string[]).includes(value);
}

/** Falls back to blue so a bad row renders rather than throwing mid-page. */
export function accentColor(accent: string): string {
  return CSS_VAR[isAccent(accent) ? accent : 'blue'];
}

export function accentGlow(accent: string): string {
  return GLOW[isAccent(accent) ? accent : 'blue'];
}

/** Reverses accentColor, for seeding existing `var(--google-*)` values. */
export function accentFromCssVar(value: string): Accent {
  const found = ACCENTS.find((name) => CSS_VAR[name] === value);
  return found ?? 'blue';
}
