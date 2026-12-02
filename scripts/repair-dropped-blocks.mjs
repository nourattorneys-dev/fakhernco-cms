#!/usr/bin/env node
/**
 * Put back page blocks the September 2026 rename scripts dropped.
 *
 *   DATABASE_HOST=… DATABASE_NAME=… DATABASE_USERNAME=… DATABASE_PASSWORD=… \
 *     node scripts/repair-dropped-blocks.mjs [--apply]
 *
 * Dry by default: prints every insertion with the block it lands next to.
 * MySQL only (production is MySQL). Strapi should be STOPPED. It is safe to
 * re-run: a block that is already back is skipped.
 *
 * WHY SQL AND NOT THE DOCUMENT SERVICE
 * Updating a dynamic zone through the Document Service means re-sending every
 * block on the page, fully populated, two levels deep, which is exactly how
 * the rename scripts lost these blocks in the first place. Inserting the one
 * missing component and its join row touches nothing else on the page.
 *
 * WHAT WAS LOST, AND WHAT COMES BACK
 * The rename scripts fetched 6 block types and saved the whole list back, so
 * every other type vanished from the entries they rewrote. Compared with the
 * August database (.tmp/data.db), pages lost:
 *   - about-us: the 7-photo gallery. WordPress still shows it. Restored in
 *     every locale; its items carry no text, only images.
 *   - certified-true-copy-services, construction-disputes: one call-to-action
 *     button each. Restored in en and ar, the locales August has copy for.
 *     The German pages were written after the loss and never had them.
 * Deliberately NOT restored:
 *   - home, contact-us: literal routes; the site never renders their blocks.
 *   - our-federation-partners, skp-business-federation,
 *     the-integrated-service-model: their lost buttons read "Facing a Banking
 *     Dispute? …", copy pasted from the banking page that does not belong.
 * Posts are not handled here; sync-from-wp.mjs rebuilds them from WordPress.
 */

import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const mysql = require('mysql2/promise');

const PROJECT = path.join(import.meta.dirname, '..');
const AUG = path.join(PROJECT, '.tmp', 'data.db');
const APPLY = process.argv.includes('--apply');

/**
 * Each repair: the August component to copy, where it sat, and the locales
 * to restore it in. `anchor` is how the spot is found on today's page.
 */
const REPAIRS = [
  {
    slug: 'about-us', type: 'blocks.gallery', augLocale: 'en', locales: ['en', 'ar', 'de'],
    // The gallery sat right before the timeline's first year, in every locale.
    anchor: { before: '2008' },
  },
  { slug: 'certified-true-copy-services', type: 'blocks.button', augLocale: 'en', locales: ['en'] },
  { slug: 'certified-true-copy-services', type: 'blocks.button', augLocale: 'ar', locales: ['ar'] },
  { slug: 'construction-disputes', type: 'blocks.button', augLocale: 'en', locales: ['en'] },
  { slug: 'construction-disputes', type: 'blocks.button', augLocale: 'ar', locales: ['ar'] },
];

const text = (html) =>
  String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

