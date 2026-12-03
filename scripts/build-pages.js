// Builds the static GitHub Pages demo into dist/. It reuses the real front end and
// swaps the server for pages/demo-api.js, which keeps everything in the visitor's browser.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../server/app');
const { ammanDate, GOVERNORATES } = require('../server/db');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-pages-'));
const app = createApp({ dataDir, demo: true });
const all = (sql) => app.q.all(sql);
const seed = {
  builtOn: ammanDate(),
  governorates: GOVERNORATES,
  // Real phone numbers are blanked so nobody contacts a real centre from a demo.
  facilities: all('SELECT * FROM facilities').map((f) => ({ ...f, whatsapp: '', phone: '' })),
  users: all('SELECT id,username,name,role,facility_id,active FROM users'),
  patients: all('SELECT id,national_id,name,is_demo FROM patients').map((p) => ({ ...p, phone: '', consent_at: null })),
  requests: all('SELECT * FROM requests'),
  events: all('SELECT * FROM request_events'),
  rules: all('SELECT * FROM reminder_rules'),
  interest: all('SELECT * FROM interest'),
  settings: Object.fromEntries(all("SELECT key,value FROM settings WHERE key<>'seeded'").map((s) => [s.key, JSON.parse(s.value)])),
};
app.q.close();
fs.rmSync(dataDir, { recursive: true, force: true });

fs.mkdirSync(dist, { recursive: true });
fs.cpSync(path.join(root, 'public'), dist, { recursive: true });
fs.copyFileSync(path.join(root, 'pages', 'demo-api.js'), path.join(dist, 'js', 'demo-api.js'));
fs.writeFileSync(path.join(dist, 'seed.json'), JSON.stringify(seed));
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8')
  .replace('<script src="js/core.js"></script>', '<script src="js/demo-api.js"></script>\n  <script src="js/core.js"></script>');
fs.writeFileSync(path.join(dist, 'index.html'), html);
for (const view of ['patient', 'pharmacy', 'admin']) {
  fs.mkdirSync(path.join(dist, view), { recursive: true });
  fs.writeFileSync(path.join(dist, view, 'index.html'), html.replace(/(href|src)="(styles\.css|js\/)/g, '$1="../$2'));
}
console.log('built', dist);
