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
