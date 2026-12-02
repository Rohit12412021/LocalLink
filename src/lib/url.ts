/**
 * Sanitize a URL that may contain localhost:4000 (uploaded locally)
 * and replace it with the production API base URL.
 * Returns null if the URL is empty/null.
 */
export function sanitizeMediaUrl(url: string | null | undefined): string | null {
  if (!url) return null;

  const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

  // If we're on production (HTTPS) and the stored URL is localhost, replace it
  if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
    if (url.includes('localhost:4000') || url.includes('127.0.0.1:4000')) {
      return url
        .replace('http://localhost:4000', apiUrl)
        .replace('http://127.0.0.1:4000', apiUrl);
    }
  }

  return url;
}
