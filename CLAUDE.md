# fakhernco-cms

Strapi 5 CMS for fakhernco.com, running as a cPanel Node.js app at
`cms.fakhernco.com` (2 GB RAM — this number shapes everything). The front end
is the separate repo `../fakhernco-web`, on Vercel.

## Deploying

Push to `main`. GitHub Actions builds the admin panel and force-pushes an
orphan `deploy` branch. Then trigger the server: cPanel → Git Version Control →
`fakhernco-cms` → Pull, then Deploy HEAD Commit (or UAPI `VersionControl::update`
with `branch=main`, then `VersionControlDeployment::create`). That runs
`.cpanel.yml` → `scripts/cpanel-pull.sh`, which syncs into `~/cms` with tar,
touches `tmp/restart.txt` and polls `/_health` until 204. Log: `~/cms-deploy.log`.
The old 30-minute cron job no longer exists (found 2026-11-29).

The web root of `cms.fakhernco.com` is `~/cms/public` (since 2026-11-29). The
project itself, `.env` included, is outside it. The app's own keys are generated
on the server into `~/cms/.secrets.json` by `app.js`.

- **`~/cms/public/.htaccess`** holds the Passenger config (app root `~/cms`,
  `app.js`, Node 22 from `~/nodevenv/cms/22`) and denies dotfiles.
- **`~/cms/.htaccess`** only denies dotfiles, as a safety net. Apache applies a
  parent folder's `.htaccess` to `public/` too, so it must never deny everything:
  the 2026-10-12 block (a catch-all `<FilesMatch ".*">` deny) made Strapi answer
  404 to every URL, because Apache handed it the 403 error page instead. That
  block is kept in `~/cms/.htaccess.deactivated-2026-10-12`. To switch the CMS
  off again, comment out the Passenger lines in `public/.htaccess`.
- **`~/cms/node_modules`** is CloudLinux's symlink into the nodevenv. The deploy
  script runs `npm ci` only when `node_modules/.fakher-installed-lock` does not
  match the lockfile; a full install takes about 4 minutes.
- **Errors:** UAPI `Stats::get_site_errors` (domain `cms.fakhernco.com`) shows
  Apache's error log. There is no Strapi log file.

```bash
curl -s https://cms.fakhernco.com/_deployed   # commit + boot time of the RUNNING process
```

Why this shape: **nothing inbound reaches the box.** SSH is refused on 22,
filtered on 2222, FTP closed, WHM inaccessible. The server pulls; CI never
pushes to it. The repo is public, so the clone needs no credentials.

## The three hard constraints

1. **`NODE_ENV=production npm run build`** — without the env var the build
   prints "✔ Building admin panel" and emits a 300 KB `dist/` with **no admin
   panel in it**. Deploying that leaves `/admin` dead while the API works.
2. **Never build on a Mac and copy `node_modules`** — darwin-arm64 `sharp`
   cannot load on Linux; the deploy reports success and Strapi won't boot.
3. **`public/uploads/` exists only on the server's disk** (1,185 files since
   2026-11-29, no backup in git; the local copy is `.tmp/prod/uploads-ready-2026-11-29.tgz`). Any sync must exclude it. The old rsync command in git
   history deletes it — never resurrect it.

## Locales

`en` (default), `ar`, `de` — created idempotently by `ensureLocales` in
`src/index.ts` on every boot. Strapi quirks that matter:

- An **unknown locale returns an empty 200**, not an error — `?locale=zz`
  looks exactly like `?locale=de`. Never use an empty list as proof a locale
  is missing (or present).
- A **single type with no localisation returns 404** (collections return
  empty). The front end treats that 404 as "not translated yet".

The contact controller (`src/api/contact-submission/controllers/submit.ts`)
holds per-locale auto-reply copy in all three languages. Since 2026-12-02 the
**phone is required and the email optional** (the firm's choice: they call
back). The auto-reply goes out only when an email was given; no email is stored
as null. The phone check (7–20 digits, Arabic-Indic digits converted) is the
same in fakhernco-web `ContactForm.tsx`, so keep the two in step. `consent`
accepts boolean **and** the string `"true"` — FormData sends strings, and the
strict `=== true` comparison once recorded `consent: false` on every enquiry.

