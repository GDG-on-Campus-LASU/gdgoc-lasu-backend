/**
 * Tells the website to rebuild the pages a write just affected.
 *
 * The site caches its pages (ISR) for a few minutes, so without this a change
 * made here would not show up until that window expired. The website exposes
 * an endpoint that calls Next's revalidatePath; we poke it after a successful
 * write.
 *
 * Entirely optional: with SITE_REVALIDATE_URL unset this is a no-op, which is
 * the right behaviour for local development and for anyone running the API
 * without the site. A failure is logged and swallowed — the write already
 * succeeded, and failing the request would wrongly tell the caller otherwise.
 */
const TIMEOUT_MS = 4000;

export async function revalidateSite(paths: string[]): Promise<void> {
  const url = process.env.SITE_REVALIDATE_URL;
  if (!url || paths.length === 0) return;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.SITE_REVALIDATE_SECRET
          ? { Authorization: `Bearer ${process.env.SITE_REVALIDATE_SECRET}` }
          : {}),
      },
      body: JSON.stringify({ paths }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!response.ok) {
      console.error('[revalidate] site returned', response.status);
    }
  } catch (error) {
    console.error('[revalidate] could not reach the site', error);
  }
}
