/**
 * Passenger entry point for the cPanel Node.js app.
 *
 * cPanel's Node.js selector runs the application through Phusion Passenger,
 * which requires a fixed startup file and IGNORES `npm start` entirely. Set
 * "Application startup file" to `app.js` in the Node.js App interface.
 *
 * Passenger also supplies its own listening socket, so the app must NOT bind
 * a port of its own. Strapi reads HOST/PORT from config/server.ts; leaving
 * PORT unset here lets Passenger hand it the socket it expects.
 *
 * This file deliberately does no work beyond booting Strapi from the compiled
 * output — `npm run build` must have been run first, off-box. See DEPLOYMENT.md
 * for why the build does not happen on the server.
 *
 * WHY NOT compileStrapi(): it used to, and that contradicted the paragraph
 * above. compileStrapi() rebuilds the admin panel whenever `typescript` is
 * resolvable, which on this 2 GB account peaks near 1.9 GB — over the
 * CloudLinux cap, so the boot was SIGKILLed (exit 137) before it could bind a
 * port or write a single log line. Passenger then respawned it, indefinitely.
 * That loop, not traffic and not memory pressure, is what exhausted the
 * account's entry processes and CPU and returned 508 to every request —
 * including Strapi's own startup, which made it self-sustaining.
 *
 * Passing distDir explicitly runs the CI-built output and boots in ~6s. Note
 * this is also robust to `typescript` reappearing: a stray `npm install` can
 * no longer resurrect the boot-time build. If a build ever looks stale, fix it
 * in CI — do not reintroduce compileStrapi() here. The server has no headroom
 * to compile anything.
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'production';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createStrapi } = require('@strapi/strapi');

/**
 * The app's own secrets, generated ON the server the first time it boots and
 * kept in .secrets.json (mode 600, one level above the web root). Nobody has
 * to invent, paste or see them.
 *
 * They override whatever .env says. The .env on this box was publicly
 * downloadable until 2026-10-12, so every value that was in it is burnt: the
 * keys here replace them, which signs everyone out of the admin once and
 * invalidates every old API token, as rotating should. Delete .secrets.json
 * and restart to rotate again.
 *
 * The database and SMTP passwords are not generated here: they belong to
 * accounts outside the app, so they are changed there and set in .env by hand.
 */
function loadSecrets() {
  const file = path.resolve(process.cwd(), '.secrets.json');
  let secrets = {};
  try {
    secrets = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // First boot, or an unreadable file: generate below.
  }
  const random = () => crypto.randomBytes(32).toString('base64');
  const wanted = {
    APP_KEYS: () => [random(), random(), random(), random()].join(','),
    API_TOKEN_SALT: random,
    ADMIN_JWT_SECRET: random,
    TRANSFER_TOKEN_SALT: random,
    JWT_SECRET: random,
    ENCRYPTION_KEY: random,
  };
  let changed = false;
  for (const [key, make] of Object.entries(wanted)) {
    if (!secrets[key]) {
      secrets[key] = make();
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(file, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  for (const [key, value] of Object.entries(secrets)) process.env[key] = value;
}

(async () => {
  try {
    loadSecrets();
    const app = await createStrapi({
      appDir: process.cwd(),
      distDir: path.resolve(process.cwd(), 'dist'),
    }).load();
    await app.start();
  } catch (error) {
    // Passenger surfaces stderr in the cPanel error log; without this the
    // app simply fails to start with no explanation.
    console.error('[strapi] failed to start:', error);
    process.exit(1);
  }
})();
