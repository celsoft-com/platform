// The one HTML document the platform renders, for its screens and its error and 404 pages.

export const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface DocumentOptions {
  title: string;
  appName?: string;
  stylesheet?: string;
  style?: string;
  page?: string;
  body: string;
  script?: string;
}

// `title` and `body` are HTML as given; `appName` and `stylesheet` are escaped here. `page` marks a
// platform screen, so the screens' style and an app's restyling apply to it. `nonce` lets the
// script run under platformPage's policy.
export function htmlDocument({ title, appName, stylesheet, style, page, body, script, nonce }: DocumentOptions & { nonce?: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}${appName ? ` · ${escape(appName)}` : ""}</title>
${style ? `<style>${style}</style>` : ""}${stylesheet ? `<link rel="stylesheet" href="${escape(stylesheet)}">` : ""}
</head><body${page ? ` class="platform-screen" data-page="${page}"` : ""}>
${body}
${script ? `<script${nonce ? ` nonce="${nonce}"` : ""}>${script}</script>\n` : ""}</body></html>`;
}

// The headers on every page the platform writes itself: only its own script runs, nothing frames
// it, no window that opened it keeps a hold on it, so a page on the app's own origin cannot read a
// password or a token off it, and its address, which may hold a reset token, is never sent on as a
// Referer. An app's stylesheet on another origin is let in by that origin.
export function platformHeaders(nonce: string, stylesheet?: string): Record<string, string> {
  let styleOrigin = "";
  try {
    if (stylesheet && /^https?:\/\//i.test(stylesheet)) styleOrigin = ` ${new URL(stylesheet).origin}`;
  } catch {
    // an address that does not parse is never loaded
  }
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'${styleOrigin}; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

// A page the platform writes itself, with platformHeaders.
export function platformPage(options: DocumentOptions, status = 200, headers: Record<string, string> = {}): Response {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  return new Response(htmlDocument({ ...options, nonce }), { status, headers: { ...platformHeaders(nonce, options.stylesheet), ...headers } });
}
