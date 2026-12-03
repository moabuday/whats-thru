'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { openDatabase, hashPassword, ammanDate, ammanHour, addDays, weekday, GOVERNORATES } = require('./db');
const { createWhatsApp, whatsappFromEnv } = require('./whatsapp');
const { normalizeMobile } = require('../public/js/phone');

const PUBLIC = path.join(__dirname, '..', 'public');
const DOC_KINDS = ['prescription', 'insurance', 'white_card', 'report'];
const REQUIRED_KINDS = ['prescription', 'insurance', 'white_card'];
const OPEN = ['submitted', 'in_review', 'preparing', 'needs_info', 'ready'];
const MAX_FILE = 5 * 1024 * 1024;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const fail = (status, message) => { throw new HttpError(status, message); };
const now = () => new Date().toISOString();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const int = (v, min, max, label) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) fail(400, `قيمة غير صالحة: ${label}`); return n; };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

function sniff(buf) {
  if (buf.length > 12) {
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  }
  return null;
}

function createApp({ dataDir = path.join(__dirname, '..', 'data'), demo = true, whatsapp = whatsappFromEnv() } = {}) {
  const q = openDatabase({ dataDir, demo });

  // Uploaded medical documents are encrypted at rest. In production the key must come from a secret store.
  const keyFile = path.join(dataDir, 'doc.key');
  if (!process.env.DOC_KEY && !fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  const key = Buffer.from(process.env.DOC_KEY || fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  const seal = (buf) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([c.update(buf), c.final()]); return Buffer.concat([iv, c.getAuthTag(), body]); };
  const unseal = (buf) => { const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12)); d.setAuthTag(buf.subarray(12, 28)); return Buffer.concat([d.update(buf.subarray(28)), d.final()]); };

  const setting = (k) => JSON.parse(q.get('SELECT value FROM settings WHERE key=?', k).value);
  const saveSetting = (k, v) => q.run('UPDATE settings SET value=? WHERE key=?', JSON.stringify(v), k);
  const audit = (actor, action, detail = '') => q.run('INSERT INTO audit(actor,action,detail,at) VALUES(?,?,?,?)', actor, action, detail, now());
  const facility = (id) => q.get('SELECT * FROM facilities WHERE id=? AND deleted=0', id) || fail(404, 'المنشأة غير موجودة');

  const gateway = createWhatsApp(whatsapp, q, audit, () => setting('whatsapp'));

  function notify(patientId, requestId, kind, body, channel = 'whatsapp') {
    const add = (ch, delivery) => q.run('INSERT INTO notifications(patient_id,request_id,channel,kind,body,delivery,created_at) VALUES(?,?,?,?,?,?,?)', patientId, requestId, ch, kind, body, delivery, now());
    add('app', 'delivered');
    // WhatsApp rows are queued and sent after the transaction commits. SMS has no gateway yet.
    if (channel !== 'app') add(channel, channel === 'whatsapp' ? gateway.initialDelivery(kind, patientId) : 'not_connected');
  }

  function newSession(kind, refId, hours) {
    const token = crypto.randomBytes(32).toString('base64url');
    q.run('DELETE FROM sessions WHERE expires_at<?', now());
    q.run('INSERT INTO sessions VALUES(?,?,?,?)', sha(token), kind, refId, new Date(Date.now() + hours * 3600e3).toISOString());
    return token;
  }

  function identify(req) {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    if (!token) return null;
    const s = q.get('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?', sha(token), now());
    if (!s) return null;
    if (s.kind === 'patient') { const p = q.get('SELECT * FROM patients WHERE id=?', s.ref_id); return p && { role: 'patient', id: p.id, patient: p, token }; }
    const u = q.get('SELECT * FROM users WHERE id=? AND active=1', s.ref_id);
    return u && { role: u.role, id: u.id, user: u, token };
  }

  const requestSelect = `SELECT r.*, f.name facility_name, f.governorate, f.whatsapp facility_whatsapp, f.window_label,
    p.name patient_name, p.national_id, COALESCE(NULLIF(p.whatsapp,''), p.phone) patient_phone FROM requests r JOIN facilities f ON f.id=r.facility_id JOIN patients p ON p.id=r.patient_id`;
  const documentView = (d) => ({ id: d.id, kind: d.kind, filename: d.filename, mime: d.mime, size: d.size, expiresOn: d.expires_on, createdAt: d.created_at, expired: !!d.expires_on && d.expires_on < ammanDate() });
  const withDetail = (r) => ({
    ...r,
    documents: q.all('SELECT d.* FROM documents d JOIN request_documents x ON x.document_id=d.id WHERE x.request_id=?', r.id).map(documentView),
    events: q.all('SELECT actor,status,note,at FROM request_events WHERE request_id=? ORDER BY id', r.id),
  });
  const event = (requestId, actor, status, note = '') => q.run('INSERT INTO request_events(request_id,actor,status,note,at) VALUES(?,?,?,?,?)', requestId, actor, status, note, now());

  function usableDocuments(patientId, ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 12) fail(400, 'اختر الوثائق المطلوبة');
    const docs = [...new Set(ids.map(Number))].map((id) => q.get('SELECT * FROM documents WHERE id=? AND patient_id=? AND deleted=0', id, patientId) || fail(400, 'وثيقة غير موجودة'));
    if (docs.some((d) => d.expires_on && d.expires_on < ammanDate())) fail(400, 'إحدى الوثائق منتهية الصلاحية، يرجى رفع نسخة حديثة');
    const missing = REQUIRED_KINDS.filter((k) => !docs.some((d) => d.kind === k));
    if (missing.length) fail(400, 'يجب إرفاق الوصفة الطبية والتأمين/الإعفاء والكرت الأبيض أو التحويلة');
    return docs;
  }

  function ownRequest(who, id) {
    return q.get(requestSelect + ' WHERE r.id=? AND r.patient_id=?', id, who.id) || fail(404, 'الطلب غير موجود');
  }
  function staffRequest(who, id) {
    const r = q.get(requestSelect + ' WHERE r.id=?', id);
    if (!r || (who.role === 'pharmacist' && r.facility_id !== who.user.facility_id)) fail(404, 'الطلب غير موجود');
    return r;
  }

  function runReminders({ ignoreHour = false } = {}) {
    const today = ammanDate();
    let sent = 0;
    for (const refill of q.all('SELECT r.*, f.name facility_name, p.name patient_name FROM refills r JOIN facilities f ON f.id=r.facility_id AND f.deleted=0 AND f.enabled=1 JOIN patients p ON p.id=r.patient_id WHERE r.next_date>=?', today)) {
      const own = q.all('SELECT * FROM reminder_rules WHERE facility_id=?', refill.facility_id);
      const rules = (own.length ? own : q.all('SELECT * FROM reminder_rules WHERE facility_id IS NULL')).filter((x) => x.enabled);
      if (q.get(`SELECT 1 FROM requests WHERE patient_id=? AND facility_id=? AND status IN (${OPEN.map(() => '?')})`, refill.patient_id, refill.facility_id, ...OPEN)) continue;
      for (const rule of rules) {
        if (addDays(refill.next_date, -rule.days_before) !== today || (!ignoreHour && ammanHour() < rule.send_hour)) continue;
        if (q.get('SELECT 1 FROM reminder_log WHERE rule_id=? AND patient_id=? AND due_date=?', rule.id, refill.patient_id, refill.next_date)) continue;
        const values = { name: refill.patient_name, facility: refill.facility_name, date: refill.next_date };
        notify(refill.patient_id, null, 'reminder', rule.template.replace(/\{(name|facility|date)\}/g, (_, k) => values[k]), rule.channel);
        q.run('INSERT INTO reminder_log VALUES(?,?,?,?)', rule.id, refill.patient_id, refill.next_date, now());
        sent++;
      }
    }
    return sent;
  }

  function dashboard(params) {
    const today = ammanDate();
    const to = isDate(params.get('to')) ? params.get('to') : today;
    const from = isDate(params.get('from')) ? params.get('from') : addDays(to, -29);
    const governorate = params.get('governorate') || '';
    const facilityId = Number(params.get('facilityId')) || 0;
    const inScope = (r) => (!governorate || r.governorate === governorate) && (!facilityId || r.facility_id === facilityId);
    const all = q.all(requestSelect).filter(inScope);
    const rows = all.filter((r) => { const d = ammanDate(new Date(r.created_at)); return d >= from && d <= to; });
    const service = setting('service');
    const avg = (list) => (list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10 : null);
    const hours = (a, b) => (Date.parse(b) - Date.parse(a)) / 3600e3;
    const group = (list, keyOf) => list.reduce((m, r) => m.set(keyOf(r), [...(m.get(keyOf(r)) || []), r]), new Map());
    const summarize = (list) => {
      const ready = list.filter((r) => r.ready_at);
      const onTime = ready.filter((r) => ammanDate(new Date(r.ready_at)) <= r.dispense_date);
      const due = list.filter((r) => r.ready_at || (r.dispense_date < today && ['submitted', 'in_review', 'preparing'].includes(r.status)));
      return {
        total: list.length,
        collected: list.filter((r) => r.status === 'collected').length,
        open: list.filter((r) => OPEN.includes(r.status)).length,
        rejected: list.filter((r) => r.status === 'rejected').length,
        prepHours: avg(ready.map((r) => hours(r.created_at, r.ready_at))),
        onTimePercent: due.length ? Math.round((onTime.length / due.length) * 100) : null,
      };
    };

    const totals = summarize(rows);
    const rated = rows.filter((r) => r.rating);
    const perPatient = group(rows, (r) => r.patient_id);
    const paid = rows.filter((r) => r.payment_status === 'paid');
    const daily = [];
    const byDay = group(rows, (r) => ammanDate(new Date(r.created_at)));
    for (let d = from, i = 0; d <= to && i < 366; d = addDays(d, 1), i++) daily.push({ date: d, count: (byDay.get(d) || []).length });
    const statuses = [...group(rows, (r) => r.status)].map(([k, v]) => ({ key: k, count: v.length }));
    const governorates = [...group(rows, (r) => r.governorate)].map(([k, v]) => ({ name: k, ...summarize(v) })).sort((a, b) => b.total - a.total);
    const facilities = [...group(rows, (r) => r.facility_id)].map(([k, v]) => ({ id: k, name: v[0].facility_name, governorate: v[0].governorate, ...summarize(v) })).sort((a, b) => b.total - a.total);
    const payments = [...group(paid, (r) => r.payment_method)].map(([k, v]) => ({ method: k, count: v.length, amountFils: v.reduce((a, r) => a + r.amount_fils, 0) })).sort((a, b) => b.count - a.count);
    const reasons = new Map();
    const ids = new Set(rows.map((r) => r.id));
    for (const e of q.all("SELECT request_id,note FROM request_events WHERE status IN ('rejected','needs_info')")) if (ids.has(e.request_id)) reasons.set(e.note, (reasons.get(e.note) || 0) + 1);

    const places = q.all('SELECT * FROM facilities WHERE deleted=0').filter((f) => (!governorate || f.governorate === governorate) && (!facilityId || f.id === facilityId));
    const enabled = places.filter((f) => f.enabled);
    const staffed = new Set(q.all("SELECT facility_id FROM users WHERE role='pharmacist' AND active=1").map((u) => u.facility_id));
    const brief = (r) => ({ code: r.code, facility: r.facility_name, date: r.dispense_date, status: r.status });
    const overdue = all.filter((r) => r.dispense_date < today && ['submitted', 'in_review', 'preparing'].includes(r.status));
    const uncollected = all.filter((r) => r.status === 'ready' && r.ready_at && Date.now() - Date.parse(r.ready_at) > 3 * 86400e3);
    const demand = q.all('SELECT facility_id, COUNT(*) n FROM interest GROUP BY facility_id ORDER BY n DESC')
      .map((x) => ({ ...places.find((f) => f.id === x.facility_id), n: x.n })).filter((x) => x.id && !x.enabled).slice(0, 10)
      .map((x) => ({ name: x.name, governorate: x.governorate, count: x.n }));
    return {
      from, to, totals,
      patients: perPatient.size,
      repeatPatients: [...perPatient.values()].filter((v) => v.length > 1).length,
      rating: avg(rated.map((r) => r.rating)), ratingCount: rated.length,
      hoursSaved: Math.round((totals.collected * Math.max(0, service.baselineWaitMinutes - service.serviceWaitMinutes)) / 60),
      assumptions: { baselineWaitMinutes: service.baselineWaitMinutes, serviceWaitMinutes: service.serviceWaitMinutes },
      revenueFils: paid.reduce((a, r) => a + r.amount_fils, 0),
      daily, statuses, governorates, facilities: facilities.slice(0, 25), payments,
      reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count).slice(0, 8),
      gaps: {
        enabledFacilities: enabled.length,
        withoutWhatsapp: enabled.filter((f) => !f.whatsapp).length,
        withoutStaff: enabled.filter((f) => !staffed.has(f.id)).length,
        busy: enabled.filter((f) => f.busy).map((f) => f.name),
        overdue: overdue.length, overdueList: overdue.slice(0, 15).map(brief),
        uncollected: uncollected.length, uncollectedList: uncollected.slice(0, 15).map(brief),
        uncoveredGovernorates: governorate || facilityId ? [] : GOVERNORATES.filter((g) => !enabled.some((f) => f.governorate === g)),
        demand,
      },
      containsDemoData: !!q.get('SELECT 1 FROM requests WHERE is_demo=1'),
    };
  }

  const routes = [];
  const route = (method, pattern, roles, handler) => routes.push({ method, regex: new RegExp('^' + pattern.replace(/:id/g, '(\\d+)') + '$'), roles, handler });
  const STAFF = ['pharmacist', 'admin'];
  const loginFailures = new Map();

  route('GET', '/api/config', null, () => ({
    demo,
    governorates: GOVERNORATES,
    maxAdvanceDays: setting('service').maxAdvanceDays,
    whatsappSender: setting('whatsapp').senderNumber,
    demoPatients: demo ? q.all("SELECT national_id nationalId,name FROM patients WHERE is_demo=1 AND national_id NOT LIKE 'DEMO%'") : [],
  }));
  route('POST', '/api/auth/demo', null, ({ body }) => {
    if (!demo) fail(404, 'غير متاح');
    const p = q.get('SELECT * FROM patients WHERE national_id=? AND is_demo=1', str(body.nationalId, 20)) || fail(404, 'مستخدم تجريبي غير موجود');
    return { token: newSession('patient', p.id, 12) };
  });
  // Hand-off from Sanad: a short-lived, HMAC-signed assertion. To be replaced by Sanad's real SSO protocol.
  route('POST', '/api/auth/sanad', null, ({ body }) => {
    const secret = process.env.SANAD_SHARED_SECRET;
    if (!secret) fail(503, 'تكامل سند غير مفعّل بعد');
    const [payload, signature] = str(body.assertion, 4000).split('.');
    const expected = crypto.createHmac('sha256', secret).update(payload || '').digest('base64url');
    if (!signature || signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) fail(401, 'تعذر التحقق من الهوية');
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    if (!claims.nationalId || !(claims.exp * 1000 > Date.now()) || claims.exp * 1000 > Date.now() + 10 * 60e3) fail(401, 'رمز الدخول منتهي');
    q.run('INSERT INTO patients(national_id,name,phone,created_at) VALUES(?,?,?,?) ON CONFLICT(national_id) DO UPDATE SET name=excluded.name, phone=excluded.phone',
      str(claims.nationalId, 20), str(claims.name, 100), str(claims.phone, 20), now());
    return { token: newSession('patient', q.get('SELECT id FROM patients WHERE national_id=?', str(claims.nationalId, 20)).id, 2) };
  });
  route('POST', '/api/auth/staff', null, ({ body }) => {
    const username = str(body.username, 50).toLowerCase();
    const record = loginFailures.get(username);
    if (record && record.count >= 5 && Date.now() - record.at < 5 * 60e3) fail(429, 'محاولات كثيرة، حاول بعد خمس دقائق');
    const u = q.get('SELECT * FROM users WHERE username=? AND active=1', username);
    const ok = u && crypto.timingSafeEqual(Buffer.from(hashPassword(String(body.password || ''), u.pass_salt).hash), Buffer.from(u.pass_hash));
    if (!ok) { loginFailures.set(username, { count: (record && Date.now() - record.at < 5 * 60e3 ? record.count : 0) + 1, at: Date.now() }); fail(401, 'اسم المستخدم أو كلمة المرور غير صحيحة'); }
    loginFailures.delete(username);
    audit(u.username, 'login');
    return { token: newSession('staff', u.id, 10) };
  });
  route('POST', '/api/auth/logout', ['patient', ...STAFF], ({ who }) => { q.run('DELETE FROM sessions WHERE token_hash=?', sha(who.token)); return {}; });

  route('GET', '/api/me', ['patient', ...STAFF], ({ who }) => who.role === 'patient'
    ? { role: 'patient', name: who.patient.name, nationalId: who.patient.national_id, phone: who.patient.phone, whatsapp: who.patient.whatsapp || '', consented: !!who.patient.consent_at, unread: q.get("SELECT COUNT(*) n FROM notifications WHERE patient_id=? AND channel='app' AND read_at IS NULL", who.id).n }
    : { role: who.role, name: who.user.name, username: who.user.username, facility: who.user.facility_id ? facility(who.user.facility_id) : null });
  route('POST', '/api/me/consent', ['patient'], ({ who }) => { q.run('UPDATE patients SET consent_at=? WHERE id=?', now(), who.id); return {}; });

  route('POST', '/api/me/whatsapp', ['patient'], ({ who, body }) => {
    const number = normalizeMobile(str(body.number, 30)) || fail(400, 'رقم الواتساب غير صحيح. مثال: 0791234567');
    q.run('UPDATE patients SET whatsapp=? WHERE id=?', number, who.id);
    return { whatsapp: number };
  });

  route('GET', '/api/facilities', ['patient', ...STAFF],() => q.all(`SELECT id,name,type,sector,governorate,district,address,phone,whatsapp,window_label,work_hours,lead_days,closed_days,enabled,busy,busy_note FROM facilities WHERE deleted=0 ORDER BY enabled DESC, name`));
  route('POST', '/api/facilities/:id/interest', ['patient'], ({ who, id }) => { facility(id); q.run('INSERT OR IGNORE INTO interest VALUES(?,?,?)', id, who.id, now()); return {}; });
  route('GET', '/api/payment-methods', ['patient', ...STAFF], () => Object.entries(setting('payments')).filter(([, v]) => v.enabled).map(([method, v]) => ({ method, mode: v.mode || null })));

  route('GET', '/api/documents', ['patient'], ({ who }) => q.all('SELECT * FROM documents WHERE patient_id=? AND deleted=0 ORDER BY id DESC', who.id).map(documentView));
  route('POST', '/api/documents', ['patient'], ({ who, body }) => {
    if (!who.patient.consent_at) fail(403, 'يجب الموافقة على حفظ الوثائق أولاً');
    if (!DOC_KINDS.includes(body.kind)) fail(400, 'نوع وثيقة غير معروف');
    const data = Buffer.from(String(body.data || ''), 'base64');
    if (!data.length || data.length > MAX_FILE) fail(400, 'حجم الملف يجب ألا يتجاوز 5 ميجابايت');
    const mime = sniff(data) || fail(400, 'يُسمح بالصور (JPG, PNG, WEBP) أو ملفات PDF فقط');
    if (body.expiresOn && !isDate(body.expiresOn)) fail(400, 'تاريخ انتهاء غير صالح');
    if (q.get('SELECT COUNT(*) n FROM documents WHERE patient_id=? AND deleted=0', who.id).n >= 40) fail(400, 'بلغت الحد الأقصى للوثائق، احذف بعضها أولاً');
    const storedAs = crypto.randomUUID() + '.bin';
    fs.writeFileSync(path.join(dataDir, 'uploads', storedAs), seal(data));
    const r = q.run('INSERT INTO documents(patient_id,kind,filename,mime,size,stored_as,expires_on,created_at) VALUES(?,?,?,?,?,?,?,?)',
      who.id, body.kind, str(body.filename, 120) || 'document', mime, data.length, storedAs, body.expiresOn || null, now());
    return documentView(q.get('SELECT * FROM documents WHERE id=?', Number(r.lastInsertRowid)));
  });
  route('DELETE', '/api/documents/:id', ['patient'], ({ who, id }) => {
    const d = q.get('SELECT * FROM documents WHERE id=? AND patient_id=? AND deleted=0', id, who.id) || fail(404, 'غير موجود');
    if (q.get(`SELECT 1 FROM request_documents x JOIN requests r ON r.id=x.request_id WHERE x.document_id=? AND r.status IN (${OPEN.map(() => '?')})`, id, ...OPEN)) fail(409, 'الوثيقة مرفقة بطلب قيد المعالجة');
    // Kept in the pharmacy record if it was ever submitted; otherwise removed from disk.
    q.run('UPDATE documents SET deleted=1 WHERE id=?', id);
    if (!q.get('SELECT 1 FROM request_documents WHERE document_id=?', id)) fs.rmSync(path.join(dataDir, 'uploads', d.stored_as), { force: true });
    return {};
  });
  route('GET', '/api/documents/:id/file', ['patient', ...STAFF], ({ who, id }) => {
    const d = q.get('SELECT * FROM documents WHERE id=?', id);
    const allowed = d && (who.role === 'admin'
      || (who.role === 'patient' && d.patient_id === who.id && !d.deleted)
      || (who.role === 'pharmacist' && q.get('SELECT 1 FROM request_documents x JOIN requests r ON r.id=x.request_id WHERE x.document_id=? AND r.facility_id=?', id, who.user.facility_id)));
    if (!allowed) fail(404, 'غير موجود');
    if (who.role !== 'patient') audit(who.user.username, 'view_document', `document ${id}`);
    return { file: unseal(fs.readFileSync(path.join(dataDir, 'uploads', d.stored_as))), mime: d.mime };
  });

  route('GET', '/api/requests', ['patient'], ({ who }) => q.all(requestSelect + ' WHERE r.patient_id=? ORDER BY r.id DESC', who.id).map(withDetail));
  route('POST', '/api/requests', ['patient'], ({ who, body }) => {
    if (!who.patient.whatsapp) fail(400, 'أدخل رقم الواتساب قبل إرسال الطلب');
    const f = facility(int(body.facilityId, 1, 1e9, 'المنشأة'));
    if (!f.enabled) fail(409, 'الخدمة غير مفعّلة في هذه المنشأة');
    if (f.busy) fail(409, f.busy_note || 'الصيدلية مشغولة حالياً ولا تستقبل طلبات جديدة');
    const today = ammanDate();
    const date = str(body.dispenseDate, 10);
    if (!isDate(date)) fail(400, 'حدد موعد الصرف');
    if (date < addDays(today, f.lead_days)) fail(400, `يجب إرسال الطلب قبل ${f.lead_days} أيام على الأقل من موعد الصرف`);
    if (date > addDays(today, setting('service').maxAdvanceDays)) fail(400, 'موعد الصرف بعيد جداً');
    if (f.closed_days.split(',').includes(String(weekday(date)))) fail(400, 'الصيدلية مغلقة في هذا اليوم');
    if (q.get("SELECT COUNT(*) n FROM requests WHERE facility_id=? AND dispense_date=? AND status NOT IN ('cancelled','rejected')", f.id, date).n >= f.daily_capacity) fail(409, 'اكتمل عدد الطلبات لهذا اليوم، اختر يوماً آخر');
    if (q.get(`SELECT 1 FROM requests WHERE patient_id=? AND facility_id=? AND status IN (${OPEN.map(() => '?')})`, who.id, f.id, ...OPEN)) fail(409, 'لديك طلب قائم في هذه المنشأة');
    const docs = usableDocuments(who.id, body.documentIds);
    return q.tx(() => {
      const code = 'WT-' + today.slice(2).replace(/-/g, '') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      const id = Number(q.run('INSERT INTO requests(code,patient_id,facility_id,status,dispense_date,note,proxy_name,created_at) VALUES(?,?,?,?,?,?,?,?)',
        code, who.id, f.id, 'submitted', date, str(body.note), str(body.proxyName, 100), now()).lastInsertRowid);
      docs.forEach((d) => q.run('INSERT INTO request_documents VALUES(?,?)', id, d.id));
      event(id, 'patient', 'submitted');
      notify(who.id, id, 'submitted', `استلمنا طلبك رقم ${code} لدى ${f.name}. سنعلمك عند جاهزية العلاج.`);
      return withDetail(ownRequest(who, id));
    });
  });
  route('POST', '/api/requests/:id/cancel', ['patient'], ({ who, id }) => {
    const r = ownRequest(who, id);
    if (!['submitted', 'in_review', 'needs_info'].includes(r.status)) fail(409, 'لا يمكن إلغاء الطلب في هذه المرحلة');
    q.run("UPDATE requests SET status='cancelled' WHERE id=?", id);
    event(id, 'patient', 'cancelled');
    return {};
  });
  route('POST', '/api/requests/:id/resubmit', ['patient'], ({ who, id, body }) => {
    const r = ownRequest(who, id);
    if (r.status !== 'needs_info') fail(409, 'الطلب لا يحتاج إلى استكمال');
    const docs = usableDocuments(who.id, body.documentIds);
    q.tx(() => {
      q.run('DELETE FROM request_documents WHERE request_id=?', id);
      docs.forEach((d) => q.run('INSERT INTO request_documents VALUES(?,?)', id, d.id));
      q.run("UPDATE requests SET status='submitted' WHERE id=?", id);
      event(id, 'patient', 'submitted', 'استكمال الوثائق');
    });
    return {};
  });
  const markPaid = (r, method, ref) => {
    q.run("UPDATE requests SET payment_status='paid', payment_method=?, payment_ref=? WHERE id=?", method, ref, r.id);
    event(r.id, 'payment', 'paid', method);
  };
  const payable = (r) => { if (r.status !== 'ready' || r.payment_status === 'paid' || r.amount_fils <= 0) fail(409, 'لا يوجد مبلغ مستحق على هذا الطلب'); };
  route('POST', '/api/requests/:id/pay', ['patient'], ({ who, id, body }) => {
    const r = ownRequest(who, id);
    payable(r);
    const method = String(body.method);
    const config = Object.hasOwn(setting('payments'), method) ? setting('payments')[method] : null;
    if (!config?.enabled) fail(409, 'طريقة الدفع غير متاحة');
    if (method === 'cash') {
      q.run("UPDATE requests SET payment_method='cash', payment_status='unpaid', payment_ref=NULL WHERE id=?", id);
      return { message: 'ادفع نقداً عند شباك الاستلام' };
    }
    if (config.mode !== 'sandbox') fail(501, 'بوابة الدفع الحقيقية لم تُربط بعد');
    if (method === 'efawateercom') {
      const bill = 'SIM-EFW-' + crypto.randomInt(1e7, 1e8);
      q.run("UPDATE requests SET payment_method=?, payment_status='pending', payment_ref=? WHERE id=?", method, bill, id);
      return { message: `رقم الفاتورة التجريبي: ${bill}` };
    }
    markPaid(r, method, 'SIM-' + crypto.randomBytes(5).toString('hex').toUpperCase());
    return { message: 'تمت عملية دفع تجريبية، لم يُخصم أي مبلغ' };
  });
  // Stands in for the eFawateercom payment notification while in sandbox mode.
  route('POST', '/api/requests/:id/pay/simulate-confirm', ['patient'], ({ who, id }) => {
    const r = ownRequest(who, id);
    payable(r);
    if (!demo || r.payment_status !== 'pending' || setting('payments').efawateercom.mode !== 'sandbox') fail(409, 'غير متاح');
    markPaid(r, 'efawateercom', r.payment_ref);
    return {};
  });
  route('POST', '/api/requests/:id/rate', ['patient'], ({ who, id, body }) => {
    if (ownRequest(who, id).status !== 'collected') fail(409, 'يمكن التقييم بعد الاستلام');
    q.run('UPDATE requests SET rating=?, feedback=? WHERE id=?', int(body.rating, 1, 5, 'التقييم'), str(body.feedback), id);
    return {};
  });
  route('GET', '/api/notifications', ['patient'], ({ who }) => q.all("SELECT id,kind,body,created_at,read_at FROM notifications WHERE patient_id=? AND channel='app' ORDER BY id DESC LIMIT 100", who.id));
  route('POST', '/api/notifications/read', ['patient'], ({ who }) => { q.run('UPDATE notifications SET read_at=? WHERE patient_id=? AND read_at IS NULL', now(), who.id); return {}; });

  route('GET', '/api/staff/queue', STAFF, ({ who, query }) => {
    const facilityId = who.role === 'pharmacist' ? who.user.facility_id : Number(query.get('facilityId')) || 0;
    const search = str(query.get('q'), 50);
    const where = [];
    const args = [];
    if (facilityId) { where.push('r.facility_id=?'); args.push(facilityId); }
    if (search) { where.push('(r.code LIKE ? OR p.national_id LIKE ? OR p.name LIKE ?)'); args.push(...Array(3).fill(`%${search}%`)); }
    const rows = q.all(requestSelect + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY r.dispense_date, r.id', ...args);
    const counts = {};
    rows.forEach((r) => { counts[r.status] = (counts[r.status] || 0) + 1; });
    const status = query.get('status') || 'active';
    const match = (r) => status === 'all' || (status === 'active' ? ['submitted', 'in_review', 'preparing'].includes(r.status) : r.status === status);
    const list = rows.filter(match);
    if (!['active', 'submitted', 'in_review', 'preparing', 'needs_info', 'ready'].includes(status)) list.reverse();
    return { counts, total: list.length, requests: list.slice(0, 200), today: ammanDate() };
  });
  route('GET', '/api/staff/requests/:id', STAFF, ({ who, id }) => {
    const r = staffRequest(who, id);
    audit(who.user.username, 'view_request', r.code);
    const messages = q.all("SELECT kind,delivery,created_at FROM notifications WHERE request_id=? AND channel='whatsapp' ORDER BY id", id);
    return { ...withDetail(r), messages, history: q.all('SELECT id,code,status,dispense_date,medicines,created_at FROM requests WHERE patient_id=? AND facility_id=? AND id<>? ORDER BY id DESC LIMIT 12', r.patient_id, r.facility_id, id) };
  });
  route('POST', '/api/staff/requests/:id/action', STAFF, ({ who, id, body }) => {
    const r = staffRequest(who, id);
    const note = str(body.note);
    const allowed = {
      review: ['submitted'], prepare: ['submitted', 'in_review'], needs_info: ['submitted', 'in_review', 'preparing'],
      reject: ['submitted', 'in_review', 'preparing', 'needs_info'], ready: ['submitted', 'in_review', 'preparing'], collect: ['ready'],
    };
    const action = String(body.action);
    if (!Object.hasOwn(allowed, action)) fail(400, 'إجراء غير معروف');
    if (!allowed[action].includes(r.status)) fail(409, 'لا يمكن تنفيذ هذا الإجراء على حالة الطلب الحالية');
    if (['needs_info', 'reject'].includes(action) && !note) fail(400, 'اكتب السبب');
    q.tx(() => {
      let status;
      if (action === 'review') status = 'in_review';
      if (action === 'prepare') status = 'preparing';
      if (action === 'needs_info') { status = 'needs_info'; notify(r.patient_id, id, status, `طلبك ${r.code} بحاجة إلى استكمال: ${note}`); }
      if (action === 'reject') { status = 'rejected'; notify(r.patient_id, id, status, `تعذر تنفيذ طلبك ${r.code}: ${note}`); }
      if (action === 'ready') {
        status = 'ready';
        const pickup = str(body.pickupAt, 16);
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(pickup) || pickup.slice(0, 10) < ammanDate()) fail(400, 'حدد موعد استلام صالحاً');
        const amount = int(body.amountFils ?? 0, 0, 10_000_000, 'المبلغ');
        q.run('UPDATE requests SET pickup_at=?, amount_fils=?, medicines=?, pharmacy_note=?, ready_at=? WHERE id=?', pickup, amount, str(body.medicines, 2000), note, now(), id);
        notify(r.patient_id, id, status, `علاجك جاهز للاستلام من ${r.facility_name} (${r.window_label}) بتاريخ ${pickup.replace('T', ' الساعة ')}. رقم الطلب ${r.code}.${amount ? ` المبلغ: ${(amount / 1000).toFixed(3)} دينار.` : ''}`);
      }
      if (action === 'collect') {
        status = 'collected';
        if (r.amount_fils > 0 && r.payment_status !== 'paid') {
          if (body.cashReceived !== true || !setting('payments').cash.enabled) fail(409, 'لم يتم تسديد المبلغ بعد');
          markPaid(r, 'cash', 'WINDOW-' + who.user.username);
        }
        q.run('UPDATE requests SET collected_at=? WHERE id=?', now(), id);
        q.run('INSERT INTO refills VALUES(?,?,?) ON CONFLICT(patient_id,facility_id) DO UPDATE SET next_date=excluded.next_date', r.patient_id, r.facility_id, addDays(ammanDate(), setting('service').refillIntervalDays));
        notify(r.patient_id, id, status, `تم استلام علاجك للطلب رقم ${r.code} من ${r.facility_name}. شكراً لاستخدامك خدمة واتس ثرو، نتمنى لك دوام الصحة والعافية.`);
      }
      q.run('UPDATE requests SET status=? WHERE id=?', status, id);
      event(id, who.user.username, status, note);
      audit(who.user.username, 'request_' + action, r.code);
    });
    return withDetail(staffRequest(who, id));
  });
  route('POST', '/api/staff/busy', ['pharmacist'], ({ who, body }) => {
    q.run('UPDATE facilities SET busy=?, busy_note=? WHERE id=?', body.busy ? 1 : 0, str(body.note, 200), who.user.facility_id);
    audit(who.user.username, body.busy ? 'facility_busy' : 'facility_available', String(who.user.facility_id));
    return {};
  });

  function facilityInput(body, current) {
    const merged = { ...current, ...body };
    const out = {
      name: str(merged.name, 150), type: String(merged.type), sector: String(merged.sector), governorate: String(merged.governorate),
      district: str(merged.district, 100), address: str(merged.address, 200), phone: str(merged.phone, 100),
      whatsapp: str(merged.whatsapp, 20).replace(/[\s-]/g, ''), window_label: str(merged.window_label, 100), work_hours: str(merged.work_hours, 60),
      lead_days: int(merged.lead_days, 0, 14, 'مهلة الطلب'), daily_capacity: int(merged.daily_capacity, 1, 5000, 'السعة اليومية'),
      closed_days: str(merged.closed_days, 20), enabled: merged.enabled ? 1 : 0, busy: merged.busy ? 1 : 0, busy_note: str(merged.busy_note, 200),
    };
    if (!out.name) fail(400, 'اسم المنشأة مطلوب');
    if (!['hospital', 'comprehensive', 'primary', 'sub', 'mch'].includes(out.type)) fail(400, 'نوع غير معروف');
    if (!['moh', 'rms', 'university', 'private'].includes(out.sector)) fail(400, 'قطاع غير معروف');
    if (![...GOVERNORATES, 'غير محدد'].includes(out.governorate)) fail(400, 'محافظة غير معروفة');
    if (out.whatsapp && !/^\+\d{8,15}$/.test(out.whatsapp)) fail(400, 'رقم الواتساب يجب أن يبدأ بـ + ثم رمز الدولة');
    if (!/^([0-6](,[0-6])*)?$/.test(out.closed_days)) fail(400, 'أيام العطلة غير صالحة');
    return out;
  }
  route('POST', '/api/admin/facilities', ['admin'], ({ who, body }) => {
    const f = facilityInput(body, { type: 'comprehensive', sector: 'moh', district: '', address: '', phone: '', whatsapp: '', window_label: 'شباك واتس ثرو', work_hours: '08:00 - 15:00', lead_days: 3, daily_capacity: 60, closed_days: '5,6' });
    const keys = Object.keys(f);
    const r = q.run(`INSERT INTO facilities(${keys}) VALUES(${keys.map(() => '?')})`, ...keys.map((k) => f[k]));
    audit(who.user.username, 'facility_add', f.name);
    return { id: Number(r.lastInsertRowid) };
  });
  route('PATCH', '/api/admin/facilities/:id', ['admin'], ({ who, id, body }) => {
    const f = facilityInput(body, facility(id));
    const keys = Object.keys(f);
    q.run(`UPDATE facilities SET ${keys.map((k) => k + '=?')} WHERE id=?`, ...keys.map((k) => f[k]), id);
    audit(who.user.username, 'facility_update', `${f.name}: ${Object.keys(body).join(', ')}`);
    return {};
  });
  route('DELETE', '/api/admin/facilities/:id', ['admin'], ({ who, id }) => {
    const f = facility(id);
    if (q.get(`SELECT 1 FROM requests WHERE facility_id=? AND status IN (${OPEN.map(() => '?')})`, id, ...OPEN)) fail(409, 'توجد طلبات مفتوحة؛ عطّل المنشأة وأنهِ طلباتها أولاً');
    q.run('UPDATE facilities SET deleted=1, enabled=0 WHERE id=?', id);
    audit(who.user.username, 'facility_remove', f.name);
    return {};
  });

  route('GET', '/api/admin/reminders', ['admin'], () => q.all('SELECT r.*, f.name facility_name FROM reminder_rules r LEFT JOIN facilities f ON f.id=r.facility_id ORDER BY r.facility_id IS NOT NULL, f.name, r.days_before DESC'));
  const ruleInput = (b) => {
    if (!['whatsapp', 'sms', 'app'].includes(b.channel)) fail(400, 'قناة غير معروفة');
    const template = str(b.template, 600) || fail(400, 'نص الرسالة مطلوب');
    return [b.facilityId ? facility(Number(b.facilityId)).id : null, int(b.daysBefore, 0, 25, 'عدد الأيام'), int(b.sendHour, 0, 23, 'ساعة الإرسال'), b.channel, template, b.enabled === false ? 0 : 1];
  };
  route('POST', '/api/admin/reminders', ['admin'], ({ who, body }) => { q.run('INSERT INTO reminder_rules(facility_id,days_before,send_hour,channel,template,enabled) VALUES(?,?,?,?,?,?)', ...ruleInput(body)); audit(who.user.username, 'reminder_add'); return {}; });
  route('PATCH', '/api/admin/reminders/:id', ['admin'], ({ who, id, body }) => { q.run('UPDATE reminder_rules SET facility_id=?,days_before=?,send_hour=?,channel=?,template=?,enabled=? WHERE id=?', ...ruleInput(body), id); audit(who.user.username, 'reminder_update', String(id)); return {}; });
  route('DELETE', '/api/admin/reminders/:id', ['admin'], ({ who, id }) => { q.run('DELETE FROM reminder_rules WHERE id=?', id); audit(who.user.username, 'reminder_delete', String(id)); return {}; });
  route('POST', '/api/admin/reminders/run', ['admin'], ({ who }) => { const sent = runReminders({ ignoreHour: true }); audit(who.user.username, 'reminder_run', String(sent)); return { sent }; });

  route('GET', '/api/admin/settings', ['admin'], () => ({ payments: setting('payments'), service: setting('service'), whatsapp: { ...setting('whatsapp'), ...gateway.status() } }));
  route('PUT', '/api/admin/settings', ['admin'], ({ who, body }) => {
    if (body.whatsapp) {
      const w = body.whatsapp;
      const typed = str(w.senderNumber, 30);
      const senderNumber = typed ? normalizeMobile(typed, { landline: true }) || fail(400, 'رقم المرسل غير صحيح') : '';
      const phoneNumberId = str(w.phoneNumberId, 40);
      // Goes into the gateway URL, so digits only.
      if (phoneNumberId && !/^\d{5,30}$/.test(phoneNumberId)) fail(400, 'معرّف رقم الهاتف (Phone Number ID) أرقام فقط');
      saveSetting('whatsapp', { enabled: !!w.enabled, senderNumber, phoneNumberId });
      audit(who.user.username, 'whatsapp_sender', `${senderNumber || '—'} ${w.enabled ? 'enabled' : 'disabled'}`);
    }
    if (body.payments) {
      const next = setting('payments');
      for (const [method, config] of Object.entries(next)) {
        const input = body.payments[method];
        if (!input) continue;
        config.enabled = !!input.enabled;
        for (const k of ['billerCode', 'serviceType', 'merchantId']) if (k in config && k in input) config[k] = str(input[k], 100);
        if (config.mode && input.mode) config.mode = input.mode === 'live' ? 'live' : 'sandbox';
      }
      if (!Object.values(next).some((c) => c.enabled)) fail(400, 'يجب تفعيل طريقة دفع واحدة على الأقل');
      saveSetting('payments', next);
    }
    if (body.service) {
      const s = body.service;
      saveSetting('service', {
        refillIntervalDays: int(s.refillIntervalDays, 7, 180, 'دورة الصرف'), baselineWaitMinutes: int(s.baselineWaitMinutes, 0, 600, 'الانتظار المعتاد'),
        serviceWaitMinutes: int(s.serviceWaitMinutes, 0, 600, 'الانتظار مع الخدمة'), maxAdvanceDays: int(s.maxAdvanceDays, 7, 90, 'أقصى حجز مسبق'),
      });
    }
    audit(who.user.username, 'settings_update', Object.keys(body).join(', '));
    return {};
  });
  route('GET', '/api/admin/users', ['admin'], () => q.all('SELECT u.id,u.username,u.name,u.role,u.active,u.facility_id,f.name facility_name FROM users u LEFT JOIN facilities f ON f.id=u.facility_id ORDER BY u.role,u.username'));
  const checkPassword = (p) => (String(p || '').length >= 10 ? String(p) : fail(400, 'كلمة المرور يجب أن تكون 10 أحرف على الأقل'));
  route('POST', '/api/admin/users', ['admin'], ({ who, body }) => {
    const username = str(body.username, 50).toLowerCase();
    if (!/^[a-z0-9._-]{3,}$/.test(username)) fail(400, 'اسم المستخدم: أحرف إنجليزية وأرقام (3 على الأقل)');
    if (q.get('SELECT 1 FROM users WHERE username=?', username)) fail(409, 'اسم المستخدم مستخدم');
    const role = body.role === 'admin' ? 'admin' : 'pharmacist';
    const facilityId = role === 'pharmacist' ? facility(int(body.facilityId, 1, 1e9, 'المنشأة')).id : null;
    const { salt, hash } = hashPassword(checkPassword(body.password));
    q.run('INSERT INTO users(username,name,role,facility_id,pass_salt,pass_hash) VALUES(?,?,?,?,?,?)', username, str(body.name, 100) || username, role, facilityId, salt, hash);
    audit(who.user.username, 'user_add', username);
    return {};
  });
  route('PATCH', '/api/admin/users/:id', ['admin'], ({ who, id, body }) => {
    const u = q.get('SELECT * FROM users WHERE id=?', id) || fail(404, 'غير موجود');
    if (id === who.id && body.active === false) fail(409, 'لا يمكنك تعطيل حسابك');
    if (typeof body.active === 'boolean') q.run('UPDATE users SET active=? WHERE id=?', body.active ? 1 : 0, id);
    if (body.password) { const { salt, hash } = hashPassword(checkPassword(body.password)); q.run('UPDATE users SET pass_salt=?, pass_hash=? WHERE id=?', salt, hash, id); }
    q.run("DELETE FROM sessions WHERE kind='staff' AND ref_id=? AND token_hash<>?", id, sha(who.token));
    audit(who.user.username, 'user_update', u.username);
    return {};
  });
  route('GET', '/api/admin/audit', ['admin'], () => q.all('SELECT * FROM audit ORDER BY id DESC LIMIT 200'));
  route('GET', '/api/admin/dashboard', ['admin'], ({ query }) => dashboard(query));
  route('POST', '/api/admin/clear-demo', ['admin'], ({ who }) => {
    q.tx(() => {
      q.run('DELETE FROM request_events WHERE request_id IN (SELECT id FROM requests WHERE is_demo=1)');
      q.run('DELETE FROM requests WHERE is_demo=1');
      q.run("DELETE FROM interest WHERE patient_id IN (SELECT id FROM patients WHERE national_id LIKE 'DEMO%')");
      q.run("DELETE FROM patients WHERE national_id LIKE 'DEMO%'");
    });
    audit(who.user.username, 'clear_demo_data');
    return {};
  });

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > MAX_FILE * 1.5) { reject(new HttpError(413, 'الملف كبير جداً')); req.removeAllListeners('data'); req.resume(); } else chunks.push(c); });
      req.on('end', () => { try { const v = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; if (!v || typeof v !== 'object') throw new Error(); resolve(v); } catch { reject(new HttpError(400, 'طلب غير صالح')); } });
      req.on('error', reject);
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // FRAME_ANCESTORS lets the Sanad host app embed this extension.
    res.setHeader('Content-Security-Policy', `default-src 'self'; img-src 'self' blob: data:; frame-src blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors ${process.env.FRAME_ANCESTORS || "'self'"}`);
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
    try {
      if (url.pathname.startsWith('/api/')) {
        const match = routes.find((r) => r.method === req.method && r.regex.test(url.pathname)) || fail(404, 'غير موجود');
        const who = identify(req);
        if (match.roles && !who) fail(401, 'يرجى تسجيل الدخول');
        if (match.roles && !match.roles.includes(who.role)) fail(403, 'لا تملك صلاحية');
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
        const result = match.handler({ who, body, query: url.searchParams, id: Number(match.regex.exec(url.pathname)[1]) });
        // The reply does not wait for WhatsApp.
        if (req.method === 'POST') gateway.flush();
        if (result.file) { res.writeHead(200, { 'Content-Type': result.mime, 'Cache-Control': 'no-store' }); return res.end(result.file); }
        return send(200, result);
      }
      // One page serves every view; the browser reads the path to pick the sign-in screen.
      const isPortal = ['/', '/patient', '/pharmacy', '/admin'].includes(url.pathname);
      const file = path.join(PUBLIC, isPortal ? 'index.html' : url.pathname);
      if (!file.startsWith(PUBLIC + path.sep) || !TYPES[path.extname(file)] || !fs.existsSync(file)) return send(404, { error: 'غير موجود' });
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-cache' });
      res.end(fs.readFileSync(file));
    } catch (e) {
      if (!e.status) console.error(e);
      if (!res.headersSent) send(e.status || 500, { error: e.status ? e.message : 'حدث خطأ غير متوقع' });
    }
  }

  const server = http.createServer(handle);
  const timer = setInterval(() => { try { runReminders(); } catch (e) { console.error(e); } }, 60_000);
  timer.unref();
  return { server, q, runReminders, flushWhatsApp: gateway.flush, whatsappStatus: gateway.status, close: () =>{ clearInterval(timer); server.close(); q.close(); } };
}

if (require.main === module) {
  const demo = process.env.NODE_ENV !== 'production' && process.env.DEMO_MODE !== '0';
  const app = createApp({ demo, dataDir: process.env.DATA_DIR || undefined });
  const port = Number(process.env.PORT) || 4600;
  const host = process.env.HOST || '127.0.0.1';
  app.server.listen(port, host, () => console.log(`Whats Thru on http://${host}:${port} ${demo ? '(demo mode)' : ''} | WhatsApp ${app.whatsappStatus().connected ? 'connected' : 'not configured'}`));
}

module.exports = { createApp };
