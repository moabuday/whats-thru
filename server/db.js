'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS facilities(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, sector TEXT NOT NULL DEFAULT 'moh',
  governorate TEXT NOT NULL, district TEXT DEFAULT '', address TEXT DEFAULT '', phone TEXT DEFAULT '',
  whatsapp TEXT DEFAULT '', window_label TEXT DEFAULT 'شباك واتس ثرو', work_hours TEXT DEFAULT '08:00 - 15:00',
  lead_days INTEGER NOT NULL DEFAULT 3, daily_capacity INTEGER NOT NULL DEFAULT 60, closed_days TEXT NOT NULL DEFAULT '5,6',
  enabled INTEGER NOT NULL DEFAULT 0, busy INTEGER NOT NULL DEFAULT 0, busy_note TEXT DEFAULT '',
  deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
  facility_id INTEGER REFERENCES facilities(id), pass_salt TEXT NOT NULL, pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS patients(
  id INTEGER PRIMARY KEY, national_id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, phone TEXT NOT NULL,
  consent_at TEXT, is_demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, whatsapp TEXT);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id INTEGER NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS documents(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id), kind TEXT NOT NULL, filename TEXT NOT NULL,
  mime TEXT NOT NULL, size INTEGER NOT NULL, stored_as TEXT NOT NULL, expires_on TEXT, deleted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requests(
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, patient_id INTEGER NOT NULL REFERENCES patients(id),
  facility_id INTEGER NOT NULL REFERENCES facilities(id), status TEXT NOT NULL, dispense_date TEXT NOT NULL,
  note TEXT DEFAULT '', proxy_name TEXT DEFAULT '', pharmacy_note TEXT DEFAULT '', medicines TEXT DEFAULT '',
  pickup_at TEXT, amount_fils INTEGER NOT NULL DEFAULT 0, payment_status TEXT NOT NULL DEFAULT 'unpaid',
  payment_method TEXT, payment_ref TEXT, rating INTEGER, feedback TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, ready_at TEXT, collected_at TEXT);
CREATE TABLE IF NOT EXISTS request_documents(request_id INTEGER NOT NULL, document_id INTEGER NOT NULL, PRIMARY KEY(request_id, document_id));
CREATE TABLE IF NOT EXISTS request_events(id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL, actor TEXT NOT NULL, status TEXT NOT NULL, note TEXT DEFAULT '', at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL, request_id INTEGER, channel TEXT NOT NULL, kind TEXT NOT NULL,
  body TEXT NOT NULL, delivery TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT);