## Scripts

Seed scripts (`remote-seed*.mjs`) iterate a `TRANSLATED` list — keep `de` in it.
They need the seed token and read/write production; there is no safe dry run
against a live editing session. `npm run verify:email-dns` checks the mail
records without credentials.

Content editing needs **no deploy** — it happens in the admin panel. Deploys
are only for code, which changes rarely.

Full reasoning and history: `DEPLOYMENT.md`.

## Syncing from WordPress (Nov 2026)

WordPress was live again from mid-September to late November 2026, and it is the
source of truth for the Legal Insights and their Arabic in that period.

- **`node migration/scripts/sync-from-wp.mjs`**:
  - `fetch` (one request at a time; the WordPress host has 1 CPU), then
    `extract`, then `apply [--dry]` with Strapi STOPPED.
  - Covers posts and categories, in English and Arabic (TranslatePress), plus
    title cards from `migration/data/wp-sync/cards`.
  - It upserts by slug and is safe to re-run. Re-run it just before launch.
- **`… sync-from-wp.mjs gaps [--dry]`:** Arabic for documents that have only
  English here but that WordPress serves in Arabic. It fills gaps only and never
  overwrites existing Arabic.
- **`node scripts/seed-team.mjs`:** the 5 consultants on /meet-your-advocates,
  with photos from `../Lawyers_profile_photos`.
- **`node scripts/restore-from-snapshot.mjs --locales de`:** restores
  localisations from the 2026-09-12 API snapshot. Only for a database without
  German; the production database has it.
- **`scripts/repair-dropped-blocks.mjs [--apply]`:** puts back the page blocks
  the September rename scripts dropped (the About Us gallery, two buttons),
  copied from the August `.tmp/data.db`. It says which it skips on purpose.
- **`scripts/attach-legacy-images.mjs [--apply]`:** attaches the media-library
  file to every image block that only had a WordPress URL. Exact filename only.

Both of the last two are MySQL-only, dry by default, and safe to re-run.

- **`scripts/site-images.mjs [--dry]`** applies `scripts/site-images.json`:
  - Approved on 2026-11-29: Unsplash photos replacing the old WordPress
    theme's demo images, and SEO filenames for the licensed January photos.
    The logo, team photos and title cards are renamed too.
  - Alt text is set per locale on the image blocks.
  - Filenames carry no random suffix: the script overrides Strapi's
    `generateFileName` while it uploads.
  - Photos go in `migration/data/site-images/` (gitignored), downloaded from
    `images.unsplash.com/<photo>?w=2400&q=82&fm=jpg`.
  - The firm wants no red shemagh in photos. Use a white ghutra or no
    headdress.
  - Round 2 (2026-11-29) added the practice area `heroImage` (header photo,
    also shown on the area's service pages), photos inserted between sections
    (`insertImages`, by heading position, identical across locales), and
    `homepageSectionOrder`. The homepage gives photos to its longest text
    sections in page order, so that ORDER decides which photo lands where.

**Preparing the production database (done once on 2026-11-29, repeatable):**
cPanel → Backup → download `fakhernco_cms` → load it into local MySQL 8.4 →
copy `../fakhernco-live-backup-2026-09-12/media/*` into `public/uploads/`.
Then, with Strapi stopped and `DATABASE_CLIENT=mysql DATABASE_NAME=…` set, run:

1. `sync-from-wp.mjs apply`
2. `sync-from-wp.mjs gaps`
3. `seed-team.mjs`
4. `migration/scripts/import-landing.mjs`
5. `repair-dropped-blocks.mjs --apply`
6. `attach-legacy-images.mjs --apply`
7. `site-images.mjs`
8. `fix-nav-labels.mjs`: the About Us menu labels per locale (aboutLinks was
   not localised, so German overwrote English and Arabic on 2026-08-21), the
   Arabic site name, and the "Why Choose Fakher & Co" title.

The result is `.tmp/prod/fakhernco_cms-ready-2026-11-29-images.sql`, and every
file it references is in `.tmp/prod/uploads-ready-2026-11-29.tgz`. Both are
gitignored, and that tarball is the `public/uploads/` the new host needs.
