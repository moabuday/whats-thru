'use strict';
const adminState = { range: { from: '', to: '', governorate: '', facilityId: '' }, fac: { governorate: '', type: '', sector: 'moh', status: '', text: '', page: 0 } };

async function adminView() {
  const tab = state.tab || 'dashboard';
  shell([['dashboard', 'لوحة المؤشرات'], ['requests', 'الطلبات'], ['facilities', 'المنشآت والواتساب'], ['reminders', 'التذكيرات'], ['settings', 'واتساب والدفع والإعدادات'], ['users', 'المستخدمون'], ['audit', 'سجل العمليات']], tab, state.me.name);
  const screens = { dashboard: dashboardScreen, requests: adminRequestsScreen, facilities: facilitiesScreen, reminders: remindersScreen, settings: settingsScreen, users: usersScreen, audit: auditScreen };
  return screens[tab]();
}

const facilitySelect = (list, value, empty) => el('select', { value: String(value || '') }, el('option', { value: '' }, empty),
  list.filter((f) => f.enabled || f.id === Number(value)).map((f) => el('option', { value: String(f.id) }, `${f.name} (${f.governorate})`)));

async function adminRequestsScreen() {
  const list = await api('facilities');
  const select = facilitySelect(list, queue.facilityId, 'كل المنشآت');
  select.addEventListener('change', () => { queue.facilityId = select.value; render(); });
  return queueScreen(el('div', { class: 'card' }, field('المنشأة', select)));
}

/* ---------- Dashboard ---------- */
const bars = (items, format = (v) => v) => {
  const max = Math.max(1, ...items.map((i) => i.value));
  return items.length ? items.map((i) => el('div', { class: 'hbar', title: `${i.label}: ${format(i.value)}` },
    el('span', {}, i.label), el('div', { class: 'track' }, el('div', { class: 'fill', style: `width:${(i.value / max) * 100}%` })), el('b', {}, format(i.value))))
    : el('p', { class: 'muted' }, 'لا توجد بيانات');
};
const stat = (label, value, hint) => el('div', { class: 'card stat' }, el('span', { class: 'muted' }, label), el('b', {}, value ?? '—'), hint ? el('div', { class: 'muted' }, hint) : '');
const panel = (title, ...content) => el('div', { class: 'card' }, el('h2', {}, title), ...content.flat());
const percent = (v) => (v === null ? '—' : v + '%');

