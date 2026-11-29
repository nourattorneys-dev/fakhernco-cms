#!/usr/bin/env node
/**
 * Sync the Legal Insights (posts + categories) from the live WordPress site
 * into Strapi — English AND Arabic.
 *
 *   node migration/scripts/sync-from-wp.mjs fetch [--refetch]
 *   node migration/scripts/sync-from-wp.mjs extract
 *   node migration/scripts/sync-from-wp.mjs apply [--dry]     # Strapi STOPPED
 *
 * WHY THIS EXISTS (2026-11-28)
 * ----------------------------
 * The site ran on WordPress again from mid-September to the end of November,
 * and the posts moved on there: two new articles, an Achievements category,
 * corrections, and Arabic for every article (TranslatePress). Meanwhile the
 * CMS copy of the posts had lost most of its tables — the September rename
 * scripts fetched six block types and saved whole `blocks` lists back, and
 * Strapi 5 returns only the types you ask for.
 *
 * WordPress is therefore the source of truth for posts. This script is
 * deliberately narrow: posts and categories only. Pages, landing pages and
 * practice areas carry reviewed Arabic and German that exist only in the CMS,
 * and are never touched here.
 *
 * SAFE TO RE-RUN. Everything upserts by slug; nothing is deleted. Run it again
 * just before launch to pick up edits made on WordPress in the meantime.
 *
 * WHERE THINGS LAND
 *   data/wp-sync/raw/posts.json, categories.json, ar/<slug>.html
 *   data/wp-sync/content/{en,ar}/<slug>.json
 *   data/wp-sync/cards/<slug>-card.jpg      (title cards, from make_cards.py)
 *   out/wp-sync-report.json
 */

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parse } from 'node-html-parser';
import { extract } from './extract-content.mjs';
import { toComponent, toSeo, setContext } from './lib/blocks.mjs';

const MIGRATION = path.join(import.meta.dirname, '..');
const PROJECT = path.join(MIGRATION, '..');
const SYNC = path.join(MIGRATION, 'data', 'wp-sync');
const RAW = path.join(SYNC, 'raw');
const CONTENT = path.join(SYNC, 'content');
const CARDS = path.join(SYNC, 'cards');
const OUT = path.join(MIGRATION, 'out');

const WP = 'https://fakhernco.com';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/**
 * One request at a time, with a pause. The WordPress host has ONE CPU core:
 * in November, a handful of concurrent jobs made even cached pages take 12s
 * for every visitor. Do not parallelise this.
 */
const PAUSE_MS = 800;

/** Categories WordPress keeps but never uses. */
const SKIP_CATEGORIES = /^uncategorized/;

const args = process.argv.slice(2);
const command = args[0];
const DRY = args.includes('--dry');
const REFETCH = args.includes('--refetch');

const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Share of LETTERS that are Arabic (diacritics and punctuation excluded). */
/**
 * Pages whose Arabic is complete but which are dense with Latin proper nouns,
 * so the 0.9 bar misreads them as half-translated. our-federation-partners
 * lists ten partner companies by their English trading names (Smart Stack
 * Accounting, SKP Consultancy, Orca App…) and sits at 89% Arabic letters.
 */
const MIN_SHARE = { 'our-federation-partners': 0.85 };

const arabicShare = (s) => {
  const letters = s.match(/\p{L}/gu) ?? [];
  return letters.length ? letters.filter((c) => /[؀-ۿ]/.test(c)).length / letters.length : 0;
};