async function main() {
  const aug = new Database(AUG, { readonly: true });
  const db = await mysql.createConnection({
    host: process.env.DATABASE_HOST ?? '127.0.0.1',
    port: Number(process.env.DATABASE_PORT ?? 3306),
    user: process.env.DATABASE_USERNAME ?? 'root',
    password: process.env.DATABASE_PASSWORD ?? '',
    database: process.env.DATABASE_NAME,
  });

  /** A page row's blocks, in order, with their visible text. */
  async function blocksOf(pageId) {
    const [rows] = await db.query(
      `SELECT c.id, c.cmp_id, c.component_type AS type, c.\`order\` AS ord,
              COALESCE(h.text, p.html, b.text, '') AS body
         FROM pages_cmps c
         LEFT JOIN components_blocks_headings h ON c.component_type='blocks.heading' AND h.id=c.cmp_id
         LEFT JOIN components_blocks_paragraphs p ON c.component_type='blocks.paragraph' AND p.id=c.cmp_id
         LEFT JOIN components_blocks_buttons b ON c.component_type='blocks.button' AND b.id=c.cmp_id
        WHERE c.entity_id=? AND c.field='blocks' ORDER BY c.\`order\``,
      [pageId],
    );
    return rows.map((r) => ({ ...r, ord: Number(r.ord), text: text(r.body) }));
  }

  const report = [];
  if (APPLY) await db.beginTransaction();
  try {
    for (const r of REPAIRS) {
      // The August source: the component, and the text of its neighbours.
      const augPage = aug.prepare(
        `SELECT id FROM pages WHERE slug=? AND locale=? AND published_at IS NOT NULL`,
      ).get(r.slug, r.augLocale);
      const augBlocks = aug.prepare(
        `SELECT c.cmp_id, c.component_type AS type, c."order" AS ord,
                COALESCE(h.text, p.html, '') AS body
           FROM pages_cmps c
           LEFT JOIN components_blocks_headings h ON c.component_type='blocks.heading' AND h.id=c.cmp_id
           LEFT JOIN components_blocks_paragraphs p ON c.component_type='blocks.paragraph' AND p.id=c.cmp_id
          WHERE c.entity_id=? AND c.field='blocks' ORDER BY c."order"`,
      ).all(augPage.id);
      const i = augBlocks.findIndex((b) => b.type === r.type);
      const source = augBlocks[i];
      const prevText = text(augBlocks.slice(0, i).reverse().find((b) => text(b.body))?.body);

      let button = null;
      let items = [];
      if (r.type === 'blocks.button') {
        button = aug.prepare(`SELECT text, href FROM components_blocks_buttons WHERE id=?`).get(source.cmp_id);
      } else {
        items = aug.prepare(
          `SELECT gi.alt, gi.legacy_src AS legacySrc, f.name AS fileName
             FROM components_blocks_galleries_cmps gc
             JOIN components_blocks_gallery_items gi ON gi.id=gc.cmp_id
             LEFT JOIN files_related_mph m ON m.related_type='blocks.gallery-item' AND m.related_id=gi.id AND m.field='file'
             LEFT JOIN files f ON f.id=m.file_id
            WHERE gc.entity_id=? ORDER BY gc."order"`,
        ).all(source.cmp_id);
        for (const it of items) {
          const name = it.fileName ?? path.basename(it.legacySrc ?? '');
          const [[f]] = await db.query(`SELECT id FROM files WHERE name=? ORDER BY id LIMIT 1`, [name]);
          it.fileId = f?.id ?? null;
        }
      }

      for (const locale of r.locales) {
        const [pages] = await db.query(
          `SELECT id, published_at IS NOT NULL AS pub FROM pages WHERE slug=? AND locale=?`,
          [r.slug, locale],
        );
        if (!pages.length) { report.push(`SKIP ${r.slug}/${locale}: no such page`); continue; }

        for (const page of pages) {
          const label = `${r.slug}/${locale}/${page.pub ? 'published' : 'draft'}`;
          const blocks = await blocksOf(page.id);

          if (r.type === 'blocks.button' && blocks.some((b) => b.type === r.type && b.text === text(button.text))) {
            report.push(`ok   ${label}: button already there`);
            continue;
          }
          if (r.type === 'blocks.gallery' && blocks.some((b) => b.type === r.type)) {
            report.push(`ok   ${label}: gallery already there`);
            continue;
          }

          // Where it goes: before the anchor text, or after August's neighbour.
          let at;
          if (r.anchor?.before) {
            const k = blocks.findIndex((b) => b.text === r.anchor.before);
            if (k > -1) at = { ord: k ? (blocks[k - 1].ord + blocks[k].ord) / 2 : blocks[k].ord - 1, near: `before "${blocks[k].text}"` };
          } else {
            // Exact text first; then the opening words, because the September
            // terminology pass rewrote "law firm" mid-sentence in some anchors.
            let k = blocks.findIndex((b) => b.text === prevText);
            // Only a unique match counts.
            if (k < 0 && prevText.length > 20) {
              const hits = blocks.flatMap((b, n) => (b.text.startsWith(prevText.slice(0, 20)) ? [n] : []));
              if (hits.length === 1) k = hits[0];
            }
            if (k > -1) {
              const next = blocks[k + 1];
              at = { ord: next ? (blocks[k].ord + next.ord) / 2 : blocks[k].ord + 1, near: `after "${blocks[k].text.slice(0, 60)}…"` };
            }
          }
          if (!at) { report.push(`MISS ${label}: anchor not found, nothing inserted`); continue; }

          const what = button ? `button "${button.text}" -> ${button.href}` : `gallery of ${items.length} (${items.filter((x) => x.fileId).length} with files)`;
          report.push(`${APPLY ? 'ADD ' : 'add '} ${label}: ${what}, ${at.near}`);
          if (!APPLY) continue;

          let cmpId;
          if (button) {
            const [res] = await db.query(`INSERT INTO components_blocks_buttons (text, href) VALUES (?, ?)`, [button.text, button.href]);
            cmpId = res.insertId;
          } else {
            const [res] = await db.query(`INSERT INTO components_blocks_galleries () VALUES ()`);
            cmpId = res.insertId;
            for (const [n, it] of items.entries()) {
              const [ir] = await db.query(
                `INSERT INTO components_blocks_gallery_items (alt, legacy_src) VALUES (?, ?)`,
                [it.alt ?? null, it.legacySrc ?? null],
              );
              await db.query(
                `INSERT INTO components_blocks_galleries_cmps (entity_id, cmp_id, component_type, field, \`order\`) VALUES (?, ?, 'blocks.gallery-item', 'items', ?)`,
                [cmpId, ir.insertId, n + 1],
              );
              if (it.fileId) {
                await db.query(
                  `INSERT INTO files_related_mph (file_id, related_id, related_type, field, \`order\`) VALUES (?, ?, 'blocks.gallery-item', 'file', 1)`,
                  [it.fileId, ir.insertId],
                );
              }
            }
          }
          await db.query(
            `INSERT INTO pages_cmps (entity_id, cmp_id, component_type, field, \`order\`) VALUES (?, ?, ?, 'blocks', ?)`,
            [page.id, cmpId, r.type, at.ord],
          );
        }
      }
    }
    if (APPLY) await db.commit();
  } catch (e) {
    if (APPLY) await db.rollback();
    throw e;
  } finally {
    await db.end();
    aug.close();
  }

  console.log(report.join('\n'));
  console.log(APPLY ? '\napplied.' : '\n--dry (default): nothing written. Re-run with --apply.');
}

main().catch((e) => {
  console.error('repair-dropped-blocks failed:', e);
  process.exit(1);
});