CREATE TABLE IF NOT EXISTS reminder_rules(
  id INTEGER PRIMARY KEY, facility_id INTEGER REFERENCES facilities(id), days_before INTEGER NOT NULL,
  send_hour INTEGER NOT NULL, channel TEXT NOT NULL, template TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS refills(patient_id INTEGER NOT NULL, facility_id INTEGER NOT NULL, next_date TEXT NOT NULL, PRIMARY KEY(patient_id, facility_id));
CREATE TABLE IF NOT EXISTS reminder_log(rule_id INTEGER, patient_id INTEGER, due_date TEXT, sent_at TEXT, PRIMARY KEY(rule_id, patient_id, due_date));
CREATE TABLE IF NOT EXISTS interest(facility_id INTEGER NOT NULL, patient_id INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY(facility_id, patient_id));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT DEFAULT '', at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_requests_facility ON requests(facility_id, status);
CREATE INDEX IF NOT EXISTS ix_requests_patient ON requests(patient_id);
`;

const DEFAULT_PAYMENTS = {
  efawateercom: { enabled: true, billerCode: '', serviceType: 'WhatsThru', mode: 'sandbox' },
  applepay: { enabled: true, merchantId: '', mode: 'sandbox' },
  googlepay: { enabled: true, merchantId: '', mode: 'sandbox' },
  cash: { enabled: true },
};
const DEFAULT_SERVICE = { refillIntervalDays: 30, baselineWaitMinutes: 60, serviceWaitMinutes: 10, maxAdvanceDays: 30 };
const DEFAULT_TEMPLATE = 'عزيزي {name}، موعد صرف علاجك في {facility} بتاريخ {date}. أرسل طلبك الآن عبر واتس ثرو ليكون جاهزاً دون انتظار.';

const normalize = (s) => String(s || '')
  .replace(/[ً-ٟـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
  .replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').trim();

const GOVERNORATES = ['العاصمة', 'إربد', 'الزرقاء', 'البلقاء', 'مادبا', 'الكرك', 'الطفيلة', 'معان', 'العقبة', 'المفرق', 'جرش', 'عجلون'];

function splitLocation(location) {
  const clean = String(location || '').replace(/\s+/g, ' ').trim();
  const n = normalize(clean);
  let governorate = GOVERNORATES.find((g) => n.startsWith(normalize(g)));
  if (!governorate && n.startsWith('عمان')) governorate = 'العاصمة';
  if (!governorate) return { governorate: 'غير محدد', district: '' };
  return { governorate, district: clean.split(' ').slice(1).join(' ').replace(/^لواء\s+/, '') };
}

// The ministry page lists hospitals of every sector without saying which is which.
// These assignments were made by hand and must be confirmed by the ministry.
const SECTORS = {
  moh: ['مستشفى البشير', 'مستشفى م. الأمير حمزة', 'مستشفى الدكتور جميل التوتنجي', 'مستشفى الزرقاء', 'مستشفى الأمير فيصل',
    'مستشفى الامير حسين بن عبدالله الثاني', 'مستشفى الحسين / السلط', 'مستشفى الشونة الجنوبية', 'مستشفى الاميرة ايمان /معدي',
    'مستشفى الأميرة سلمى بنت عبدالله', 'مستشفى النديم', 'مستشفى الاميرة بسمة', 'مستشفى الأميرة بديعة', 'مستشفى الاميرة رحمة',
    'مستشفى الاميرة راية', 'مستشفى ابو عبيدة', 'مستشفى معاذ بن جبل', 'مستشفى اليرموك', 'مستشفى الرمثا', 'مستشفى جرش',
    'مستشفى الايمان / عجلون', 'مستشفى المفرق', 'النسائية و الأطفال / المفرق', 'مستشفى الرويشد', 'مستشفى البادية الشمالية',
    'مستشفى الكرك', 'مستشفى غور الصافي', 'مستشفى الطفيلة', 'مستشفى معان', 'مستشفى الملكة رانيا', 'المركز الوطني للصحة النفسية',
    'المركز الوطني لتأهيل المدمنين', 'مركز الرعاية النفسية', 'مستشفى الكرامـة'],
  rms: ['مدينة الحسين الطـبية', 'مستشفى الملكـــة علياء', 'مستشفى الأمير هاشم بن الحسين', 'مستشفى الامير هاشم بن عبدالله الثاني',
    'مستشفى الأمير راشد بن الحسن', 'مستشفى الأمير علي بن الحسين / الكرك', 'مستشفى الأميرة هيا بنت الحسين', 'مستشفى الملك طلال',
    'مستشفى الأمير زيد بن الحسين', 'مستشفى الملكة رانيا للأطفال', 'مركز الملكة علياء لأمراض جراحة القلب', 'مستشفى الحسين'],
  university: ['مستشفى الجامعة الأردنية', 'مستشفى الملك المؤسس عبدالله الجامعي'],
};

function sectorOf(name) {
  const n = normalize(name);
  for (const [sector, list] of Object.entries(SECTORS)) if (list.some((x) => normalize(x) === n)) return sector;
  return 'private';
}

const hashPassword = (password, salt = crypto.randomBytes(16).toString('hex')) =>
  ({ salt, hash: crypto.scryptSync(password, salt, 32).toString('hex') });

const AMMAN_OFFSET = 3 * 3600e3;
const ammanDate = (d = new Date()) => new Date(d.getTime() + AMMAN_OFFSET).toISOString().slice(0, 10);
const ammanHour = (d = new Date()) => new Date(d.getTime() + AMMAN_OFFSET).getUTCHours();
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
const weekday = (ymd) => new Date(ymd + 'T00:00:00Z').getUTCDay();

function openDatabase({ dataDir, demo }) {
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'whatsthru.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  const q = {
    all: (sql, ...p) => db.prepare(sql).all(...p),
    get: (sql, ...p) => db.prepare(sql).get(...p),
    run: (sql, ...p) => db.prepare(sql).run(...p),
    tx(fn) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    close: () => db.close(),
  };
  // Databases created before patients gave their own WhatsApp number.
  if (!q.all('PRAGMA table_info(patients)').some((c) => c.name === 'whatsapp')) db.exec('ALTER TABLE patients ADD COLUMN whatsapp TEXT');
  if (!q.get('SELECT 1 FROM settings WHERE key=?', 'seeded')) q.tx(() => seed(q, demo));
  // The single sender number for every patient message, set by the admin.
  q.run('INSERT OR IGNORE INTO settings VALUES(?,?)', 'whatsapp', JSON.stringify({ enabled: true, senderNumber: '', phoneNumberId: '' }));
  return q;
}

function seed(q, demo) {
  const directory = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'moh-directory.json'), 'utf8'));
  for (const f of directory.facilities) {
    const { governorate, district } = splitLocation(f.location);
    const sector = f.type === 'hospital' ? sectorOf(f.name) : 'moh';
    const enabled = sector === 'moh' && (f.type === 'hospital' || f.type === 'comprehensive') ? 1 : 0;
    // The Sweileh number is the one printed on the service poster.
    const whatsapp = /صويلح الشامل/.test(f.name) ? '+96265344158' : '';
    q.run('INSERT INTO facilities(name,type,sector,governorate,district,address,phone,whatsapp,enabled) VALUES(?,?,?,?,?,?,?,?,?)',
      f.name.replace(/ـ+/g, ''), f.type, sector, governorate, district, f.address, f.contact, whatsapp, enabled);
  }
  q.run('INSERT INTO settings VALUES(?,?)', 'payments', JSON.stringify(DEFAULT_PAYMENTS));
  q.run('INSERT INTO settings VALUES(?,?)', 'service', JSON.stringify(DEFAULT_SERVICE));
  for (const days of [5, 3]) {
    q.run('INSERT INTO reminder_rules(facility_id,days_before,send_hour,channel,template) VALUES(NULL,?,?,?,?)', days, 9, 'whatsapp', DEFAULT_TEMPLATE);
  }

  const addUser = (username, password, name, role, facilityId) => {
    const { salt, hash } = hashPassword(password);
    q.run('INSERT INTO users(username,name,role,facility_id,pass_salt,pass_hash) VALUES(?,?,?,?,?,?)', username, name, role, facilityId, salt, hash);
  };

  if (demo) seedDemo(q, addUser);
  else {
    const password = process.env.ADMIN_PASSWORD;
    if (!password || password.length < 12) throw new Error('Set ADMIN_PASSWORD (12+ characters) before the first production start.');
    addUser('admin', password, 'مدير النظام', 'admin', null);
  }
  q.run('INSERT INTO settings VALUES(?,?)', 'seeded', JSON.stringify({ at: new Date().toISOString(), demo: !!demo }));
}

function seedDemo(q, addUser) {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'demo.json'), 'utf8'));
  const find = (pattern) => q.all('SELECT id,name FROM facilities').find((f) => pattern.test(f.name));
  for (const u of config.users) addUser(u.username, u.password, u.name, u.role, u.facility ? find(new RegExp(u.facility)).id : null);
  for (const p of config.patients) {
    // No consent yet, so the demo shows the consent step.
    q.run('INSERT INTO patients(national_id,name,phone,is_demo,created_at) VALUES(?,?,?,1,?)', p.nationalId, p.name, p.phone, new Date().toISOString());
  }

  // Synthetic history so the dashboard has something to show. Removable from the admin screen.
  let s = 42;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const pool = q.all("SELECT id,name FROM facilities WHERE enabled=1");
  const busyOnes = [/صويلح الشامل/, /مستشفى البشير/, /الجبيهة/, /الزرقاء الشامل/, /مستشفى الاميرة بسمة/, /مستشفى الكرك/, /مستشفى معان/]
    .map(find).filter(Boolean);
  const patientIds = [];
  for (let i = 1; i <= 120; i++) {
    const r = q.run('INSERT INTO patients(national_id,name,phone,is_demo,created_at) VALUES(?,?,?,1,?)',
      'DEMO' + String(i).padStart(6, '0'), `مريض تجريبي ${i}`, '+962700000000', new Date().toISOString());
    patientIds.push(Number(r.lastInsertRowid));
  }
  const methods = ['cash', 'cash', 'efawateercom', 'efawateercom', 'applepay', 'googlepay'];
  const reasons = ['وصفة طبية منتهية', 'صورة غير واضحة', 'التأمين غير ساري', 'الدواء غير متوفر'];
  const today = ammanDate();
  for (let i = 0; i < 420; i++) {
    const facility = rand() < 0.75 ? busyOnes[Math.floor(rand() * rand() * busyOnes.length)] : pool[Math.floor(rand() * pool.length)];
    const age = Math.floor(rand() * 60);
    const created = new Date(Date.now() - age * 86400e3 - rand() * 20 * 3600e3);
    const dispense = addDays(ammanDate(created), 3 + Math.floor(rand() * 4));
    const roll = rand();
    let status = dispense >= today ? (roll < 0.4 ? 'submitted' : roll < 0.65 ? 'preparing' : 'ready')
      : roll < 0.8 ? 'collected' : roll < 0.88 ? 'rejected' : roll < 0.92 ? 'cancelled' : roll < 0.96 ? 'ready' : 'preparing';
    const prepHours = 4 + rand() * rand() * 100;
    let readyAt = ['ready', 'collected'].includes(status) ? new Date(created.getTime() + prepHours * 3600e3) : null;
    if (readyAt && readyAt > new Date()) readyAt = new Date();
    const collectedAt = status === 'collected' ? new Date(Math.min(Date.now(), readyAt.getTime() + rand() * 48 * 3600e3)) : null;
    const amount = ['ready', 'collected'].includes(status) ? Math.round(500 + rand() * 7500) : 0;
    const method = status === 'collected' ? methods[Math.floor(rand() * methods.length)] : null;
    const r = q.run(`INSERT INTO requests(code,patient_id,facility_id,status,dispense_date,amount_fils,payment_status,payment_method,rating,is_demo,created_at,ready_at,collected_at)
      VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?)`,
    'DEMO-' + String(i + 1).padStart(5, '0'), patientIds[Math.floor(rand() * patientIds.length)], facility.id, status, dispense, amount,
    method ? 'paid' : 'unpaid', method, status === 'collected' && rand() < 0.5 ? 3 + Math.floor(rand() * 3) : null,
    created.toISOString(), readyAt && readyAt.toISOString(), collectedAt && collectedAt.toISOString());
    if (status === 'rejected') {
      q.run('INSERT INTO request_events(request_id,actor,status,note,at) VALUES(?,?,?,?,?)',
        Number(r.lastInsertRowid), 'demo', 'rejected', reasons[Math.floor(rand() * reasons.length)], created.toISOString());
    }
  }
  const quiet = q.all('SELECT id FROM facilities WHERE enabled=0 AND type IN (\'primary\') LIMIT 6');
  quiet.forEach((f, i) => patientIds.slice(0, 9 - i).forEach((p) => q.run('INSERT INTO interest VALUES(?,?,?)', f.id, p, new Date().toISOString())));
}

module.exports = { openDatabase, splitLocation, sectorOf, hashPassword, normalize, ammanDate, ammanHour, addDays, weekday, GOVERNORATES };
