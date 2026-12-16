// One-shot deploy used by GitHub Actions: creates the database and storage if missing,
// applies the schema, deploys the Worker and syncs secrets. Safe to run on every push.
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';

if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
  console.log('⏭  CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID are not set yet — skipping deploy. Add them in GitHub Secrets and re-run.');
  process.exit(0);
}

const run = (cmd, opts = {}) => execSync(`npx wrangler ${cmd}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
const tryRun = cmd => { try { return { ok: true, out: run(cmd) }; } catch (e) { return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` }; } };
const log = m => console.log(`\n▶ ${m}`);
const template = readFileSync('wrangler.toml', 'utf8'); // read before any `create` can touch it

// 1) D1 database
log('D1 database');
const findDb = () => JSON.parse(run('d1 list --json')).find(d => d.name === 'social-hub');
let db = findDb();
if (!db) { run('d1 create social-hub --no-update-config'); db = findDb(); }
const dbId = db.uuid || db.database_id;
console.log('database:', dbId);

// 2) Media storage — R2 if the account has it enabled, otherwise Workers KV (no card needed).
log('Media storage');
let storage;
const r2 = tryRun('r2 bucket create social-hub-media --no-update-config');
if (r2.ok || /already exists|already owned/i.test(r2.out)) {
  storage = '[[r2_buckets]]\nbinding = "MEDIA"\nbucket_name = "social-hub-media"';
  console.log('using R2');
} else {
  const findKv = () => JSON.parse(run('kv namespace list')).find(n => n.title === 'social-hub-media' || n.title.endsWith('social-hub-media'));
  let ns = findKv();
  if (!ns) { run('kv namespace create social-hub-media --no-update-config'); ns = findKv(); }
  storage = `[[kv_namespaces]]\nbinding = "MEDIA_KV"\nid = "${ns.id}"`;
  console.log('R2 not enabled on this account → using free Workers KV');
}

let toml = template
  .replace('__D1_ID__', dbId)
  .replace(/# STORAGE-BEGIN[\s\S]*# STORAGE-END/, storage);
writeFileSync('wrangler.toml', toml);

// 3) Schema (idempotent)
log('Schema');
run('d1 execute social-hub --remote --file=schema.sql --yes');

// 4) Deploy
log('Deploy');
const out = run('deploy');
console.log(out);
const url = (out.match(/https:\/\/[^\s]+\.workers\.dev/) || [])[0];

// 5) Secrets from GitHub (only the ones that are set)
log('Secrets');
const NAMES = ['ADMIN_PASSWORD', 'INSTAGRAM_APP_ID', 'INSTAGRAM_APP_SECRET', 'THREADS_APP_ID', 'THREADS_APP_SECRET',
  'X_CLIENT_ID', 'X_CLIENT_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'];
const secrets = Object.fromEntries(NAMES.filter(n => process.env[n]).map(n => [n, process.env[n].trim()]));
if (!secrets.ADMIN_PASSWORD) console.warn('⚠️  ADMIN_PASSWORD is not set — you will not be able to log in.');
writeFileSync('.secrets.json', JSON.stringify(secrets));
try { run('secret bulk .secrets.json'); } finally { unlinkSync('.secrets.json'); }
console.log('set:', Object.keys(secrets).join(', ') || '(none)');

console.log(`\n✅ Social Hub is live${url ? `: ${url}` : ''}`);
if (url && process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `## ✅ Social Hub is live\n\n${url}\n\nSecrets set: ${Object.keys(secrets).join(', ')}\n`);
