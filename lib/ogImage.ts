/**
 * Facebook's (and most other OG crawlers') og:image fetcher has a
 * long-standing, well-documented problem with WebP: it frequently fails to
 * render the image at all — no error in the Sharing Debugger, the preview
 * just comes back with no image — even though the meta tag and the URL are
 * both completely valid. Every image uploaded through the media library is
 * converted to .webp for normal on-page use (see lib/imageLoader.ts), so
 * every og:image on the site pointed straight at a .webp Storage URL and
 * silently failed to show up when shared (Martin, 2026-12-20: Julaftonsparring
 * shared on Facebook with no image). Routes the SAME self-managed
 * imageProcessingHandler used by next/image through an explicit
 * format:'jpeg' output instead, for sharing purposes only — on-page
 * rendering (lib/imageLoader.ts) is untouched and keeps using webp.
 */
export function toOgImageUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const safeSrc = url.replace(/%/g, '%25');
  const operations = [
    { operation: 'input', type: 'url', url: safeSrc },
    { operation: 'resize', width: 1200 },
    { operation: 'output', format: 'jpeg', quality: 85 },
  ];
  const encodedOperations = encodeURIComponent(JSON.stringify(operations));
  return `https://www.nkc.nu/_fah/image/process?operations=${encodedOperations}`;
}