function downloadCsv(name, rows) {
  // A leading apostrophe stops spreadsheet programs from running cells as formulas.
  const cell = (v) => `"${String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const url = URL.createObjectURL(new Blob(['﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function dashboardScreen() {
  const range = adminState.range;
  const [d, places] = await Promise.all([api('admin/dashboard?' + new URLSearchParams(range)), api('facilities')]);
  const from = el('input', { type: 'date', value: d.from });
  const to = el('input', { type: 'date', value: d.to });
  const governorate = el('select', { value: range.governorate }, el('option', { value: '' }, 'كل المحافظات'), state.config.governorates.map((g) => el('option', { value: g }, g)));
  const facility = facilitySelect(places.filter((f) => !range.governorate || f.governorate === range.governorate), range.facilityId, 'كل المنشآت');
  const apply = () => { Object.assign(range, { from: from.value, to: to.value, facilityId: governorate.value === range.governorate ? facility.value : '', governorate: governorate.value }); render(); };
  [from, to, governorate, facility].forEach((c) => c.addEventListener('change', apply));
  const t = d.totals;
  const g = d.gaps;
  const maxDay = Math.max(1, ...d.daily.map((x) => x.count));
  const facilityRows = d.facilities.map((f) => [f.name, f.governorate, f.total, f.collected, f.open, f.rejected, f.prepHours ?? '—', percent(f.onTimePercent)]);
  const heads = ['المنشأة', 'المحافظة', 'الطلبات', 'المستلمة', 'المفتوحة', 'المرفوضة', 'ساعات التجهيز', 'الإنجاز بالموعد'];

  const gapItem = (count, tone, title, advice, list) => (count ? el('div', { class: 'notice ' + tone }, el('b', {}, `${tone === 'bad' ? '⛔' : '⚠'} ${title}: ${count}`), el('div', { class: 'muted' }, advice),
    list?.length ? el('details', {}, el('summary', {}, 'التفاصيل'), list.map((x) => el('div', {}, x))) : '') : null);
  const requestLine = (r) => `${r.code} · ${r.facility} · ${r.date}`;
  const gapList = [
    gapItem(g.overdue, 'bad', 'طلبات تجاوزت موعد الصرف دون تجهيز', 'تحتاج متابعة فورية مع الصيدلية.', g.overdueList.map(requestLine)),
    gapItem(g.uncollected, 'warn', 'علاجات جاهزة لم تُستلم منذ أكثر من 3 أيام', 'أعد تذكير المراجعين أو أعد الأدوية للمخزون.', g.uncollectedList.map(requestLine)),
    gapItem(g.withoutWhatsapp, 'warn', `منشآت مفعّلة بلا رقم واتساب (من ${g.enabledFacilities})`, 'أضف الأرقام من شاشة المنشآت.'),
    gapItem(g.withoutStaff, 'warn', 'منشآت مفعّلة بلا حساب صيدلي', 'طلباتها لن يعالجها أحد سوى المدير. أنشئ الحسابات أو عطّلها.'),
    gapItem(g.busy.length, 'warn', 'منشآت مشغولة حالياً', 'راجع الكادر والسعة.', g.busy),
    gapItem(g.uncoveredGovernorates.length, 'bad', 'محافظات بلا أي منشأة مفعّلة', '', g.uncoveredGovernorates),
  ].filter(Boolean);

  show(
    el('div', { class: 'row between' }, el('h1', {}, 'لوحة المؤشرات والأثر'), el('button', { class: 'ghost', onclick: () => downloadCsv(`whats-thru-${d.from}-${d.to}.csv`, [heads, ...facilityRows]) }, 'تصدير CSV')),
    d.containsDemoData ? el('div', { class: 'notice warn row between' }, el('span', {}, 'الأرقام تتضمن بيانات تجريبية مولّدة وليست إحصاءات حقيقية.'),
      el('button', { class: 'danger small', onclick: act(async () => { if (!confirm('حذف جميع البيانات التجريبية المولّدة نهائياً؟')) return; await api('admin/clear-demo', { method: 'POST', body: {} }); render(); }) }, 'حذف البيانات التجريبية')) : '',
    el('div', { class: 'card filters' }, field('من', from), field('إلى', to), field('المحافظة', governorate), field('المنشأة', facility)),
    el('div', { class: 'grid', style: 'margin-bottom:14px' },
      stat('إجمالي الطلبات', t.total, `${d.patients} مراجع · ${d.repeatPatients} متكرر`),
      stat('علاجات سُلّمت', t.collected),
      stat('طلبات مفتوحة', t.open),
      stat('متوسط التجهيز (ساعة)', t.prepHours),
      stat('الإنجاز قبل موعد الصرف', percent(t.onTimePercent)),
      stat('ساعات انتظار موفّرة (تقديرية)', d.hoursSaved, `بافتراض ${d.assumptions.baselineWaitMinutes} دقيقة انتظار معتاد مقابل ${d.assumptions.serviceWaitMinutes}`),
      stat('المبالغ المحصّلة', money(d.revenueFils)),
      stat('رضا المراجعين', d.rating === null ? '—' : d.rating + ' / 5', `${d.ratingCount} تقييم`)),
    panel('الطلبات اليومية',
      el('div', { class: 'columns' }, d.daily.map((x) => el('div', { style: `height:${(x.count / maxDay) * 100}%`, title: `${x.date}: ${x.count}`, tabindex: 0, 'aria-label': `${x.date}: ${x.count}` }))),
      el('div', { class: 'row between muted ltr', style: 'display:flex' }, el('span', {}, d.from), el('span', {}, `أعلى يوم: ${maxDay}`), el('span', {}, d.to)),
      el('details', {}, el('summary', {}, 'عرض كجدول'), table(['التاريخ', 'الطلبات'], d.daily.map((x) => [ltr(x.date), x.count])))),
    el('div', { class: 'two' },
      panel('حالة الطلبات', bars(d.statuses.map((s) => ({ label: L.status[s.key], value: s.count })).sort((a, b) => b.value - a.value))),
      panel('الطلبات حسب المحافظة', bars(d.governorates.map((x) => ({ label: x.name, value: x.total })))),
      panel('طرق الدفع (عدد العمليات)', bars(d.payments.map((p) => ({ label: `${L.method[p.method] || p.method} · ${money(p.amountFils)}`, value: p.count })))),
      panel('أسباب الرفض وطلب الاستكمال', bars(d.reasons.map((r) => ({ label: r.reason, value: r.count }))))),
    panel('الثغرات التي تحتاج عملاً', gapList.length ? gapList : el('p', { class: 'notice good' }, 'لا توجد ثغرات ظاهرة.')),
    panel('فرص التوسع: منشآت غير مفعّلة يطلبها المراجعون', bars(g.demand.map((x) => ({ label: `${x.name} (${x.governorate})`, value: x.count })))),
    panel('أداء المنشآت (أعلى 25)', table(heads, facilityRows)),
  );
}

/* ---------- Facilities ---------- */
function facilityForm(f) {
  const make = (key, attrs = {}) => el('input', { value: String(f?.[key] ?? attrs.def ?? ''), ...attrs, def: undefined });
  const choose = (key, map, def) => el('select', { value: f?.[key] || def }, options(map));
  const governorates = Object.fromEntries([...state.config.governorates, 'غير محدد'].map((x) => [x, x]));
  const c = {
    name: make('name', { required: true }), type: choose('type', L.type, 'comprehensive'), sector: choose('sector', L.sector, 'moh'),
    governorate: choose('governorate', governorates, 'العاصمة'), district: make('district'), address: make('address'), phone: make('phone', { dir: 'ltr' }),
    whatsapp: make('whatsapp', { dir: 'ltr', placeholder: '+9627XXXXXXXX' }), window_label: make('window_label', { def: 'شباك واتس ثرو' }),
    work_hours: make('work_hours', { def: '08:00 - 15:00' }), lead_days: make('lead_days', { type: 'number', min: 0, max: 14, def: 3 }),
    daily_capacity: make('daily_capacity', { type: 'number', min: 1, def: 60 }), busy_note: make('busy_note'),
  };
  const labels = { name: 'الاسم', type: 'النوع', sector: 'القطاع', governorate: 'المحافظة', district: 'اللواء', address: 'العنوان', phone: 'الهاتف', whatsapp: 'رقم الواتساب', window_label: 'اسم الشباك', work_hours: 'ساعات الدوام', lead_days: 'مهلة الطلب (أيام)', daily_capacity: 'السعة اليومية', busy_note: 'رسالة الانشغال' };
  const closedNow = (f ? f.closed_days : '5,6').split(',');
  const closed = L.days.map((day, i) => check(day, { value: String(i), checked: closedNow.includes(String(i)) }));
  const enabled = el('input', { type: 'checkbox', checked: f ? !!f.enabled : true });
  const busy = el('input', { type: 'checkbox', checked: !!f?.busy });
  const m = modal(f ? 'تعديل منشأة' : 'إضافة منشأة', el('form', { onsubmit: act(async () => {
    const body = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.value]));
    Object.assign(body, { lead_days: Number(body.lead_days), daily_capacity: Number(body.daily_capacity), enabled: enabled.checked, busy: busy.checked,
      closed_days: closed.map((x) => x.querySelector('input')).filter((x) => x.checked).map((x) => x.value).join(',') });
    await api('admin/facilities' + (f ? '/' + f.id : ''), { method: f ? 'PATCH' : 'POST', body });
    m.close(); toast('تم الحفظ'); render();
  }) },
  el('div', { class: 'filters' }, Object.entries(c).map(([k, v]) => field(labels[k], v))),
  el('h3', {}, 'أيام العطلة'), el('div', { class: 'row' }, closed),
  el('label', { class: 'check' }, enabled, el('span', {}, 'الخدمة مفعّلة')), el('label', { class: 'check' }, busy, el('span', {}, 'مشغولة (لا تستقبل طلبات جديدة)')),
  el('button', { type: 'submit' }, 'حفظ')));
}

async function facilitiesScreen() {
  const all = await api('facilities');
  const s = adminState.fac;
  const results = el('div', { class: 'card' });
  const select = (key, empty, map) => { const c = el('select', { value: s[key] }, el('option', { value: '' }, empty), options(map)); c.addEventListener('change', () => { s[key] = c.value; s.page = 0; draw(); }); return c; };
  const text = el('input', { type: 'search', value: s.text, oninput: (e) => { s.text = e.target.value; s.page = 0; draw(); } });
  const patch = (f, body) => act(async () => { await api('admin/facilities/' + f.id, { method: 'PATCH', body }); Object.assign(f, Object.fromEntries(Object.entries(body).map(([k, v]) => [k, v ? 1 : 0]))); draw(); });
  function draw() {
    const found = all.filter((f) => (!s.governorate || f.governorate === s.governorate) && (!s.type || f.type === s.type) && (!s.sector || f.sector === s.sector)
      && (!s.status || { on: f.enabled, off: !f.enabled, busy: f.busy, nowa: f.enabled && !f.whatsapp }[s.status]) && normalizeAr(f.name).includes(normalizeAr(s.text)));
    const pages = Math.max(1, Math.ceil(found.length / 25));
    s.page = Math.min(s.page, pages - 1);
    results.replaceChildren(el('p', { class: 'muted' }, `${found.length} منشأة · صفحة ${s.page + 1} من ${pages}`),
      table(['المنشأة', 'الموقع', 'واتساب', 'الحالة', 'إجراءات'], found.slice(s.page * 25, s.page * 25 + 25).map((f) => [
        el('div', {}, f.name, el('div', { class: 'muted' }, `${L.type[f.type]} · ${L.sector[f.sector]}`)), `${f.governorate} ${f.district}`,
        f.whatsapp ? ltr(f.whatsapp) : badge('غير محدد', 'off'),
        el('div', { class: 'row' }, f.enabled ? badge('مفعّلة', 'good') : badge('معطّلة', 'off'), f.busy ? badge('مشغولة', 'warn') : ''),
        el('div', { class: 'row' },
          el('button', { class: 'small', onclick: () => facilityForm(f) }, 'تعديل'),
          el('button', { class: 'ghost small', onclick: patch(f, { enabled: !f.enabled }) }, f.enabled ? 'تعطيل' : 'تفعيل'),
          el('button', { class: 'ghost small', onclick: patch(f, { busy: !f.busy }) }, f.busy ? 'إلغاء الانشغال' : 'مشغولة'),
          el('button', { class: 'danger small', onclick: act(async () => { if (!confirm(`إزالة ${f.name}؟`)) return; await api('admin/facilities/' + f.id, { method: 'DELETE' }); render(); }) }, 'إزالة'))])),
      el('div', { class: 'row' }, el('button', { class: 'ghost small', disabled: s.page === 0, onclick: () => { s.page--; draw(); } }, 'السابق'), el('button', { class: 'ghost small', disabled: s.page >= pages - 1, onclick: () => { s.page++; draw(); } }, 'التالي')));
  }
  show(el('div', { class: 'row between' }, el('h1', {}, 'المنشآت وأرقام الواتساب'), el('button', { onclick: () => facilityForm(null) }, 'إضافة منشأة')),
    el('div', { class: 'card filters' },
      field('المحافظة', select('governorate', 'الكل', Object.fromEntries(state.config.governorates.map((g) => [g, g])))),
      field('النوع', select('type', 'الكل', L.type)), field('القطاع', select('sector', 'الكل', L.sector)),
      field('الحالة', select('status', 'الكل', { on: 'مفعّلة', off: 'معطّلة', busy: 'مشغولة', nowa: 'مفعّلة بلا واتساب' })), field('بحث', text)),
    results);
  draw();
}

/* ---------- Reminders ---------- */
function reminderForm(rule, places) {
  const facility = facilitySelect(places, rule?.facility_id, 'القاعدة العامة (كل المنشآت)');
  const days = el('input', { type: 'number', min: 0, max: 25, value: String(rule?.days_before ?? 5) });
  const hour = el('input', { type: 'number', min: 0, max: 23, value: String(rule?.send_hour ?? 9) });
  const channel = el('select', { value: rule?.channel || 'whatsapp' }, options(L.channel));
  const template = el('textarea', { rows: 3, maxlength: 600, required: true, value: rule?.template || 'عزيزي {name}، موعد صرف علاجك في {facility} بتاريخ {date}.' });
  const enabled = el('input', { type: 'checkbox', checked: rule ? !!rule.enabled : true });
  const m = modal(rule ? 'تعديل تذكير' : 'تذكير جديد', el('form', { onsubmit: act(async () => {
    await api('admin/reminders' + (rule ? '/' + rule.id : ''), { method: rule ? 'PATCH' : 'POST', body: { facilityId: Number(facility.value) || null, daysBefore: Number(days.value), sendHour: Number(hour.value), channel: channel.value, template: template.value, enabled: enabled.checked } });
    m.close(); render();
  }) }, field('المنشأة', facility), el('div', { class: 'filters' }, field('قبل موعد الصرف بكم يوم', days), field('ساعة الإرسال (توقيت عمّان)', hour), field('القناة', channel)),
  field('نص الرسالة — المتغيرات: {name} {facility} {date}', template), el('label', { class: 'check' }, enabled, el('span', {}, 'مفعّلة')), el('button', { type: 'submit' }, 'حفظ')));
}

async function remindersScreen() {
  const [rules, places] = await Promise.all([api('admin/reminders'), api('facilities')]);
  show(el('div', { class: 'row between' }, el('h1', {}, 'إعدادات التذكير'), el('div', { class: 'row' },
    el('button', { class: 'ghost', onclick: act(async () => { const r = await api('admin/reminders/run', { method: 'POST', body: {} }); toast(`أُنشئ ${r.sent} تذكير`); }) }, 'تشغيل تذكيرات اليوم الآن'),
    el('button', { onclick: () => reminderForm(null, places) }, 'إضافة تذكير'))),
  el('div', { class: 'notice' }, 'إذا كان للمنشأة قواعد خاصة فإنها تحل محل القاعدة العامة. تُحسب مواعيد الصرف القادمة من تاريخ آخر استلام. إرسال التذكيرات عبر واتساب أو الرسائل النصية غير مربوط بعد: تظهر التذكيرات داخل التطبيق فقط.'),
  el('div', { class: 'card' }, table(['المنشأة', 'قبل (يوم)', 'الساعة', 'القناة', 'النص', 'الحالة', ''], rules.map((r) => [r.facility_name || 'عامة', r.days_before, ltr(String(r.send_hour).padStart(2, '0') + ':00'), L.channel[r.channel], r.template,
    r.enabled ? badge('مفعّلة', 'good') : badge('متوقفة', 'off'),
    el('div', { class: 'row' }, el('button', { class: 'small', onclick: () => reminderForm(r, places) }, 'تعديل'),
      el('button', { class: 'danger small', onclick: act(async () => { if (!confirm('حذف قاعدة التذكير؟')) return; await api('admin/reminders/' + r.id, { method: 'DELETE' }); render(); }) }, 'حذف'))]))));
}

/* ---------- Payments and service settings ---------- */
async function settingsScreen() {
  const { payments, service, whatsapp } = await api('admin/settings');
  const sender = {
    enabled: el('input', { type: 'checkbox', checked: whatsapp.enabled }),
    senderNumber: el('input', { type: 'tel', dir: 'ltr', value: whatsapp.senderNumber, placeholder: '+962 7X XXX XXXX' }),
    phoneNumberId: el('input', { inputmode: 'numeric', dir: 'ltr', value: whatsapp.phoneNumberId }),
  };
  const senderCard = el('div', { class: 'card' }, el('h2', {}, 'رقم واتساب الموحّد للمرسل'),
    whatsapp.connected ? badge('مربوط: الإرسال مفعّل', 'good') : badge(!whatsapp.tokenOnServer ? 'غير مربوط: رمز الوصول غير مضبوط على الخادم' : 'غير مرسِل: فعّل الإرسال وأدخل معرّف رقم الهاتف', 'warn'),
    el('p', { class: 'muted' }, 'رقم واحد تصل منه رسائل جميع المراجعين. تغيير الرقم المعروض وحده لا يغيّر المرسل: أدخل معه معرّف الرقم (Phone Number ID) من حساب Meta للأعمال. رمز الوصول السري لا يُدخل هنا.'),
    el('label', { class: 'check' }, sender.enabled, el('span', {}, 'إرسال رسائل واتساب التلقائية')),
    el('div', { class: 'filters' }, field('رقم المرسل (يظهر للمراجع)', sender.senderNumber), field('معرّف رقم الهاتف (Phone Number ID)', sender.phoneNumberId)));
  const fieldNames = { billerCode: 'رمز المفوتر (Biller Code)', serviceType: 'نوع الخدمة', merchantId: 'معرّف التاجر (Merchant ID)' };
  const controls = {};
  const cards = Object.entries(payments).map(([method, config]) => {
    const c = controls[method] = { enabled: el('input', { type: 'checkbox', checked: config.enabled }) };
    const extra = Object.keys(fieldNames).filter((k) => k in config).map((k) => field(fieldNames[k], c[k] = el('input', { value: config[k], dir: 'ltr' })));
    if (config.mode) extra.push(field('البيئة', c.mode = el('select', { value: config.mode }, options({ sandbox: 'تجريبية (محاكاة)', live: 'حقيقية (تتطلب ربط البوابة)' }))));
    return el('div', { class: 'card' }, el('h2', {}, L.method[method]), el('label', { class: 'check' }, c.enabled, el('span', {}, 'قناة مفعّلة')), extra);
  });
  const names = { refillIntervalDays: 'دورة صرف العلاج (يوم)', maxAdvanceDays: 'أقصى مدة للحجز المسبق (يوم)', baselineWaitMinutes: 'الانتظار المعتاد بدون الخدمة (دقيقة)', serviceWaitMinutes: 'الانتظار مع الخدمة (دقيقة)' };
  const inputs = Object.fromEntries(Object.keys(names).map((k) => [k, el('input', { type: 'number', value: String(service[k]) })]));
  show(el('form', { onsubmit: act(async () => {
    await api('admin/settings', { method: 'PUT', body: {
      whatsapp: { enabled: sender.enabled.checked, senderNumber: sender.senderNumber.value, phoneNumberId: sender.phoneNumberId.value },
      payments: Object.fromEntries(Object.entries(controls).map(([m, c]) => [m, Object.fromEntries(Object.entries(c).map(([k, v]) => [k, k === 'enabled' ? v.checked : v.value]))])),
      service: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, Number(v.value)])),
    } });
    state.config = await api('config');
    toast('تم حفظ الإعدادات'); render();
  }) }, el('h1', {}, 'واتساب'), senderCard, el('h1', {}, 'قنوات الدفع'), el('div', { class: 'notice warn' }, 'المفاتيح السرية للبوابات لا تُدخل هنا؛ تُحفظ في إعدادات الخادم عند الربط الحقيقي.'),
  el('div', { class: 'two' }, cards), el('div', { class: 'card' }, el('h2', {}, 'إعدادات الخدمة'), el('div', { class: 'filters' }, Object.entries(inputs).map(([k, v]) => field(names[k], v)))),
  el('button', { type: 'submit' }, 'حفظ')));
}

/* ---------- Users and audit ---------- */
async function usersScreen() {
  const [users, places] = await Promise.all([api('admin/users'), api('facilities')]);
  const username = el('input', { required: true, dir: 'ltr', autocomplete: 'off' });
  const name = el('input', {});
  const password = el('input', { type: 'password', required: true, minlength: 10, dir: 'ltr', autocomplete: 'new-password' });
  const role = el('select', {}, options({ pharmacist: 'صيدلي / طبيب', admin: 'مدير' }));
  const facility = facilitySelect(places, '', 'اختر المنشأة');
  show(el('h1', {}, 'المستخدمون'),
    el('form', { class: 'card', onsubmit: act(async () => { await api('admin/users', { method: 'POST', body: { username: username.value, name: name.value, password: password.value, role: role.value, facilityId: Number(facility.value) } }); toast('أضيف المستخدم'); render(); }) },
      el('div', { class: 'filters' }, field('اسم المستخدم', username), field('الاسم', name), field('كلمة المرور (10 أحرف على الأقل)', password), field('الدور', role), field('المنشأة (للصيدلي)', facility)), el('button', { type: 'submit' }, 'إضافة')),
    el('div', { class: 'card' }, table(['المستخدم', 'الاسم', 'الدور', 'المنشأة', 'الحالة', ''], users.map((u) => [ltr(u.username), u.name, u.role === 'admin' ? 'مدير' : 'صيدلي', u.facility_name || '—', u.active ? badge('فعّال', 'good') : badge('معطّل', 'off'),
      el('button', { class: 'ghost small', onclick: act(async () => { await api('admin/users/' + u.id, { method: 'PATCH', body: { active: !u.active } }); render(); }) }, u.active ? 'تعطيل' : 'تفعيل')]))));
}

async function auditScreen() {
  const rows = await api('admin/audit');
  show(el('h1', {}, 'سجل العمليات (آخر 200)'), el('div', { class: 'card' }, table(['الوقت', 'المستخدم', 'العملية', 'التفاصيل'], rows.map((r) => [when(r.at), ltr(r.actor), ltr(r.action), r.detail]))));
}

// Last script on the page: every view is defined by now.
boot();
