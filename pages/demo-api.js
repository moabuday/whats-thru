'use strict';
// Stand-in for the server in the static demo. Answers the same /api/ calls from localStorage.
// It is a simplified imitation with no security: never use it for real data.
(() => {
  const KEY = 'wt-static-demo-v1';
  const base = new URL('../', document.currentScript.src);
  const realFetch = window.fetch.bind(window);
  const OPEN = ['submitted', 'in_review', 'preparing', 'needs_info', 'ready'];
  const REQUIRED = ['prescription', 'insurance', 'white_card'];
  let db;

  const now = () => new Date().toISOString();
  const day = (d = new Date()) => new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
  const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  const nextId = (list) => list.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;

  async function load() {
    const saved = localStorage.getItem(KEY);
    if (saved) return JSON.parse(saved);
    const seed = await (await realFetch(new URL('seed.json', base))).json();
    // Move the sample history forward so it still looks recent.
    const shift = Math.round((Date.parse(day()) - Date.parse(seed.builtOn)) / 86400e3);
    const move = (v) => v && new Date(Date.parse(v) + shift * 86400e3).toISOString();
    seed.requests.forEach((r) => { r.dispense_date = addDays(r.dispense_date, shift); r.created_at = move(r.created_at); r.ready_at = move(r.ready_at); r.collected_at = move(r.collected_at); });
    return { ...seed, documents: [], notifications: [], refills: [], reminderLog: [], audit: [] };
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { fail(507, 'امتلأت مساحة التجربة في المتصفح. اضغط "إعادة ضبط التجربة".'); }
  }

  const facility = (id) => db.facilities.find((f) => f.id === Number(id) && !f.deleted) || fail(404, 'المنشأة غير موجودة');
  const full = (r) => {
    const f = db.facilities.find((x) => x.id === r.facility_id);
    const p = db.patients.find((x) => x.id === r.patient_id);
    return { ...r, facility_name: f.name, governorate: f.governorate, facility_whatsapp: f.whatsapp, window_label: f.window_label, patient_name: p.name, national_id: p.national_id, patient_phone: p.whatsapp || p.phone };
  };
  const docView = (d) => ({ id: d.id, kind: d.kind, filename: d.filename, mime: d.mime, size: d.size, expiresOn: d.expires_on, createdAt: d.created_at, expired: !!d.expires_on && d.expires_on < day() });
  const detail = (r) => ({
    ...full(r),
    documents: db.documents.filter((d) => (r.documentIds || []).includes(d.id)).map(docView),
    events: db.events.filter((e) => e.request_id === r.id),
  });
  const event = (r, actor, status, note = '') => db.events.push({ id: nextId(db.events), request_id: r.id, actor, status, note, at: now() });
  const notify = (patientId, kind, body) => db.notifications.push({ id: nextId(db.notifications), patient_id: patientId, kind, body, created_at: now(), read_at: null });
  const audit = (actor, action, text = '') => { db.audit.unshift({ id: nextId(db.audit), actor, action, detail: text, at: now() }); db.audit.splice(200); };

  function documentsFor(patientId, ids) {
    const docs = (ids || []).map((id) => db.documents.find((d) => d.id === Number(id) && d.patient_id === patientId && !d.deleted) || fail(400, 'وثيقة غير موجودة'));
    if (docs.some((d) => docView(d).expired)) fail(400, 'إحدى الوثائق منتهية الصلاحية');
    if (REQUIRED.some((k) => !docs.some((d) => d.kind === k))) fail(400, 'يجب إرفاق الوصفة الطبية والتأمين/الإعفاء والكرت الأبيض أو التحويلة');
    return docs;
  }

  function runReminders() {
    const today = day();
    let sent = 0;
    for (const refill of db.refills) {
      const f = db.facilities.find((x) => x.id === refill.facility_id && x.enabled && !x.deleted);
      if (!f) continue;
      const own = db.rules.filter((x) => x.facility_id === f.id);
      for (const rule of (own.length ? own : db.rules.filter((x) => !x.facility_id)).filter((x) => x.enabled)) {
        const key = `${rule.id}:${refill.patient_id}:${refill.next_date}`;
        if (addDays(refill.next_date, -rule.days_before) !== today || db.reminderLog.includes(key)) continue;
        const values = { name: db.patients.find((p) => p.id === refill.patient_id).name, facility: f.name, date: refill.next_date };
        notify(refill.patient_id, 'reminder', rule.template.replace(/\{(name|facility|date)\}/g, (_, k) => values[k]));
        db.reminderLog.push(key);
        sent++;
      }
    }
    return sent;
  }

  function dashboard(query) {
    const today = day();
    const to = query.get('to') || today;
    const from = query.get('from') || addDays(to, -29);
    const governorate = query.get('governorate') || '';
    const facilityId = Number(query.get('facilityId')) || 0;
    const all = db.requests.map(full).filter((r) => (!governorate || r.governorate === governorate) && (!facilityId || r.facility_id === facilityId));
    const rows = all.filter((r) => { const d = day(new Date(r.created_at)); return d >= from && d <= to; });
    const avg = (l) => (l.length ? Math.round((l.reduce((a, b) => a + b, 0) / l.length) * 10) / 10 : null);
    const group = (l, key) => l.reduce((m, r) => m.set(key(r), [...(m.get(key(r)) || []), r]), new Map());
    const sum = (l) => {
      const ready = l.filter((r) => r.ready_at);
      const due = l.filter((r) => r.ready_at || (r.dispense_date < today && ['submitted', 'in_review', 'preparing'].includes(r.status)));
      return { total: l.length, collected: l.filter((r) => r.status === 'collected').length, open: l.filter((r) => OPEN.includes(r.status)).length, rejected: l.filter((r) => r.status === 'rejected').length,
        prepHours: avg(ready.map((r) => (Date.parse(r.ready_at) - Date.parse(r.created_at)) / 3600e3)),
        onTimePercent: due.length ? Math.round((ready.filter((r) => day(new Date(r.ready_at)) <= r.dispense_date).length / due.length) * 100) : null };
    };
    const totals = sum(rows);
    const service = db.settings.service;
    const paid = rows.filter((r) => r.payment_status === 'paid');
    const perPatient = [...group(rows, (r) => r.patient_id).values()];
    const byDay = group(rows, (r) => day(new Date(r.created_at)));
    const daily = [];
    for (let d = from, i = 0; d <= to && i < 366; d = addDays(d, 1), i++) daily.push({ date: d, count: (byDay.get(d) || []).length });
    const ids = new Set(rows.map((r) => r.id));
    const reasons = group(db.events.filter((e) => ['rejected', 'needs_info'].includes(e.status) && ids.has(e.request_id)), (e) => e.note);
    const places = db.facilities.filter((f) => !f.deleted && (!governorate || f.governorate === governorate) && (!facilityId || f.id === facilityId));
    const enabled = places.filter((f) => f.enabled);
    const staffed = new Set(db.users.filter((u) => u.role === 'pharmacist' && u.active).map((u) => u.facility_id));
    const brief = (r) => ({ code: r.code, facility: r.facility_name, date: r.dispense_date });
    const overdue = all.filter((r) => r.dispense_date < today && ['submitted', 'in_review', 'preparing'].includes(r.status));
    const waiting = all.filter((r) => r.status === 'ready' && Date.now() - Date.parse(r.ready_at) > 3 * 86400e3);
    const rated = rows.filter((r) => r.rating);
    return {
      from, to, totals, patients: perPatient.length, repeatPatients: perPatient.filter((v) => v.length > 1).length,
      rating: avg(rated.map((r) => r.rating)), ratingCount: rated.length,
      hoursSaved: Math.round((totals.collected * Math.max(0, service.baselineWaitMinutes - service.serviceWaitMinutes)) / 60),
      assumptions: service, revenueFils: paid.reduce((a, r) => a + r.amount_fils, 0), daily,
      statuses: [...group(rows, (r) => r.status)].map(([key, v]) => ({ key, count: v.length })),
      governorates: [...group(rows, (r) => r.governorate)].map(([name, v]) => ({ name, ...sum(v) })).sort((a, b) => b.total - a.total),
      facilities: [...group(rows, (r) => r.facility_id).values()].map((v) => ({ name: v[0].facility_name, governorate: v[0].governorate, ...sum(v) })).sort((a, b) => b.total - a.total).slice(0, 25),
      payments: [...group(paid, (r) => r.payment_method)].map(([method, v]) => ({ method, count: v.length, amountFils: v.reduce((a, r) => a + r.amount_fils, 0) })).sort((a, b) => b.count - a.count),
      reasons: [...reasons].map(([reason, v]) => ({ reason, count: v.length })).sort((a, b) => b.count - a.count).slice(0, 8),
      gaps: {
        enabledFacilities: enabled.length, withoutWhatsapp: enabled.filter((f) => !f.whatsapp).length, withoutStaff: enabled.filter((f) => !staffed.has(f.id)).length,
        busy: enabled.filter((f) => f.busy).map((f) => f.name),
        overdue: overdue.length, overdueList: overdue.slice(0, 15).map(brief), uncollected: waiting.length, uncollectedList: waiting.slice(0, 15).map(brief),
        uncoveredGovernorates: governorate || facilityId ? [] : db.governorates.filter((g) => !enabled.some((f) => f.governorate === g)),
        demand: [...group(db.interest, (x) => x.facility_id)].map(([id, v]) => ({ f: places.find((f) => f.id === id), count: v.length }))
          .filter((x) => x.f && !x.f.enabled).sort((a, b) => b.count - a.count).slice(0, 10).map((x) => ({ name: x.f.name, governorate: x.f.governorate, count: x.count })),
      },
      containsDemoData: db.requests.some((r) => r.is_demo),
    };
  }

  function answer(method, path, query, body, token) {
    const [, kind, uid] = /^demo:(patient|staff):(\d+)$/.exec(token || '') || [];
    const patient = kind === 'patient' ? db.patients.find((p) => p.id === Number(uid)) : null;
    const user = kind === 'staff' ? db.users.find((u) => u.id === Number(uid) && u.active) : null;
    const role = patient ? 'patient' : user?.role;
    const id = Number((/\/(\d+)/.exec(path) || [])[1]);
    const is = (m, p) => method === m && new RegExp('^' + p.replace(':id', '\\d+') + '$').test(path);
    const need = (...roles) => { if (!role) fail(401, 'يرجى تسجيل الدخول'); if (!roles.includes(role)) fail(403, 'لا تملك صلاحية'); };

    if (is('GET', 'config')) {
      return { demo: true, staticDemo: true, governorates: db.governorates, maxAdvanceDays: db.settings.service.maxAdvanceDays, whatsappSender: db.settings.whatsapp?.senderNumber || '',
        demoPatients: db.patients.filter((p) => !p.national_id.startsWith('DEMO')).map((p) => ({ nationalId: p.national_id, name: p.name })),
        demoStaff: db.users.filter((u) => u.active).map((u) => ({ username: u.username, name: u.name, role: u.role })) };
    }
    if (is('POST', 'auth/demo')) return { token: 'demo:patient:' + (db.patients.find((p) => p.national_id === body.nationalId) || fail(404, 'غير موجود')).id };
    if (is('POST', 'auth/staff')) return { token: 'demo:staff:' + (db.users.find((u) => u.username === body.username && u.active) || fail(401, 'مستخدم غير موجود')).id };
    if (is('POST', 'auth/logout')) return {};
    if (is('GET', 'me')) {
      need('patient', 'pharmacist', 'admin');
      return patient ? { role, name: patient.name, nationalId: patient.national_id, phone: patient.phone, whatsapp: patient.whatsapp || '', consented: !!patient.consent_at, unread: db.notifications.filter((n) => n.patient_id === patient.id && !n.read_at).length }
        : { role, name: user.name, username: user.username, facility: user.facility_id ? facility(user.facility_id) : null };
    }
    if (is('GET', 'facilities')) return db.facilities.filter((f) => !f.deleted).sort((a, b) => b.enabled - a.enabled || a.name.localeCompare(b.name, 'ar'));
    if (is('GET', 'payment-methods')) return Object.entries(db.settings.payments).filter(([, v]) => v.enabled).map(([m, v]) => ({ method: m, mode: v.mode || null }));

    if (is('POST', 'me/whatsapp')) {
      need('patient');
      patient.whatsapp = normalizeMobile(body.number) || fail(400, 'رقم الواتساب غير صحيح. مثال: 0791234567');
      return { whatsapp: patient.whatsapp };
    }

    if (path === 'me/consent' || /^(documents|requests|notifications)/.test(path) || path.endsWith('/interest')) {
      if (is('GET', 'documents/:id/file')) {
        need('patient', 'pharmacist', 'admin');
        const d = db.documents.find((x) => x.id === id && (!patient || x.patient_id === patient.id)) || fail(404, 'غير موجود');
        return { file: Uint8Array.from(atob(d.data), (c) => c.charCodeAt(0)), mime: d.mime };
      }
      need('patient');
      if (is('POST', 'me/consent')) { patient.consent_at = now(); return {}; }
      if (is('POST', 'facilities/:id/interest')) { if (!db.interest.some((x) => x.facility_id === id && x.patient_id === patient.id)) db.interest.push({ facility_id: id, patient_id: patient.id }); return {}; }
      if (is('GET', 'documents')) return db.documents.filter((d) => d.patient_id === patient.id && !d.deleted).map(docView).reverse();
      if (is('POST', 'documents')) {
        if (String(body.data || '').length > 900_000) fail(400, 'في النسخة التجريبية يجب ألا يتجاوز الملف 600 كيلوبايت');
        const mime = { '/9j/': 'image/jpeg', iVBO: 'image/png', JVBE: 'application/pdf', UklG: 'image/webp' }[String(body.data).slice(0, 4)] || fail(400, 'يُسمح بالصور أو ملفات PDF فقط');
        const d = { id: nextId(db.documents), patient_id: patient.id, kind: body.kind, filename: String(body.filename || 'document'), mime, size: body.data.length, expires_on: body.expiresOn || null, created_at: now(), data: body.data };
        db.documents.push(d);
        return docView(d);
      }
      if (is('DELETE', 'documents/:id')) {
        const d = db.documents.find((x) => x.id === id && x.patient_id === patient.id) || fail(404, 'غير موجود');
        if (db.requests.some((r) => OPEN.includes(r.status) && (r.documentIds || []).includes(id))) fail(409, 'الوثيقة مرفقة بطلب قيد المعالجة');
        d.deleted = true;
        return {};
      }
      if (is('GET', 'notifications')) return db.notifications.filter((n) => n.patient_id === patient.id).reverse();
      if (is('POST', 'notifications/read')) { db.notifications.forEach((n) => { if (n.patient_id === patient.id) n.read_at ||= now(); }); return {}; }
      if (is('GET', 'requests')) return db.requests.filter((r) => r.patient_id === patient.id).reverse().map(detail);
      if (is('POST', 'requests')) {
        if (!patient.whatsapp) fail(400, 'أدخل رقم الواتساب قبل إرسال الطلب');
        const f = facility(body.facilityId);
        if (!f.enabled) fail(409, 'الخدمة غير مفعّلة');
        if (f.busy) fail(409, f.busy_note || 'الصيدلية مشغولة حالياً');
        if (!body.dispenseDate || body.dispenseDate < addDays(day(), f.lead_days)) fail(400, `يجب إرسال الطلب قبل ${f.lead_days} أيام على الأقل`);
        if (f.closed_days.split(',').includes(String(new Date(body.dispenseDate + 'T00:00:00Z').getUTCDay()))) fail(400, 'الصيدلية مغلقة في هذا اليوم');
        if (db.requests.some((r) => r.patient_id === patient.id && r.facility_id === f.id && OPEN.includes(r.status))) fail(409, 'لديك طلب قائم في هذه المنشأة');
        const docs = documentsFor(patient.id, body.documentIds);
        const rid = nextId(db.requests);
        const r = { id: rid, code: 'WT-DEMO-' + rid, patient_id: patient.id, facility_id: f.id, status: 'submitted', dispense_date: body.dispenseDate, note: body.note, proxy_name: body.proxyName, amount_fils: 0, payment_status: 'unpaid', created_at: now(), documentIds: docs.map((d) => d.id) };
        db.requests.push(r);
        event(r, 'patient', 'submitted');
        notify(patient.id, 'submitted', `استلمنا طلبك رقم ${r.code} لدى ${f.name}.`);
        return detail(r);
      }
      const r = db.requests.find((x) => x.id === id && x.patient_id === patient.id) || fail(404, 'الطلب غير موجود');
      if (is('POST', 'requests/:id/cancel')) { if (!['submitted', 'in_review', 'needs_info'].includes(r.status)) fail(409, 'لا يمكن الإلغاء'); r.status = 'cancelled'; event(r, 'patient', 'cancelled'); return {}; }
      if (is('POST', 'requests/:id/resubmit')) { if (r.status !== 'needs_info') fail(409, 'غير متاح'); r.documentIds = documentsFor(patient.id, body.documentIds).map((d) => d.id); r.status = 'submitted'; event(r, 'patient', 'submitted'); return {}; }
      if (is('POST', 'requests/:id/rate')) { r.rating = Number(body.rating); return {}; }
      const pay = (m) => { r.payment_status = 'paid'; r.payment_method = m; event(r, 'payment', 'paid', m); };
      if (r.status !== 'ready' || r.payment_status === 'paid') fail(409, 'لا يوجد مبلغ مستحق');
      if (is('POST', 'requests/:id/pay/simulate-confirm')) { pay('efawateercom'); return {}; }
      if (!db.settings.payments[body.method]?.enabled) fail(409, 'طريقة الدفع غير متاحة');
      if (body.method === 'cash') { r.payment_method = 'cash'; r.payment_status = 'unpaid'; return { message: 'ادفع نقداً عند شباك الاستلام' }; }
      if (body.method === 'efawateercom') { r.payment_method = body.method; r.payment_status = 'pending'; r.payment_ref = 'SIM-EFW-' + Date.now(); return { message: 'رقم الفاتورة التجريبي: ' + r.payment_ref }; }
      pay(body.method);
      return { message: 'عملية دفع تجريبية، لم يُخصم أي مبلغ' };
    }

    if (path.startsWith('staff/')) {
      need('pharmacist', 'admin');
      if (is('POST', 'staff/busy')) { const f = facility(user.facility_id); f.busy = body.busy ? 1 : 0; f.busy_note = body.note || ''; audit(user.username, body.busy ? 'facility_busy' : 'facility_available', f.name); return {}; }
      const mine = (r) => role === 'admin' || r.facility_id === user.facility_id;
      if (is('GET', 'staff/queue')) {
        const wanted = role === 'admin' ? Number(query.get('facilityId')) : 0;
        const search = query.get('q') || '';
        const rows = db.requests.filter(mine).filter((r) => !wanted || r.facility_id === wanted).map(full)
          .filter((r) => !search || [r.code, r.national_id, r.patient_name].some((v) => v.includes(search))).sort((a, b) => a.dispense_date.localeCompare(b.dispense_date));
        const counts = {};
        rows.forEach((r) => { counts[r.status] = (counts[r.status] || 0) + 1; });
        const status = query.get('status') || 'active';
        const list = rows.filter((r) => status === 'all' || (status === 'active' ? ['submitted', 'in_review', 'preparing'].includes(r.status) : r.status === status));
        if (['collected', 'rejected', 'all'].includes(status)) list.reverse();
        return { counts, total: list.length, requests: list.slice(0, 200), today: day() };
      }
      const r = db.requests.find((x) => x.id === id && mine(x)) || fail(404, 'الطلب غير موجود');
      if (is('GET', 'staff/requests/:id')) return { ...detail(r), history: db.requests.filter((x) => x.patient_id === r.patient_id && x.facility_id === r.facility_id && x.id !== r.id).slice(-12).reverse() };
      const allowed = { review: ['submitted'], prepare: ['submitted', 'in_review'], needs_info: ['submitted', 'in_review', 'preparing'], reject: ['submitted', 'in_review', 'preparing', 'needs_info'], ready: ['submitted', 'in_review', 'preparing'], collect: ['ready'] };
      if (!allowed[body.action]?.includes(r.status)) fail(409, 'لا يمكن تنفيذ هذا الإجراء');
      if (['needs_info', 'reject'].includes(body.action) && !body.note) fail(400, 'اكتب السبب');
      if (body.action === 'ready') {
        if (!body.pickupAt) fail(400, 'حدد موعد الاستلام');
        Object.assign(r, { pickup_at: body.pickupAt, amount_fils: Math.max(0, body.amountFils || 0), medicines: body.medicines, ready_at: now() });
        notify(r.patient_id, 'ready', `علاجك جاهز للاستلام بتاريخ ${body.pickupAt.replace('T', ' الساعة ')}. رقم الطلب ${r.code}.`);
      }
      if (body.action === 'collect') {
        if (r.amount_fils > 0 && r.payment_status !== 'paid') { if (!body.cashReceived) fail(409, 'لم يتم تسديد المبلغ بعد'); r.payment_status = 'paid'; r.payment_method = 'cash'; }
        r.collected_at = now();
        db.refills = db.refills.filter((x) => !(x.patient_id === r.patient_id && x.facility_id === r.facility_id));
        db.refills.push({ patient_id: r.patient_id, facility_id: r.facility_id, next_date: addDays(day(), db.settings.service.refillIntervalDays) });
        notify(r.patient_id, 'collected', `تم استلام علاجك للطلب رقم ${r.code}. شكراً لاستخدامك خدمة واتس ثرو، نتمنى لك دوام الصحة والعافية.`);
      }
      r.status = { review: 'in_review', prepare: 'preparing', needs_info: 'needs_info', reject: 'rejected', ready: 'ready', collect: 'collected' }[body.action];
      if (['needs_info', 'reject'].includes(body.action)) notify(r.patient_id, r.status, `بخصوص طلبك ${r.code}: ${body.note}`);
      event(r, user.username, r.status, body.note || '');
      audit(user.username, 'request_' + body.action, r.code);
      return detail(r);
    }

    need('admin');
    if (is('GET', 'admin/dashboard')) return dashboard(query);
    if (is('GET', 'admin/audit')) return db.audit;
    const senderDefaults = { enabled: true, senderNumber: '', phoneNumberId: '' };
    if (is('GET', 'admin/settings')) return { ...db.settings, whatsapp: { ...senderDefaults, ...db.settings.whatsapp, tokenOnServer: false, connected: false } };
    if (is('PUT', 'admin/settings')) {
      if (body.whatsapp) {
        const typed = String(body.whatsapp.senderNumber || '').trim();
        const senderNumber = typed ? normalizeMobile(typed, { landline: true }) || fail(400, 'رقم المرسل غير صحيح') : '';
        db.settings.whatsapp = { enabled: !!body.whatsapp.enabled, senderNumber, phoneNumberId: String(body.whatsapp.phoneNumberId || '').trim() };
      }
      for (const [m, v] of Object.entries(body.payments || {})) if (db.settings.payments[m]) Object.assign(db.settings.payments[m], v, { mode: db.settings.payments[m].mode });
      Object.assign(db.settings.service, body.service || {});
      audit(user.username, 'settings_update');
      return {};
    }
    if (is('POST', 'admin/facilities') || is('PATCH', 'admin/facilities/:id')) {
      const f = method === 'POST' ? { id: nextId(db.facilities), type: 'comprehensive', sector: 'moh', district: '', whatsapp: '', window_label: 'شباك واتس ثرو', work_hours: '08:00 - 15:00', lead_days: 3, daily_capacity: 60, closed_days: '5,6', busy_note: '' } : facility(id);
      Object.assign(f, body, { id: f.id });
      f.enabled = f.enabled ? 1 : 0;
      f.busy = f.busy ? 1 : 0;
      if (!f.name) fail(400, 'اسم المنشأة مطلوب');
      if (method === 'POST') db.facilities.push(f);
      audit(user.username, method === 'POST' ? 'facility_add' : 'facility_update', f.name);
      return { id: f.id };
    }
    if (is('DELETE', 'admin/facilities/:id')) {
      if (db.requests.some((r) => r.facility_id === id && OPEN.includes(r.status))) fail(409, 'توجد طلبات مفتوحة');
      Object.assign(facility(id), { deleted: 1, enabled: 0 });
      return {};
    }
    if (is('GET', 'admin/reminders')) return db.rules.map((r) => ({ ...r, facility_name: db.facilities.find((f) => f.id === r.facility_id)?.name }));
    if (is('POST', 'admin/reminders/run')) return { sent: runReminders() };
    if (is('DELETE', 'admin/reminders/:id')) { db.rules = db.rules.filter((r) => r.id !== id); return {}; }
    if (is('POST', 'admin/reminders') || is('PATCH', 'admin/reminders/:id')) {
      const rule = { id: method === 'POST' ? nextId(db.rules) : id, facility_id: body.facilityId, days_before: body.daysBefore, send_hour: body.sendHour, channel: body.channel, template: body.template, enabled: body.enabled ? 1 : 0 };
      db.rules = [...db.rules.filter((r) => r.id !== rule.id), rule];
      return {};
    }
    if (is('GET', 'admin/users')) return db.users.map((u) => ({ ...u, facility_name: db.facilities.find((f) => f.id === u.facility_id)?.name }));
    if (is('POST', 'admin/users')) {
      if (db.users.some((u) => u.username === body.username)) fail(409, 'اسم المستخدم مستخدم');
      db.users.push({ id: nextId(db.users), username: body.username, name: body.name || body.username, role: body.role, facility_id: body.role === 'admin' ? null : facility(body.facilityId).id, active: 1 });
      return {};
    }
    if (is('PATCH', 'admin/users/:id')) { if (id === user.id) fail(409, 'لا يمكنك تعطيل حسابك'); db.users.find((u) => u.id === id).active = body.active ? 1 : 0; return {}; }
    if (is('POST', 'admin/clear-demo')) {
      const gone = new Set(db.requests.filter((r) => r.is_demo).map((r) => r.id));
      db.requests = db.requests.filter((r) => !gone.has(r.id));
      db.events = db.events.filter((e) => !gone.has(e.request_id));
      db.interest = [];
      return {};
    }
    return fail(404, 'غير موجود');
  }

  window.fetch = async (url, options = {}) => {
    if (typeof url !== 'string' || !url.startsWith('/api/')) return realFetch(url, options);
    const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    try {
      // Reload each time so several open tabs share the same demo data.
      db = await load();
      const parsed = new URL(url, location.origin);
      const result = answer(options.method || 'GET', parsed.pathname.slice(5), parsed.searchParams, options.body ? JSON.parse(options.body) : {},
        String(options.headers?.Authorization || '').replace('Bearer ', ''));
      save();
      return result.file ? new Response(result.file, { headers: { 'Content-Type': result.mime } }) : json(200, result);
    } catch (e) {
      if (!e.status) console.error(e);
      return json(e.status || 500, { error: e.status ? e.message : 'حدث خطأ غير متوقع' });
    }
  };

  const link = (href, text) => Object.assign(document.createElement('a'), { href: new URL(href, base).href, textContent: text, className: 'button ghost small' });
  const banner = document.createElement('div');
  banner.className = 'notice warn';
  banner.style.cssText = 'margin:0;border-radius:0';
  const reset = Object.assign(document.createElement('button'), { textContent: 'إعادة ضبط التجربة', className: 'danger small' });
  reset.addEventListener('click', () => { localStorage.removeItem(KEY); sessionStorage.clear(); location.reload(); });
  const row = Object.assign(document.createElement('div'), { className: 'row' });
  row.append(link('patient/', 'صفحة المراجع'), link('pharmacy/', 'صفحة الطبيب / الصيدلية'), link('admin/', 'صفحة الإدارة'), reset);
  banner.append(Object.assign(document.createElement('div'), { textContent: 'نموذج تجريبي غير رسمي: لا يمثل أي جهة حكومية ولا يرسل أي طلب. البيانات تبقى في متصفحك. لا ترفع وثائق حقيقية.' }), row);
  document.body.prepend(banner);
})();
