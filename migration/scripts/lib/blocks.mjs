/**
 * Extracted block -> Strapi dynamic-zone component, plus link repair.
 *
 * Lifted from import.mjs (toComponent, repairLinks, repairHref, toSeo) so
 * sync-from-wp.mjs can share it. import.mjs keeps its own copy on purpose: it
 * must never be re-run against an edited database (see its header), so it is
 * frozen rather than refactored. Fix a mapping bug here AND there if both are
 * ever used again.
 *
 * The module-level context (Arabic slugs, redirects, media map) is set once
 * per run with setContext().
 */

let AR_SLUGS = new Set();
let REDIRECTS = new Map();
let MEDIA = {};

export function setContext({ arSlugs, redirects, media } = {}) {
  if (arSlugs) AR_SLUGS = new Set(arSlugs);
  if (redirects) REDIRECTS = new Map(redirects);
  if (media) MEDIA = media;
}

/**
 * Repair links inside imported HTML.
 *
 * - Cloudflare's /cdn-cgi/l/email-protection rewrite becomes a mailto.
 * - /ar/<slug> links to pages with no Arabic version point at English.
 * - Absolute fakhernco.com links become root-relative.
 * - Links to a URL that is about to 301 point at the final destination.
 */
export function repairLinks(html) {
  if (typeof html !== 'string') return html;
  return html
    .replace(/href="[^"]*\/cdn-cgi\/l\/email-protection[^"]*"/g, 'href="mailto:info@fakhernco.com"')
    .replace(/href="(?:https?:\/\/(?:www\.)?fakhernco\.com)?\/ar\/([^"\/]+)\/?"/g, (match, slug) =>
      AR_SLUGS.has(slug) ? `href="/ar/${slug}"` : `href="/${slug}"`,
    )
    .replace(/href="https?:\/\/(?:www\.)?fakhernco\.com\/([^"]*)"/g, 'href="/$1"')
    .replace(/href="(\/[^"#?]*)"/g, (match, path) => {
      const key = path.length > 1 ? path.replace(/\/$/, '') : path;
      const target = REDIRECTS.get(key);
      return target ? `href="${target}"` : `href="${key}"`;
    });
}

export function repairHref(href) {
  if (typeof href !== 'string' || !href) return href;
  const repaired = repairLinks(`href="${href}"`);
  return (repaired.match(/href="([^"]*)"/) ?? [])[1] ?? href;
}

/** Longer than this and it is prose, not a heading. Column limit is 255. */
const HEADING_MAX = 200;

export const COMPONENT = {
  heading: 'blocks.heading',
  paragraph: 'blocks.paragraph',
  list: 'blocks.list',
  table: 'blocks.data-table',
  faq: 'blocks.faq',
  cards: 'blocks.cards',
  image: 'blocks.image',
  gallery: 'blocks.gallery',
  button: 'blocks.button',
  quote: 'blocks.quote',
};

/**
 * Map an extracted block onto a component. `__component` is always the FIRST
 * key: Strapi rejects a block whose nested values precede it with the
 * misleading "Invalid key __component at blocks".
 *
 * Headings are clamped to H2–H4 — the page template owns the H1.
 */
export function toComponent(block, stats = {}) {
  const __component = COMPONENT[block.type];
  if (!__component) {
    (stats.skipped ??= []).push(block.type);
    return null;
  }
  switch (block.type) {
    case 'heading': {
      if ((block.text ?? '').length > HEADING_MAX) {
        return { __component: COMPONENT.paragraph, html: block.text };
      }
      const level = Math.min(4, Math.max(2, block.level ?? 2));
      return { __component, level, text: block.text };
    }
    case 'paragraph':
      return { __component, html: repairLinks(block.html) };
    case 'list':
      return {
        __component,
        ordered: Boolean(block.ordered),
        items: (block.items ?? []).map((text) => ({ text: repairLinks(text) })),
      };
    case 'table':
      return { __component, headers: block.headers ?? [], rows: block.rows ?? [] };
    case 'faq':
      return {
        __component,
        items: (block.items ?? []).map(({ question, answer }) => ({ question, answer })),
      };
    case 'cards':
      return {
        __component,
        items: (block.items ?? []).map(({ title, text, href }) => ({
          title,
          text: text ?? null,
          href: href ? repairHref(href) : null,
        })),
      };
    case 'image':
      return { __component, alt: block.alt || null, legacySrc: block.src || null, file: MEDIA[block.src] ?? null };
    case 'gallery':
      return {
        __component,
        items: (block.items ?? []).map((i) => ({
          alt: i.alt || null,
          legacySrc: i.src || null,
          file: MEDIA[i.src] ?? null,
        })),
      };
    case 'button':
      return { __component, text: block.text, href: repairHref(block.href) };
    case 'quote':
      return { __component, html: repairLinks(block.html), attribution: block.attribution ?? null };
    default:
      return null;
  }
}

export const toSeo = (seo) =>
  seo && {
    metaTitle: seo.metaTitle ?? null,
    metaDescription: seo.metaDescription ?? null,
    canonicalUrl: seo.canonicalUrl ?? null,
    noIndex: Boolean(seo.noIndex),
  };
