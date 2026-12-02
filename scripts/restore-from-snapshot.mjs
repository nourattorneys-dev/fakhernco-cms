#!/usr/bin/env node
/**
 * Restore localisations from the 2026-09-12 API snapshot into a database.
 *
 *   node scripts/restore-from-snapshot.mjs --locales de[,ar,en] \
 *     [--types practice-areas,pages,landing-pages,site-setting] [--dry]
 *
 * Strapi must be STOPPED (this boots it in-process).
 *
 * The snapshot (../fakhernco-live-backup-2026-09-12) is an API-level export:
 * every entry, all three locales, blocks fully populated, plus all 157 media
 * files. It is the newest copy of the German and the reviewed Arabic/English
 * page copy that exists outside the production database.
 *
 * Each snapshot entry is written onto the document with the same slug in the
 * target database. An entry with no English document there is skipped and
 * reported — a localisation attaches to an existing document, it is never a
 * record of its own.
 *
 * KNOWN GAP, deliberately not papered over: the September rename scripts
 * dropped some tables, card grids, buttons and galleries from entries they
 * rewrote, so the snapshot is missing them too. Compare block types against
 * the August database before trusting a restored page (see the report).
 */

import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const PROJECT = path.join(import.meta.dirname, '..');
const SNAPSHOT = path.join(PROJECT, '..', 'fakhernco-live-backup-2026-09-12');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const LOCALES = arg('locales', 'de').split(',');
const TYPES = arg('types', 'practice-areas,pages,landing-pages,site-setting').split(',');
const DRY = process.argv.includes('--dry');

const UID = {
  pages: 'api::page.page',
  'landing-pages': 'api::landing-page.landing-page',
  'practice-areas': 'api::practice-area.practice-area',
  'site-setting': 'api::site-setting.site-setting',
};
const MEDIA_FIELDS = new Set(['file', 'heroImage', 'logo', 'ogImage', 'photo', 'featuredImage']);
const DROP = new Set(['id', 'documentId', 'createdAt', 'updatedAt', 'publishedAt', 'locale', 'localizations']);

const require = createRequire(import.meta.url);
const { createStrapi, compileStrapi } = require('@strapi/strapi');

async function main() {
  process.chdir(PROJECT);
  const app = await createStrapi(await compileStrapi()).load();
  app.log.level = 'error';
  const files = app.db.query('plugin::upload.file');
  const upload = app.plugin('upload').service('upload');
  const report = { written: 0, skipped: [], mediaLinked: 0, mediaUploaded: 0, mediaMissing: new Set() };

  /** A snapshot media object -> a file id in this database (uploading if needed). */
  async function mediaId(m) {
    if (!m || typeof m !== 'object' || !m.url) return null;
    const found = (await files.findOne({ where: { url: m.url }, select: ['id'] })) ??
      (await files.findOne({ where: { hash: m.hash ?? '__none__' }, select: ['id'] }));
    if (found) { report.mediaLinked += 1; return found.id; }
    const local = path.join(SNAPSHOT, 'media', path.basename(m.url));
    if (!existsSync(local) || DRY) { report.mediaMissing.add(m.url); return null; }
    const { size } = await stat(local);
    const [file] = await upload.upload({
      data: { fileInfo: { name: m.name, alternativeText: m.alternativeText ?? null, caption: m.caption ?? null } },
      files: { filepath: local, originalFilename: m.name, mimetype: m.mime ?? 'image/jpeg', size },
    });
    report.mediaUploaded += 1;
    return file.id;
  }

  /** Strip ids/timestamps everywhere, __component first, media -> ids. */
  async function clean(value, key) {
    if (MEDIA_FIELDS.has(key)) return Array.isArray(value) ? Promise.all(value.map(mediaId)) : mediaId(value);
    if (Array.isArray(value)) return Promise.all(value.map((v) => clean(v)));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    if (value.__component) out.__component = value.__component;
    for (const [k, v] of Object.entries(value)) {
      if (DROP.has(k) || k === '__component') continue;
      out[k] = await clean(v, k);
    }
    return out;
  }

  try {
    for (const type of TYPES) {
      const uid = UID[type];
      for (const locale of LOCALES) {
        const file = path.join(SNAPSHOT, 'content', `${type}.${locale}.json`);
        if (!existsSync(file)) continue;
        const raw = JSON.parse(await readFile(file, 'utf8'));
        const rows = Array.isArray(raw) ? raw : [raw];
        const docs = app.documents(uid);

        for (const entry of rows) {
          const { practiceArea, ...rest } = entry;
          const data = await clean(rest);

          if (type === 'site-setting') {
            const existing = await docs.findFirst({ locale });
            if (!DRY) {
              if (existing) await docs.update({ documentId: existing.documentId, locale, data, status: 'published' });
              else await docs.create({ locale, data, status: 'published' });
            }
            report.written += 1;
            continue;
          }

          const english = await docs.findFirst({ filters: { slug: entry.slug }, locale: 'en' });
          if (!english) { report.skipped.push(`${type}/${locale}/${entry.slug}`); continue; }

          // The parent relation, only where the parent exists in this locale.
          if (practiceArea?.slug) {
            const parent = await app.documents(UID['practice-areas']).findFirst({
              filters: { slug: practiceArea.slug }, locale,
            });
            if (parent) data.practiceArea = parent.documentId;
          }

          if (!DRY) await docs.update({ documentId: english.documentId, locale, data, status: 'published' });
          report.written += 1;
        }
      }
    }
  } finally {
    await app.destroy();
  }

  console.log(DRY ? '\n=== DRY RUN ===' : '\n=== restored ===');
  console.log(`entries written:  ${report.written}`);
  console.log(`media linked:     ${report.mediaLinked}   uploaded: ${report.mediaUploaded}   missing: ${report.mediaMissing.size}`);
  if (report.skipped.length) console.log(`skipped (no English document): ${report.skipped.join(', ')}`);
}

main().catch((e) => {
  console.error('restore-from-snapshot failed:', e);
  process.exit(1);
});
