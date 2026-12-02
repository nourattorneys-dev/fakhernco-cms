#!/usr/bin/env node
/**
 * Seed the team grid: the five legal consultants on /meet-your-advocates.
 *
 *   node scripts/seed-team.mjs            # Strapi must be STOPPED
 *
 * Mirrors the WordPress team page as of 2026-11-23 (names, order, the
 * firm's Arabic spellings, and the feminine Arabic title for the three
 * women). The founder is not here — he is the page's leadership section.
 *
 * Photos come from ../Lawyers_profile_photos/*_white_1820x2084.jpg (the user
 * chose the white-background set), resized to 900×1031 like the WordPress
 * uploads. Idempotent: members upsert by slug and photos are reused by name.
 */

import { existsSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';

const PROJECT = path.join(import.meta.dirname, '..');
const PHOTOS = path.join(PROJECT, '..', 'Lawyers_profile_photos');
const RESIZED = path.join(PROJECT, 'migration', 'data', 'wp-sync', 'team');

const ROLE = {
  m: { en: 'Legal Consultant', ar: 'مستشار قانوني', de: 'Rechtsberater' },
  f: { en: 'Legal Consultant', ar: 'مستشارة قانونية', de: 'Rechtsberaterin' },
};

const TEAM = [
  { slug: 'mohamed-fekry', file: 'Mohamed_Fekry', en: 'Mohamed Fekry', ar: 'محمد فكري', g: 'm' },
  { slug: 'mohamed-bassam', file: 'Mohamed_Bassam', en: 'Mohamed Bassam', ar: 'محمد بسام', g: 'm' },
  { slug: 'hager-eltahan', file: 'Hager_Eltahan', en: 'Hager Eltahan', ar: 'هاجر الطحان', g: 'f' },
  { slug: 'mariam-mohamed-atef', file: 'Mariam_Mohamed_Atef', en: 'Mariam Mohamed Atef', ar: 'مريم محمد عاطف', g: 'f' },
  { slug: 'noha-eldesouky', file: 'Noha_Eldesouky', en: 'Noha Eldesouky', ar: 'نهى الدسوقي', g: 'f' },
];

const require = createRequire(import.meta.url);
const { createStrapi, compileStrapi } = require('@strapi/strapi');

async function main() {
  await mkdir(RESIZED, { recursive: true });
  process.chdir(PROJECT);
  const app = await createStrapi(await compileStrapi()).load();
  app.log.level = 'error';
  const members = app.documents('api::team-member.team-member');
  const upload = app.plugin('upload').service('upload');

  try {
    for (const [i, m] of TEAM.entries()) {
      const src = path.join(PHOTOS, `${m.file}_white_1820x2084.jpg`);
      if (!existsSync(src)) throw new Error(`missing photo: ${src}`);
      const name = `${m.slug}-team.jpg`;
      const out = path.join(RESIZED, name);
      if (!existsSync(out)) {
        execFileSync('sips', ['-z', '1031', '900', '-s', 'formatOptions', '82', src, '--out', out], { stdio: 'ignore' });
      }

      let photo = await app.db.query('plugin::upload.file').findOne({ where: { name }, select: ['id'] });
      if (!photo) {
        const { size } = await stat(out);
        [photo] = await upload.upload({
          data: { fileInfo: { name, alternativeText: m.en, caption: null } },
          files: { filepath: out, originalFilename: name, mimetype: 'image/jpeg', size },
        });
      }

      const data = { name: m.en, slug: m.slug, role: ROLE[m.g].en, photo: photo.id, order: i + 1 };
      const existing = await members.findFirst({ filters: { slug: m.slug }, locale: 'en' });
      const documentId = existing
        ? (await members.update({ documentId: existing.documentId, locale: 'en', data, status: 'published' })).documentId
        : (await members.create({ locale: 'en', data, status: 'published' })).documentId;

      await members.update({ documentId, locale: 'ar', status: 'published', data: { name: m.ar, slug: m.slug, role: ROLE[m.g].ar } });
      await members.update({ documentId, locale: 'de', status: 'published', data: { name: m.en, slug: m.slug, role: ROLE[m.g].de } });
      console.log(`  ${i + 1}. ${m.en} / ${m.ar}`);
    }
  } finally {
    await app.destroy();
  }
}

main().catch((e) => {
  console.error('seed-team failed:', e);
  process.exit(1);
});
