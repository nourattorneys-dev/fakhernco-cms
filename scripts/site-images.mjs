#!/usr/bin/env node
/**
 * Put the site's photographs in place: new uploads, SEO filenames, alt text,
 * and which page slot shows which photo. Driven by scripts/site-images.json.
 *
 *   DATABASE_CLIENT=mysql DATABASE_NAME=… node scripts/site-images.mjs [--dry]
 *
 * Strapi must be STOPPED (this boots it in-process). Safe to re-run: uploads
 * and renames that are already done are skipped, and slots are rewritten to
 * the same result.
 *
 * Steps:
 *   1. Upload every `new` photo from migration/data/site-images/<file>, named
 *      exactly <file>. Strapi's default would be <file_with_underscores>_<random>.
 *      The Unsplash photographer goes in the caption.
 *   2. Rename in place every `rename` file, plus the team photos and article
 *      title cards: files on disk (original and every format), hash, url, name
 *      and alt text. Relations are untouched, so nothing else needs re-pointing.
 *      Only files something references are renamed.
 *   3. Fill each `slots` entry on every locale's draft and published row: the
 *      n-th image block gets its file and its alt text in that locale. A gallery
 *      is rebuilt with exactly the listed photos.
 *   4. Delete the image blocks listed in `removeImages`.
 */

import { readFile, rename as mv, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStrapi, compileStrapi } = require('@strapi/strapi');

const PROJECT = path.join(import.meta.dirname, '..');
const SOURCE = path.join(PROJECT, 'migration', 'data', 'site-images');
const UPLOADS = path.join(PROJECT, 'public', 'uploads');
const DRY = process.argv.includes('--dry');
const LOCALES = ['en', 'ar', 'de'];

const base = (file) => file.replace(/\.[a-z0-9]+$/i, '');
const log = (...a) => console.log(...a);

