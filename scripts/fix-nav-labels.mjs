#!/usr/bin/env node
/**
 * Per-locale About Us menu labels, the Arabic site name, and the "Why Choose"
 * page title. MySQL, safe to re-run.
 *
 *   DATABASE_NAME=… node scripts/fix-nav-labels.mjs
 *
 * Why: `aboutLinks` on the site-setting single type was not marked localised,
 * so Strapi treated it as shared. Publishing the German settings on 2026-08-21
 * copied the German labels onto the English and Arabic rows, and the English
 * header showed "Unsere unverrückbaren Grundsätze". The schema now marks it
 * localised; this writes each locale's own list (draft and published).
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mysql = require('mysql2/promise');

const LINKS = {
  en: [['our-unwavering-principles', 'Our Unwavering Principles'], ['meet-your-advocates', 'Meet Your Advocates'], ['why-choose-fakherco', 'Why Choose Fakher & Co']],
  ar: [['our-unwavering-principles', 'مبادئنا الراسخة'], ['meet-your-advocates', 'تعرّف على فريقكم القانوني'], ['why-choose-fakherco', 'لماذا فاخر ومشاركوه']],
  de: [['our-unwavering-principles', 'Unsere unverrückbaren Grundsätze'], ['meet-your-advocates', 'Lernen Sie Ihre Anwälte kennen'], ['why-choose-fakherco', 'Warum Fakher & Co']],
};
// The firm's Arabic name, as chosen on 2026-11-29 (not "مكتب فاخر ومشاركوه").
const SITE_NAME = { ar: 'فاخر ومشاركوه' };
// "FakherCo" lost its ampersand on import.
const PAGE_TITLES = { 'why-choose-fakherco': { en: 'Why Choose Fakher & Co', de: 'Warum Fakher & Co' } };

const db = await mysql.createConnection({
  host: process.env.DATABASE_HOST ?? '127.0.0.1',
  port: Number(process.env.DATABASE_PORT ?? 3306),
  user: process.env.DATABASE_USERNAME ?? 'root',
  password: process.env.DATABASE_PASSWORD ?? '',
  database: process.env.DATABASE_NAME,
});
for (const [locale, links] of Object.entries(LINKS)) {
  const json = JSON.stringify(links.map(([slug, title]) => ({ slug, title })));
  const [r] = await db.query('UPDATE site_settings SET about_links=? WHERE locale=?', [json, locale]);
  console.log(`aboutLinks ${locale}: ${r.affectedRows} row(s)`);
}
for (const [locale, name] of Object.entries(SITE_NAME)) {
  const [r] = await db.query('UPDATE site_settings SET site_name=? WHERE locale=?', [name, locale]);
  console.log(`siteName ${locale}: ${r.affectedRows} row(s)`);
}
for (const [slug, titles] of Object.entries(PAGE_TITLES)) {
  for (const [locale, title] of Object.entries(titles)) {
    const [r] = await db.query('UPDATE pages SET title=? WHERE slug=? AND locale=?', [title, slug, locale]);
    console.log(`title ${slug}/${locale}: ${r.affectedRows} row(s)`);
  }
}
await db.end();
