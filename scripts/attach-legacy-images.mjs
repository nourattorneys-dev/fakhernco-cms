#!/usr/bin/env node
/**
 * Attach media-library files to image blocks that only carry a WordPress URL.
 *
 *   DATABASE_NAME=… [DATABASE_HOST/PORT/USERNAME/PASSWORD] \
 *     node scripts/attach-legacy-images.mjs [--apply]
 *
 * Dry by default. MySQL only. Strapi should be STOPPED. Safe to re-run.
 *
 * `blocks.image` and `blocks.gallery-item` fall back to `legacySrc`, an
 * absolute fakhernco.com/wp-content URL, when no `file` is attached. Once the
 * domain points at the Next app there is no /wp-content, so those render
 * broken; the web app papers over it with LEGACY_IMAGES in src/lib/content.ts.
 *
 * In the November 2026 production database every such block's file is
 * already in the media library under the same filename. It just was never
 * attached. This attaches it: exact filename only, one match only, the same
 * photograph. Nothing is uploaded and no other field changes. Draft and
 * published rows are both fixed, so nothing needs publishing afterwards.
 *
 * It replaces fakhernco-web's relink-legacy-images.mjs for this database. That
 * script needs a write token and REST, and its --substitute table swaps in
 * different photographs, which this data turned out not to need.
 */

import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');
const APPLY = process.argv.includes('--apply');

const TYPES = [
  { table: 'components_blocks_images', related: 'blocks.image' },
  { table: 'components_blocks_gallery_items', related: 'blocks.gallery-item' },
];

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DATABASE_HOST ?? '127.0.0.1',
    port: Number(process.env.DATABASE_PORT ?? 3306),
    user: process.env.DATABASE_USERNAME ?? 'root',
    password: process.env.DATABASE_PASSWORD ?? '',
    database: process.env.DATABASE_NAME,
  });
  const stats = { attached: 0, noMatch: new Map(), ambiguous: new Map() };

  if (APPLY) await db.beginTransaction();
  try {
    for (const { table, related } of TYPES) {
      const [rows] = await db.query(
        `SELECT b.id, b.legacy_src AS src FROM ${table} b
           LEFT JOIN files_related_mph m ON m.related_type=? AND m.related_id=b.id AND m.field='file'
          WHERE m.id IS NULL AND b.legacy_src IS NOT NULL AND b.legacy_src <> ''`,
        [related],
      );
      for (const row of rows) {
        const name = decodeURIComponent(path.basename(new URL(row.src).pathname));
        const [files] = await db.query(`SELECT id FROM files WHERE name=?`, [name]);
        if (files.length === 0) { stats.noMatch.set(name, (stats.noMatch.get(name) ?? 0) + 1); continue; }
        if (files.length > 1) { stats.ambiguous.set(name, (stats.ambiguous.get(name) ?? 0) + 1); continue; }
        stats.attached += 1;
        if (APPLY) {
          await db.query(
            `INSERT INTO files_related_mph (file_id, related_id, related_type, field, \`order\`) VALUES (?, ?, ?, 'file', 1)`,
            [files[0].id, row.id, related],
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
  }

  console.log(`${APPLY ? 'attached' : 'would attach'}: ${stats.attached}`);
  for (const [n, c] of stats.noMatch) console.log(`  no file named ${n} (${c} block(s)) — left as is`);
  for (const [n, c] of stats.ambiguous) console.log(`  ${n} matches several files (${c} block(s)) — left as is`);
  if (!APPLY) console.log('--dry (default): nothing written. Re-run with --apply.');
}

main().catch((e) => {
  console.error('attach-legacy-images failed:', e);
  process.exit(1);
});