async function main() {
  const M = JSON.parse(await readFile(path.join(PROJECT, 'scripts', 'site-images.json'), 'utf8'));
  process.chdir(PROJECT);
  const app = await createStrapi(await compileStrapi()).load();
  app.log.level = 'error';
  const db = app.db.connection;
  const byKey = new Map(); // key -> { id, alt }

  try {
    // ---- 1. uploads ------------------------------------------------------
    const manipulation = app.plugin('upload').service('image-manipulation');
    const originalName = manipulation.generateFileName;
    const upload = app.plugin('upload').service('upload');
    for (const n of M.new) {
      const existing = await db('files').where({ name: n.file }).first('id');
      if (existing) { byKey.set(n.key, { id: existing.id, alt: n.alt }); continue; }
      const local = path.join(SOURCE, n.file);
      if (!existsSync(local)) throw new Error(`missing ${local} — download it first`);
      log(`upload  ${n.file}`);
      if (DRY) { byKey.set(n.key, { id: null, alt: n.alt }); continue; }
      manipulation.generateFileName = () => base(n.file);
      try {
        const { size } = await stat(local);
        const [file] = await upload.upload({
          data: { fileInfo: {
            name: n.file,
            alternativeText: n.alt.en,
            caption: `Photo by ${n.by} on Unsplash (https://unsplash.com/photos/${n.unsplash}), Unsplash License`,
          } },
          files: { filepath: local, originalFilename: n.file, mimetype: 'image/jpeg', size },
        });
        byKey.set(n.key, { id: file.id, alt: n.alt });
      } finally {
        manipulation.generateFileName = originalName;
      }
    }

    // ---- 2. renames --------------------------------------------------------
    const referenced = async (id) => Boolean(await db('files_related_mph').where({ file_id: id }).first('id'));

    async function renameFile(row, file, altEn) {
      const ext = row.ext;
      const newHash = base(file);
      const already = row.hash === newHash;
      if (!already) {
        if (await db('files').where({ hash: newHash }).whereNot({ id: row.id }).first('id')) {
          throw new Error(`hash ${newHash} is taken`);
        }
        log(`rename  ${row.name}  ->  ${file}`);
      }
      if (DRY) return;
      const formats = typeof row.formats === 'string' ? JSON.parse(row.formats || 'null') : row.formats;
      if (!already) {
        const move = async (from, to) => {
          const a = path.join(UPLOADS, from); const b = path.join(UPLOADS, to);
          if (existsSync(a) && !existsSync(b)) await mv(a, b);
        };
        await move(`${row.hash}${ext}`, `${newHash}${ext}`);
        for (const [k, f] of Object.entries(formats ?? {})) {
          const to = `${k}_${newHash}${f.ext}`;
          await move(path.basename(f.url), to);
          Object.assign(f, { hash: `${k}_${newHash}`, url: `/uploads/${to}`, name: `${k}_${file}` });
        }
      }
      await db('files').where({ id: row.id }).update({
        hash: newHash,
        url: `/uploads/${newHash}${ext}`,
        name: file,
        formats: formats ? JSON.stringify(formats) : null,
        ...(altEn ? { alternative_text: altEn } : {}),
      });
    }

    for (const r of M.rename) {
      // Several uploads can share a name (the logo was uploaded twice); the one
      // something uses is the one to rename.
      const rows = await db('files').whereIn('name', [r.from, r.file]);
      const used = [];
      for (const row of rows) if (await referenced(row.id)) used.push(row);
      const live = used.length ? used : rows;
      if (!live.length) { log(`skip    ${r.from} (not in the library)`); continue; }
      if (live.length > 1) throw new Error(`${r.from}: ${live.length} candidate files`);
      await renameFile(live[0], r.file, r.alt.en);
      byKey.set(r.key, { id: live[0].id, alt: r.alt });
    }

    // Team photos: <first>-<last>-team.jpg -> <first>-<last>-fakher-co.jpg
    for (const row of await db('files').where('name', 'like', '%-team.jpg')) {
      if (!(await referenced(row.id))) continue;
      const who = (row.alternative_text || '').replace(/,.*$/, '').trim();
      await renameFile(row, row.name.replace(/-team\.jpg$/, '-fakher-co.jpg'),
        who ? `${who}, Legal Consultant at Fakher & Co` : null);
    }
    // Article title cards: keep <slug>-card as the whole filename, no suffix.
    for (const row of await db('files').where('name', 'like', '%-card.jpg')) {
      if (row.hash === base(row.name) || !(await referenced(row.id))) continue;
      await renameFile(row, row.name, null);
    }

    // ---- 3. slots ----------------------------------------------------------
    const fileFor = (key) => {
      const f = byKey.get(key);
      if (!f) throw new Error(`no photo for key ${key}`);
      return f;
    };

    async function setRelation(q, relatedType, relatedId, fileId) {
      await q('files_related_mph').where({ related_type: relatedType, related_id: relatedId, field: 'file' }).del();
      await q('files_related_mph').insert({ file_id: fileId, related_id: relatedId, related_type: relatedType, field: 'file', order: 1 });
    }

    await db.transaction(async (trx) => {
      for (const s of M.slots) {
        const pages = await trx('pages').where({ slug: s.page }).whereIn('locale', LOCALES).select('id', 'locale');
        for (const page of pages) {
          const cmps = await trx('pages_cmps').where({ entity_id: page.id, field: 'blocks' }).orderBy('order');
          if (s.images) {
            const images = cmps.filter((c) => c.component_type === 'blocks.image');
            if (images.length < s.images.length) throw new Error(`${s.page}/${page.locale}: ${images.length} image blocks, need ${s.images.length}`);
            for (const [i, key] of s.images.entries()) {
              const f = fileFor(key);
              if (DRY) continue;
              await trx('components_blocks_images').where({ id: images[i].cmp_id }).update({ alt: f.alt[page.locale], legacy_src: null });
              await setRelation(trx, 'blocks.image', images[i].cmp_id, f.id);
            }
          }
          if (s.gallery) {
            const gallery = cmps.find((c) => c.component_type === 'blocks.gallery');
            if (!gallery) throw new Error(`${s.page}/${page.locale}: no gallery`);
            if (DRY) continue;
            const old = await trx('components_blocks_galleries_cmps').where({ entity_id: gallery.cmp_id });
            const oldIds = old.map((o) => o.cmp_id);
            if (oldIds.length) {
              await trx('files_related_mph').where({ related_type: 'blocks.gallery-item' }).whereIn('related_id', oldIds).del();
              await trx('components_blocks_galleries_cmps').where({ entity_id: gallery.cmp_id }).del();
              await trx('components_blocks_gallery_items').whereIn('id', oldIds).del();
            }
            for (const [i, key] of s.gallery.entries()) {
              const f = fileFor(key);
              const [itemId] = await trx('components_blocks_gallery_items').insert({ alt: f.alt[page.locale], legacy_src: null });
              await trx('components_blocks_galleries_cmps').insert({ entity_id: gallery.cmp_id, cmp_id: itemId, component_type: 'blocks.gallery-item', field: 'items', order: i + 1 });
              await trx('files_related_mph').insert({ file_id: f.id, related_id: itemId, related_type: 'blocks.gallery-item', field: 'file', order: 1 });
            }
          }
        }
        log(`slot    ${s.page} ${s.gallery ? `gallery [${s.gallery}]` : `images [${s.images}]`}`);
      }

      // ---- 3b. homepage hero slides -----------------------------------------
      // heroSlides is not localised, but each locale's draft and published
      // row holds its own relation rows, so all of them are written. heroImage
      // becomes the first slide: the fallback when there are fewer than two.
      if (M.homepageHero) {
        const ids = M.homepageHero.slides.map((key) => fileFor(key).id);
        for (const home of await trx('homepages').select('id')) {
          if (DRY) continue;
          const rel = { related_type: 'api::homepage.homepage', related_id: home.id };
          await trx('files_related_mph').where({ ...rel, field: 'heroSlides' }).del();
          for (const [i, fileId] of ids.entries()) {
            await trx('files_related_mph').insert({ ...rel, file_id: fileId, field: 'heroSlides', order: i + 1 });
          }
          await trx('files_related_mph').where({ ...rel, field: 'heroImage' }).del();
          await trx('files_related_mph').insert({ ...rel, file_id: ids[0], field: 'heroImage', order: 1 });
        }
        log(`hero    homepage slides [${M.homepageHero.slides}]`);
      }

      // ---- 3c. practice area header photos ----------------------------------
      // Not localised; written on every locale's draft and published row.
      for (const [slug, key] of Object.entries(M.practiceAreaHeroes ?? {})) {
        if (slug.startsWith('_')) continue;
        const fileId = fileFor(key).id;
        for (const row of await trx('practice_areas').where({ slug }).select('id')) {
          if (DRY) continue;
          const rel = { related_type: 'api::practice-area.practice-area', related_id: row.id, field: 'heroImage' };
          await trx('files_related_mph').where(rel).del();
          await trx('files_related_mph').insert({ ...rel, file_id: fileId, order: 1 });
        }
        log(`header  ${slug} [${key}]`);
      }

      // ---- 3d. photos inserted between sections ------------------------------
      // Before the n-th heading (0-based), in every locale; the structures are
      // identical across locales. Skipped where the photo is already there.
      for (const ins of M.insertImages ?? []) {
        const f = fileFor(ins.key);
        const cmpsTable = `${ins.table}_cmps`;
        const rows = await trx(ins.table).where({ slug: ins.slug }).whereIn('locale', LOCALES).select('id', 'locale');
        let added = 0;
        for (const row of rows) {
          const cmps = await trx(cmpsTable).where({ entity_id: row.id, field: 'blocks' }).orderBy('order');
          const imageIds = cmps.filter((c) => c.component_type === 'blocks.image').map((c) => c.cmp_id);
          if (imageIds.length && f.id) {
            const there = await trx('files_related_mph')
              .where({ related_type: 'blocks.image', field: 'file', file_id: f.id })
              .whereIn('related_id', imageIds)
              .first('id');
            if (there) continue;
          }
          const headings = cmps.filter((c) => c.component_type === 'blocks.heading');
          const target = headings[ins.beforeHeading];
          if (!target) throw new Error(`${ins.table}/${ins.slug}/${row.locale}: no heading #${ins.beforeHeading}`);
          const k = cmps.indexOf(target);
          const ord = k > 0 ? (Number(cmps[k - 1].order) + Number(target.order)) / 2 : Number(target.order) - 1;
          if (DRY) { added += 1; continue; }
          const [imageId] = await trx('components_blocks_images').insert({ alt: f.alt[row.locale], legacy_src: null });
          await trx(cmpsTable).insert({ entity_id: row.id, cmp_id: imageId, component_type: 'blocks.image', field: 'blocks', order: ord });
          await trx('files_related_mph').insert({ file_id: f.id, related_id: imageId, related_type: 'blocks.image', field: 'file', order: 1 });
          added += 1;
        }
        log(`insert  ${ins.table}/${ins.slug} before heading #${ins.beforeHeading + 1} [${ins.key}] on ${added} row(s)`);
      }

      // ---- 3e. homepage section photos, in order ---------------------------
      // The homepage gives its photos to its longest text sections in page
      // order, so the ORDER here decides which photo lands on which section.
      if (M.homepageSectionOrder?.order?.length) {
        const ids = M.homepageSectionOrder.order.map((key) => fileFor(key).id);
        for (const home of await trx('homepages').select('id')) {
          if (DRY) continue;
          const rel = { related_type: 'api::homepage.homepage', related_id: home.id, field: 'sectionImages' };
          await trx('files_related_mph').where(rel).del();
          for (const [i, fileId] of ids.entries()) {
            await trx('files_related_mph').insert({ ...rel, file_id: fileId, order: i + 1 });
          }
        }
        log(`home    section photos [${M.homepageSectionOrder.order}]`);
      }

      // ---- 4. removals ------------------------------------------------------
      for (const r of M.removeImages) {
        const pages = await trx('pages').where({ slug: r.page }).whereIn('locale', LOCALES).select('id', 'locale');
        for (const page of pages) {
          const images = (await trx('pages_cmps').where({ entity_id: page.id, field: 'blocks', component_type: 'blocks.image' }).orderBy('order'));
          const target = images[r.index];
          if (!target) continue;
          if (DRY) continue;
          await trx('files_related_mph').where({ related_type: 'blocks.image', related_id: target.cmp_id }).del();
          await trx('pages_cmps').where({ id: target.id }).del();
          await trx('components_blocks_images').where({ id: target.cmp_id }).del();
        }
        log(`remove  ${r.page} image #${r.index + 1}`);
      }
      if (DRY) throw Object.assign(new Error('dry run'), { dry: true });
    }).catch((e) => { if (!e.dry) throw e; });
  } finally {
    await app.destroy();
  }
  log(DRY ? '\n--dry: nothing written.' : '\ndone.');
}

main().catch((e) => {
  console.error('site-images failed:', e);
  process.exit(1);
});