const decodeEntities = (s) =>
  (s ?? '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;|&apos;/gi, "'")
    .replace(/&#8211;/g, '–').replace(/&#8212;/g, '—')
    .replace(/&#8216;|&#8217;/g, '’').replace(/&#8220;|&#8221;/g, '"')
    .replace(/&nbsp;/g, ' ');

/** The brand suffix is the layout's job; storing it doubles it. */
const stripBrand = (t) =>
  decodeEntities(t ?? '')
    .replace(/\s*[-–|]\s*Fakher\s*&\s*Co\.?\s*$/i, '')
    .replace(/\s*[-–|]\s*فاخر ومشاركوه\s*$/, '')
    .trim();

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow' });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res;
}

// ------------------------------------------------------------------- fetch

async function fetchAll() {
  await mkdir(path.join(RAW, 'ar'), { recursive: true });

  const fields = 'id,slug,date,modified,link,title,excerpt,content,categories,yoast_head_json';
  const posts = [];
  for (let page = 1; ; page += 1) {
    const res = await get(`${WP}/wp-json/wp/v2/posts?per_page=100&page=${page}&_fields=${fields}`);
    posts.push(...(await res.json()));
    const pages = Number(res.headers.get('x-wp-totalpages') ?? 1);
    await sleep(PAUSE_MS);
    if (page >= pages) break;
  }
  const cats = await (await get(`${WP}/wp-json/wp/v2/categories?per_page=100`)).json();
  await sleep(PAUSE_MS);

  // Keep the previous modified stamps, so an unchanged post is not re-fetched.
  const prevPath = path.join(RAW, 'posts.json');
  const prev = existsSync(prevPath)
    ? new Map(JSON.parse(await readFile(prevPath, 'utf8')).map((p) => [p.slug, p.modified]))
    : new Map();

  await writeFile(prevPath, JSON.stringify(posts, null, 2));
  await writeFile(path.join(RAW, 'categories.json'), JSON.stringify(cats, null, 2));
  console.log(`posts: ${posts.length}   categories: ${cats.length}`);

  let fetched = 0;
  let skipped = 0;
  const failed = [];
  for (const [i, p] of posts.entries()) {
    const file = path.join(RAW, 'ar', `${p.slug}.html`);
    // TranslatePress edits do not bump `modified`, so a cached page can be
    // stale even when the post is not. --refetch forces every page again.
    if (!REFETCH && existsSync(file) && prev.get(p.slug) === p.modified) {
      skipped += 1;
      continue;
    }
    try {
      const html = await (await get(`${WP}/ar/${p.slug}/`)).text();
      await writeFile(file, html);
      fetched += 1;
    } catch (e) {
      failed.push(`${p.slug}: ${e.message}`);
    }
    if ((i + 1) % 20 === 0) console.log(`  arabic pages: ${i + 1}/${posts.length}`);
    await sleep(PAUSE_MS);
  }
  console.log(`arabic pages fetched: ${fetched}   cached: ${skipped}   failed: ${failed.length}`);
  for (const f of failed) console.log(`  ${f}`);
}

// ----------------------------------------------------------------- extract

/** Arabic category names, read from category links on the Arabic pages. */
function arabicCategoryNames(root, names) {
  for (const a of root.querySelectorAll('a')) {
    const m = /\/category\/([^/?#]+)\/?$/.exec(a.getAttribute('href') ?? '');
    const text = clean(a.text);
    if (m && text && /[؀-ۿ]/.test(text) && !names[m[1]]) names[m[1]] = text;
  }
}

async function extractAll() {
  const posts = JSON.parse(await readFile(path.join(RAW, 'posts.json'), 'utf8'));
  const cats = JSON.parse(await readFile(path.join(RAW, 'categories.json'), 'utf8'));
  const catSlug = new Map(cats.map((c) => [c.id, c.slug]));
  await mkdir(path.join(CONTENT, 'en'), { recursive: true });
  await mkdir(path.join(CONTENT, 'ar'), { recursive: true });

  const arCatNames = {};
  const report = [];

  for (const p of posts) {
    const en = extract(p.content?.rendered ?? '');
    const enDoc = {
      slug: p.slug,
      legacyUrl: new URL(p.link).pathname,
      title: decodeEntities(clean(parse(p.title?.rendered ?? '').text)),
      date: p.date,
      modified: p.modified,
      excerpt: decodeEntities(clean(parse(p.excerpt?.rendered ?? '').text)),
      categories: (p.categories ?? []).map((id) => catSlug.get(id)).filter(Boolean),
      seo: {
        metaTitle: stripBrand(p.yoast_head_json?.title) || null,
        metaDescription: decodeEntities(p.yoast_head_json?.description ?? '').trim() || null,
        canonicalUrl: null,
        noIndex: p.yoast_head_json?.robots?.index === 'noindex',
      },
      blocks: en.blocks,
    };
    await writeFile(path.join(CONTENT, 'en', `${p.slug}.json`), JSON.stringify(enDoc, null, 2));

    const row = {
      slug: p.slug,
      en: { blocks: en.blocks.length, unhandled: en.unhandled.length },
    };

    const arFile = path.join(RAW, 'ar', `${p.slug}.html`);
    if (existsSync(arFile)) {
      const root = parse(await readFile(arFile, 'utf8'));
      arabicCategoryNames(root, arCatNames);
      const body = root.querySelector('.btArticleContent');
      if (body) {
        const ar = extract(body.innerHTML);
        const text = ar.blocks
          .map((b) => [b.text, b.html, ...(b.items ?? []).map((i) => (typeof i === 'string' ? i : `${i.question ?? i.title ?? ''} ${i.answer ?? i.text ?? ''}`)), ...(b.headers ?? []), ...(b.rows ?? []).flat()].join(' '))
          .join(' ')
          .replace(/<[^>]+>/g, '');
        const h1 = clean(root.querySelector('h1')?.text ?? '');
        const titleTag = clean(root.querySelector('title')?.text ?? '');
        const desc = root.querySelector('meta[name="description"]')?.getAttribute('content') ?? '';
        const arDoc = {
          slug: p.slug,
          legacyUrl: `/ar/${p.slug}/`,
          title: h1,
          excerpt: clean(decodeEntities(desc)) || null,
          seo: {
            metaTitle: stripBrand(titleTag) || null,
            metaDescription: clean(decodeEntities(desc)) || null,
            canonicalUrl: null,
            noIndex: false,
          },
          blocks: ar.blocks,
        };
        await writeFile(path.join(CONTENT, 'ar', `${p.slug}.json`), JSON.stringify(arDoc, null, 2));

        const share = arabicShare(text);
        // TranslatePress translates in place, so the two bodies must have the
        // same shape. A different block count means the extractor read
        // something other than the article — a theme change, a missing
        // container — and the Arabic must not be imported blind.
        const sameShape = ar.blocks.length === en.blocks.length &&
          ar.blocks.every((b, i) => b.type === en.blocks[i].type);
        row.ar = {
          blocks: ar.blocks.length,
          arabic: Number(share.toFixed(3)),
          titleArabic: /[؀-ۿ]/.test(h1),
          metaArabic: /[؀-ۿ]/.test(arDoc.seo.metaTitle ?? ''),
          sameShape,
        };
        row.arOk = share >= 0.9 && row.ar.titleArabic && sameShape;
      } else {
        row.ar = { error: 'no .btArticleContent' };
        row.arOk = false;
      }
    } else {
      row.ar = { error: 'not fetched' };
      row.arOk = false;
    }
    report.push(row);
  }

  const categories = cats
    .filter((c) => !SKIP_CATEGORIES.test(c.slug) && c.count > 0)
    .map((c) => ({
      slug: c.slug,
      name: decodeEntities(c.name),
      description: decodeEntities(c.description ?? '') || null,
      nameAr: arCatNames[c.slug] ?? null,
    }));
  await writeFile(path.join(CONTENT, 'categories.json'), JSON.stringify(categories, null, 2));
  await writeFile(path.join(OUT, 'wp-sync-report.json'), JSON.stringify(report, null, 2));

  const bad = report.filter((r) => !r.arOk);
  console.log(`posts extracted: ${report.length}`);
  console.log(`arabic ready:    ${report.length - bad.length}`);
  for (const r of bad) console.log(`  NOT READY ${r.slug}: ${JSON.stringify(r.ar)}`);
  console.log(`categories: ${categories.map((c) => `${c.slug}=${c.nameAr ?? '?'}`).join(', ')}`);
}

// ------------------------------------------------------------------- apply

async function applyAll() {
  const report = JSON.parse(await readFile(path.join(OUT, 'wp-sync-report.json'), 'utf8'));
  const categories = JSON.parse(await readFile(path.join(CONTENT, 'categories.json'), 'utf8'));
  const redirectsPath = path.join(OUT, 'redirects.json');
  const redirects = existsSync(redirectsPath)
    ? JSON.parse(await readFile(redirectsPath, 'utf8')).filter((r) => r.destination).map((r) => [r.source, r.destination])
    : [];

  // Loaded through the CommonJS entry — see the note in import.mjs.
  const require = createRequire(import.meta.url);
  const { createStrapi, compileStrapi } = require('@strapi/strapi');
  process.chdir(PROJECT);
  const app = await createStrapi(await compileStrapi()).load();
  app.log.level = 'error';

  const stats = { created: 0, updated: 0, arWritten: 0, arSkipped: [], cards: 0, cardsReused: 0, categories: 0 };
  const posts = app.documents('api::post.post');
  const cats = app.documents('api::category.category');

  try {
    // Every slug that exists in Arabic, so in-body /ar/ links stay Arabic
    // only where an Arabic page will really be there.
    const arSlugs = new Set(report.filter((r) => r.arOk).map((r) => r.slug));
    for (const uid of ['api::page.page', 'api::practice-area.practice-area', 'api::landing-page.landing-page', 'api::case-study.case-study']) {
      for (const d of await app.documents(uid).findMany({ locale: 'ar', fields: ['slug'], limit: 1000 })) arSlugs.add(d.slug);
    }
    setContext({ arSlugs, redirects });

    // 1. Categories, then their Arabic names.
    const catDoc = new Map();
    for (const c of categories) {
      const existing = await cats.findFirst({ filters: { slug: c.slug }, locale: 'en' });
      const data = { name: c.name, slug: c.slug, ...(existing ? {} : { description: c.description }) };
      let documentId = existing?.documentId;
      if (!DRY) {
        if (existing) await cats.update({ documentId, locale: 'en', data, status: 'published' });
        else documentId = (await cats.create({ locale: 'en', data, status: 'published' })).documentId;
        if (c.nameAr) {
          await cats.update({ documentId, locale: 'ar', data: { name: c.nameAr, slug: c.slug }, status: 'published' });
        }
      }
      catDoc.set(c.slug, documentId);
      stats.categories += 1;
    }

    // 2. Title cards already in the media library, by file name.
    const upload = app.plugin('upload').service('upload');
    const files = await app.db.query('plugin::upload.file').findMany({
      where: { name: { $endsWith: '-card.jpg' } },
      select: ['id', 'name'],
    });
    const cardId = new Map(files.map((f) => [f.name, f.id]));

    // 3. Posts.
    for (const row of report) {
      const en = JSON.parse(await readFile(path.join(CONTENT, 'en', `${row.slug}.json`), 'utf8'));
      const blockStats = {};
      const data = {
        title: en.title,
        slug: en.slug,
        // The Yoast description first: it is written per article, whereas
        // WordPress's automatic excerpt runs headings into the text
        // ("…to online fraud. Introduction In a new result…").
        excerpt: (en.seo?.metaDescription || en.excerpt || '').slice(0, 500) || null,
        publishedDate: en.date ? en.date.slice(0, 10) : null,
        legacyUrl: en.legacyUrl,
        categories: en.categories.map((s) => catDoc.get(s)).filter(Boolean),
        seo: toSeo(en.seo),
        blocks: en.blocks.map((b) => toComponent(b, blockStats)).filter(Boolean),
      };

      // The title card, uploaded once and reused on re-runs.
      const cardName = `${row.slug}-card.jpg`;
      const cardPath = path.join(CARDS, cardName);
      if (cardId.has(cardName)) {
        data.featuredImage = cardId.get(cardName);
        stats.cardsReused += 1;
      } else if (existsSync(cardPath) && !DRY) {
        const { size } = await stat(cardPath);
        const [file] = await upload.upload({
          data: { fileInfo: { name: cardName, alternativeText: en.title, caption: null } },
          files: { filepath: cardPath, originalFilename: cardName, mimetype: 'image/jpeg', size },
        });
        cardId.set(cardName, file.id);
        data.featuredImage = file.id;
        stats.cards += 1;
      }

      const existing = await posts.findFirst({ filters: { slug: row.slug }, locale: 'en' });
      let documentId = existing?.documentId;
      if (!DRY) {
        if (existing) await posts.update({ documentId, locale: 'en', data, status: 'published' });
        else documentId = (await posts.create({ locale: 'en', data, status: 'published' })).documentId;
      }
      if (existing) stats.updated += 1; else stats.created += 1;

      if (!row.arOk) {
        stats.arSkipped.push(row.slug);
        continue;
      }
      const ar = JSON.parse(await readFile(path.join(CONTENT, 'ar', `${row.slug}.json`), 'utf8'));
      if (!DRY) {
        await posts.update({
          documentId,
          locale: 'ar',
          status: 'published',
          data: {
            title: ar.title,
            slug: row.slug,
            excerpt: (ar.excerpt ?? '').slice(0, 500) || null,
            publishedDate: data.publishedDate,
            legacyUrl: ar.legacyUrl,
            // Relations resolve within the locale being written, so these
            // point at the Arabic localisations created in step 1. A category
            // with no Arabic name is left off rather than failing the write.
            categories: en.categories
              .filter((s) => categories.find((c) => c.slug === s)?.nameAr)
              .map((s) => catDoc.get(s))
              .filter(Boolean),
            seo: toSeo(ar.seo),
            blocks: ar.blocks.map((b) => toComponent(b, blockStats)).filter(Boolean),
          },
        });
      }
      stats.arWritten += 1;
    }

    // 4. Cards for posts WordPress does not hold as posts — the six guides
    //    that were pages there (data/wp-sync/cards/<slug>-card.jpg, made with
    //    make_cards.py "one"). Only fills a missing featuredImage.
    for (const p of await posts.findMany({ locale: 'en', fields: ['slug', 'title'], populate: ['featuredImage'], limit: 1000 })) {
      if (p.featuredImage) continue;
      const cardName = `${p.slug}-card.jpg`;
      const cardPath = path.join(CARDS, cardName);
      if (!existsSync(cardPath) || DRY) continue;
      let id = cardId.get(cardName);
      if (!id) {
        const { size } = await stat(cardPath);
        const [file] = await upload.upload({
          data: { fileInfo: { name: cardName, alternativeText: p.title, caption: null } },
          files: { filepath: cardPath, originalFilename: cardName, mimetype: 'image/jpeg', size },
        });
        id = file.id;
        cardId.set(cardName, id);
        stats.cards += 1;
      }
      await posts.update({ documentId: p.documentId, locale: 'en', data: { featuredImage: id }, status: 'published' });
    }
  } finally {
    await app.destroy();
  }

  console.log(DRY ? '\n=== DRY RUN — nothing written ===' : '\n=== written ===');
  console.log(`categories:        ${stats.categories}`);
  console.log(`posts created:     ${stats.created}`);
  console.log(`posts updated:     ${stats.updated}`);
  console.log(`arabic written:    ${stats.arWritten}`);
  console.log(`title cards:       ${stats.cards} uploaded, ${stats.cardsReused} reused`);
  if (stats.arSkipped.length) console.log(`arabic skipped:    ${stats.arSkipped.join(', ')}`);
}

// -------------------------------------------------------------------- gaps

/**
 * Arabic for documents the CMS has only in English, but WordPress serves in
 * Arabic (TranslatePress) — e.g. /ar/about-us/, the six guides, the two case
 * studies, /ar/personal-criminal-legal-services/.
 *
 *   node migration/scripts/sync-from-wp.mjs gaps [--dry] [--refetch]
 *
 * The candidate list is WordPress's own Arabic sitemap (as cached by
 * fakhernco-web/scripts/verify-wp-parity.mjs), so only pages WordPress
 * itself advertises as translated are considered.
 *
 * FILLS GAPS ONLY. A document that already has an Arabic localisation is
 * never touched — that Arabic is reviewed, the WordPress copy may not be.
 */
async function gapsAll() {
  const listPath = path.join(PROJECT, '..', 'fakhernco-web', 'scripts', '.wp-sitemap-urls.json');
  if (!existsSync(listPath)) {
    console.error('No WordPress URL list. Run fakhernco-web/scripts/verify-wp-parity.mjs first.');
    process.exit(1);
  }
  const arSlugs = JSON.parse(await readFile(listPath, 'utf8'))
    .map((u) => /^https:\/\/fakhernco\.com\/ar\/([^/]+)\/?$/.exec(u)?.[1])
    .filter(Boolean);
  const redirectsPath = path.join(OUT, 'redirects.json');
  const redirects = existsSync(redirectsPath)
    ? JSON.parse(await readFile(redirectsPath, 'utf8')).filter((r) => r.destination).map((r) => [r.source, r.destination])
    : [];
  const redirected = new Set(redirects.map(([s]) => s.replace(/^\//, '')));

  const require = createRequire(import.meta.url);
  const { createStrapi, compileStrapi } = require('@strapi/strapi');
  process.chdir(PROJECT);
  const app = await createStrapi(await compileStrapi()).load();
  app.log.level = 'error';

  const COLLECTIONS = ['api::post.post', 'api::page.page', 'api::practice-area.practice-area', 'api::case-study.case-study'];
  const written = [];
  const skipped = [];
  await mkdir(path.join(RAW, 'ar-gaps'), { recursive: true });

  try {
    const existingAr = new Set();
    for (const uid of [...COLLECTIONS, 'api::landing-page.landing-page']) {
      for (const d of await app.documents(uid).findMany({ locale: 'ar', fields: ['slug'], limit: 1000 })) existingAr.add(d.slug);
    }
    setContext({ arSlugs: new Set([...existingAr, ...arSlugs]), redirects });

    for (const slug of arSlugs) {
      // Literal routes on the Next.js site, not CMS documents.
      if (['home', 'legal-insights', 'contact-us', 'legal-services'].includes(slug)) continue;
      if (existingAr.has(slug) || redirected.has(slug)) continue;
      let uid = null;
      let english = null;
      for (const c of COLLECTIONS) {
        english = await app.documents(c).findFirst({ filters: { slug }, locale: 'en', populate: ['practiceArea'].filter(() => c === 'api::page.page') });
        if (english) { uid = c; break; }
      }
      if (!english) { skipped.push(`${slug}: no English document`); continue; }

      const file = path.join(RAW, 'ar-gaps', `${slug}.html`);
      if (REFETCH || !existsSync(file)) {
        try {
          await writeFile(file, await (await get(`${WP}/ar/${slug}/`)).text());
        } catch (e) {
          skipped.push(`${slug}: ${e.message}`);
          continue;
        }
        await sleep(PAUSE_MS);
      }
      const root = parse(await readFile(file, 'utf8'));
      const body = root.querySelector('.btArticleContent') ?? root.querySelector('.btContent');
      if (!body) { skipped.push(`${slug}: no content container`); continue; }
      const { blocks } = extract(body.innerHTML);
      const text = blocks
        .map((b) => [b.text, b.html, ...(b.items ?? []).map((i) => (typeof i === 'string' ? i : `${i.question ?? i.title ?? ''} ${i.answer ?? i.text ?? ''}`))].join(' '))
        .join(' ')
        .replace(/<[^>]+>/g, '');
      const share = arabicShare(text);
      if (share < (MIN_SHARE[slug] ?? 0.9) || blocks.length < 3) {
        skipped.push(`${slug}: only ${(share * 100).toFixed(0)}% Arabic in ${blocks.length} blocks`);
        continue;
      }

      const h1 = clean(root.querySelector('h1')?.text ?? '');
      const titleTag = stripBrand(clean(root.querySelector('title')?.text ?? ''));
      const desc = clean(decodeEntities(root.querySelector('meta[name="description"]')?.getAttribute('content') ?? ''));
      const title = /[؀-ۿ]/.test(h1) ? h1 : titleTag;
      const data = {
        title,
        slug,
        legacyUrl: `/ar/${slug}/`,
        seo: toSeo({ metaTitle: titleTag || title, metaDescription: desc || null, canonicalUrl: null, noIndex: false }),
        blocks: blocks.map((b) => toComponent(b)).filter(Boolean),
      };
      if (uid === 'api::post.post') {
        data.excerpt = desc ? desc.slice(0, 500) : null;
        data.publishedDate = english.publishedDate ?? null;
      }
      if (uid === 'api::case-study.case-study') data.summary = desc || null;
      // A page's parent, only where the parent exists in Arabic (Strapi
      // resolves relations within the locale being written).
      if (uid === 'api::page.page' && english.practiceArea?.documentId) {
        const parentAr = await app.documents('api::practice-area.practice-area').findOne({
          documentId: english.practiceArea.documentId, locale: 'ar',
        });
        if (parentAr) data.practiceArea = english.practiceArea.documentId;
      }

      if (!DRY) await app.documents(uid).update({ documentId: english.documentId, locale: 'ar', data, status: 'published' });
      written.push(`${slug} (${uid.split('.').pop()}, ${blocks.length} blocks, ${(share * 100).toFixed(0)}% Arabic)`);
    }
  } finally {
    await app.destroy();
  }

  console.log(DRY ? '\n=== DRY RUN — nothing written ===' : '\n=== Arabic gaps filled ===');
  for (const w of written) console.log(`  + ${w}`);
  if (skipped.length) {
    console.log('\nnot filled:');
    for (const s of skipped) console.log(`  - ${s}`);
  }
}

const commands = { fetch: fetchAll, extract: extractAll, apply: applyAll, gaps: gapsAll };
if (!commands[command]) {
  console.error('usage: sync-from-wp.mjs fetch [--refetch] | extract | apply [--dry] | gaps [--dry] [--refetch]');
  process.exit(1);
}
commands[command]().catch((e) => {
  console.error(`sync-from-wp ${command} failed:`, e);
  process.exit(1);
});
