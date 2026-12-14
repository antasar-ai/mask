// Response headers for every page and file of the app, in dev, preview and on Cloudflare.
// The page may talk to its own site only; cross-origin isolation enables threads and shared memory.

export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CSP,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

/** Production only (Cloudflare serves HTTPS): the browser never asks for this site over plain HTTP again.
 * This host only, no subdomains of others. */
export const HSTS = { 'Strict-Transport-Security': 'max-age=31536000' };

/** The `_headers` file of Cloudflare static assets: the same headers on every file the Worker does not serve. */
export function headersFile(): string {
  const all = { ...SECURITY_HEADERS, ...HSTS };
  return `/*\n${Object.entries(all).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`;
}
