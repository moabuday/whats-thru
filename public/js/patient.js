'use strict';
const freshWizard = () => ({ step: 1, facility: null, docs: new Set(), date: '', note: '', proxy: '', phone: null });
const freshFilters = () => ({ governorate: '', type: '', district: '', sector: 'moh', text: '', enabledOnly: true, limit: 24 });
let wizard = freshWizard();
let filters = freshFilters();
function patientReset() { wizard = freshWizard(); filters = freshFilters(); }

const ymdPlus = (days) => new Date(Date.now() + 3 * 3600e3 + days * 86400e3).toISOString().slice(0, 10);

async function patientView() {
  const tab = state.tab || 'new';
  state.me = await api('me');
  shell([['new', 'طلب جديد'], ['requests', 'طلباتي'], ['documents', 'وثائقي'], ['inbox', `الإشعارات${state.me.unread ? ` (${state.me.unread})` : ''}`]], tab, state.me.name);
  if (!state.me.consented) return consentScreen();
  if (tab === 'new') return newRequestScreen();
  if (tab === 'requests') return myRequestsScreen();
  if (tab === 'documents') return documentsScreen();
  return inboxScreen();
}

function consentScreen() {
  const agree = el('input', { type: 'checkbox' });
  const button = el('button', { disabled: true, onclick: act(async () => { await api('me/consent', { method: 'POST', body: {} }); render(); }) }, 'متابعة');
  agree.addEventListener('change', () => { button.disabled = !agree.checked; });
  show(el('div', { class: 'card' }, el('h1', {}, 'حفظ وثائقك الطبية'),
    el('p', {}, 'لتجهيز علاجك، ستُحفظ وثائقك (الوصفة، التأمين، الكرت الأبيض، التقارير) بشكل مشفّر، وتطّلع عليها صيدلية المنشأة التي ترسل لها طلبك فقط، ومدير النظام عند الحاجة.'),
    el('p', {}, 'تُستخدم بياناتك لإرسال إشعارات الطلب (داخل التطبيق وعبر واتساب على رقم هاتفك) وتذكيرك بموعد الصرف القادم. يمكنك حذف أي وثيقة غير مرتبطة بطلب قائم.'),
    el('label', { class: 'check' }, agree, el('span', {}, 'أوافق على حفظ وثائقي واستخدامها لهذه الخدمة')), button));
}

// The +962 prefix is shown for the patient; they may type 079..., 79..., or a full +country number.
function whatsappField(initial, onType = () => {}) {
  const shown = (n) => String(n || '').replace(/^\+962/, '');
  const prefix = el('span', { class: 'prefix' }, '+962');
  const input = el('input', { type: 'tel', inputmode: 'tel', autocomplete: 'tel', maxlength: 20, dir: 'ltr', placeholder: '79 123 4567', 'aria-label': 'رقم الواتساب', value: shown(initial) });
  const hint = el('div', { class: 'muted', 'aria-live': 'polite' });
  const update = () => {
    const number = normalizeMobile(input.value);
    prefix.hidden = /^\s*(\+|00|962)/.test(input.value);
    hint.replaceChildren(...(number ? ['سيصلك واتساب على ', ltr(number)] : [input.value.trim() ? 'أكمل الرقم، مثال: 0791234567' : 'اكتب رقمك مثل 0791234567 أو 791234567']));
  };
  input.addEventListener('input', () => { onType(input.value); update(); });
  input.addEventListener('change', () => { const n = normalizeMobile(input.value); if (n) { input.value = shown(n); onType(input.value); update(); } });
  update();
  const card = el('div', { class: 'card' },
    el('div', { class: 'row between' }, el('h2', {}, 'رقم الواتساب'), badge('مطلوب', 'warn')),
    el('p', { class: 'muted' }, 'نرسل عليه تأكيد الطلب وإشعار جاهزية العلاج واستلامه.', state.config.whatsappSender ? [' تصلك الرسائل من الرقم ', ltr(state.config.whatsappSender)] : null),
    el('div', { class: 'phone', dir: 'ltr' }, prefix, input), hint);
  return {
    card,
    async save() {
      if (!normalizeMobile(input.value)) { input.focus(); throw new Error('أدخل رقم واتساب صحيحاً، مثال: 0791234567'); }
      state.me.whatsapp = (await api('me/whatsapp', { method: 'POST', body: { number: input.value } })).whatsapp;
    },
  };
}
// Suggest the number already on file when it is a usable Jordanian mobile.
const savedNumber = () => state.me.whatsapp || normalizeMobile(state.me.phone) || '';

function facilityPicker(onPick) {
  let all = [];
  const results = el('div', {});
  const governorate = el('select', {}, el('option', { value: '' }, 'كل المحافظات'), state.config.governorates.map((g) => el('option', { value: g }, g)));
  const district = el('select', {});
  const sector = el('select', {}, el('option', { value: '' }, 'كل القطاعات'), options(L.sector));
  const text = el('input', { type: 'search', placeholder: 'مثال: صويلح، البشير' });
  const enabledOnly = el('input', { type: 'checkbox', checked: filters.enabledOnly });
  governorate.value = filters.governorate; sector.value = filters.sector; text.value = filters.text;
  const chips = el('div', { class: 'chips' });

  const fillDistricts = () => {
    const list = [...new Set(all.filter((f) => !filters.governorate || f.governorate === filters.governorate).map((f) => f.district).filter(Boolean))].sort();
    district.replaceChildren(el('option', { value: '' }, 'كل الألوية'), ...list.map((d) => el('option', { value: d }, d)));
    district.value = list.includes(filters.district) ? filters.district : (filters.district = '');
    district.disabled = !list.length;
  };
  const draw = () => {
    chips.replaceChildren(...[['', 'الكل'], ...Object.entries(L.type)].map(([k, label]) => el('button', { type: 'button', class: filters.type === k ? 'on' : '', onclick: () => { filters.type = k; filters.limit = 24; draw(); } }, label)));
    const words = normalizeAr(filters.text).split(/\s+/).filter(Boolean);
    const found = all.filter((f) => (!filters.governorate || f.governorate === filters.governorate) && (!filters.type || f.type === filters.type)
      && (!filters.district || f.district === filters.district) && (!filters.sector || f.sector === filters.sector) && (!filters.enabledOnly || f.enabled)
      && words.every((w) => normalizeAr(`${f.name} ${f.district} ${f.address}`).includes(w)));
    results.replaceChildren(
      el('p', { class: 'muted' }, `${found.length} منشأة`),
      found.length ? el('div', { class: 'grid' }, found.slice(0, filters.limit).map((f) => el('div', { class: 'card pick' + (wizard.facility?.id === f.id ? ' on' : '') },
        el('h3', {}, f.name),
        el('div', { class: 'muted' }, `${L.type[f.type]} · ${f.governorate}${f.district ? ' · ' + f.district : ''}`),
        el('div', { class: 'muted' }, 'الدوام ', ltr(f.work_hours)),
        el('div', { class: 'row' },
          !f.enabled ? badge('الخدمة غير مفعّلة', 'off') : f.busy ? badge('مشغولة حالياً', 'warn') : badge('متاحة', 'good'),
          f.enabled && !f.busy ? el('button', { class: 'small', onclick: () => onPick(f) }, 'اختيار') : null,
          !f.enabled ? el('button', { class: 'ghost small', onclick: act(async () => { await api(`facilities/${f.id}/interest`, { method: 'POST', body: {} }); toast('سجّلنا اهتمامك بتفعيل الخدمة هنا'); }) }, 'أرغب بتفعيلها') : null),
        f.busy && f.busy_note ? el('div', { class: 'muted' }, f.busy_note) : null)))
        : el('p', { class: 'notice' }, 'لا توجد نتائج. جرّب إلغاء بعض عوامل التصفية.'),
      found.length > filters.limit ? el('p', {}, el('button', { class: 'ghost', onclick: () => { filters.limit += 24; draw(); } }, 'عرض المزيد')) : '',
    );
  };
  governorate.addEventListener('change', () => { filters.governorate = governorate.value; filters.district = ''; fillDistricts(); draw(); });
  district.addEventListener('change', () => { filters.district = district.value; draw(); });
  sector.addEventListener('change', () => { filters.sector = sector.value; draw(); });
  text.addEventListener('input', () => { filters.text = text.value; filters.limit = 24; draw(); });
  enabledOnly.addEventListener('change', () => { filters.enabledOnly = enabledOnly.checked; draw(); });
  api('facilities').then((list) => { all = list; fillDistricts(); draw(); }).catch((e) => toast(e.message, true));
  return el('div', {},
    el('div', { class: 'card' }, el('div', { class: 'filters' }, field('المحافظة', governorate), field('اللواء', district), field('القطاع', sector), field('بحث بالاسم', text)),
      chips, el('label', { class: 'check' }, enabledOnly, el('span', {}, 'المنشآت المفعّلة فقط'))),
    results);
}

function fileToBase64(blob) {
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = () => reject(new Error('تعذرت قراءة الملف')); r.readAsDataURL(blob); });
}
// Phone photos are large; shrink them before upload while keeping text readable.
async function shrink(file) {
  if (!file.type.startsWith('image/') || file.size < 900_000) return file;
  const image = await createImageBitmap(file);
  const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
  const canvas = el('canvas', { width: Math.round(image.width * scale), height: Math.round(image.height * scale) });
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b || file), 'image/jpeg', 0.85));
}

function uploadControl(kind, onDone) {
  const expires = el('input', { type: 'date', min: ymdPlus(0) });
  const input = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,application/pdf' });
  input.addEventListener('change', act(async () => {
    const file = input.files[0];
    if (!file) return;
    const small = await shrink(file);
    if (small.size > 5 * 1024 * 1024) { input.value = ''; throw new Error('حجم الملف يجب ألا يتجاوز 5 ميجابايت'); }
    toast('جارٍ الرفع...');
    const saved = await api('documents', { method: 'POST', body: { kind, filename: file.name, expiresOn: expires.value || null, data: await fileToBase64(small) } });
    toast('تم حفظ الوثيقة');
    onDone(saved);
  }));
  return el('div', { class: 'filters' }, field('تاريخ الانتهاء (اختياري، حدده قبل اختيار الملف)', expires), field('صوّر أو اختر ملفاً', input));
}

function documentPicker(documents, selected, refresh) {
  return Object.entries(L.doc).map(([kind, label]) => {
    const mine = documents.filter((d) => d.kind === kind);
    return el('div', { class: 'card' },
      el('div', { class: 'row between' }, el('h2', {}, label), REQUIRED_DOCS.includes(kind) ? badge('مطلوبة', 'warn') : badge('اختيارية', 'off')),
      mine.map((d) => el('div', { class: 'row' },
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: selected.has(d.id), disabled: d.expired, onchange: (e) => { e.target.checked ? selected.add(d.id) : selected.delete(d.id); } }), el('span', {}, d.filename)),
        d.expired ? badge('منتهية', 'bad') : d.expiresOn ? badge('صالحة حتى ' + d.expiresOn) : null,
        el('button', { class: 'ghost small', onclick: act(() => openDocument(d)) }, 'عرض'))),
      uploadControl(kind, (saved) => { selected.add(saved.id); refresh(); }));
  });
}

// Pre-select the newest valid copy of each required document saved from earlier visits.
function preselect(documents, selected) {
  for (const kind of REQUIRED_DOCS) {
    if (documents.some((d) => d.kind === kind && selected.has(d.id))) continue;
    const latest = documents.find((d) => d.kind === kind && !d.expired);
    if (latest) selected.add(latest.id);
  }
}

async function newRequestScreen() {
  const steps = el('div', { class: 'steps' }, ['1. المنشأة', '2. الوثائق', '3. الموعد والإرسال'].map((s, i) => el('div', { class: wizard.step === i + 1 ? 'on' : '' }, s)));
  const go = (step) => { wizard.step = step; newRequestScreen().catch((e) => toast(e.message, true)); window.scrollTo(0, 0); };
  if (wizard.step === 1) return show(steps, facilityPicker((f) => { wizard.facility = f; wizard.date = ''; go(2); }));
  const chosen = el('div', { class: 'notice good' }, el('b', {}, wizard.facility.name), ' ', el('button', { class: 'ghost small', onclick: () => go(1) }, 'تغيير'));
  if (wizard.step === 2) {
    const documents = await api('documents');
    preselect(documents, wizard.docs);
    const phone = whatsappField(wizard.phone ?? savedNumber(), (v) => { wizard.phone = v; });
    return show(steps, chosen, phone.card, documentPicker(documents, wizard.docs, () => go(2)),
      el('button', { onclick: act(async () => {
        const missing = REQUIRED_DOCS.filter((k) => !documents.some((d) => d.kind === k && wizard.docs.has(d.id)));
        if (missing.length) throw new Error('ناقص: ' + missing.map((k) => L.doc[k]).join('، '));
        await phone.save();
        go(3);
      }) }, 'التالي'));
  }
  const f = wizard.facility;
  const closed = f.closed_days ? f.closed_days.split(',').map((d) => L.days[d]) : [];
  const date = el('input', { type: 'date', required: true, min: ymdPlus(f.lead_days), max: ymdPlus(state.config.maxAdvanceDays), value: wizard.date, onchange: (e) => { wizard.date = e.target.value; } });
  const note = el('textarea', { rows: 3, maxlength: 500, value: wizard.note, oninput: (e) => { wizard.note = e.target.value; } });
  const proxy = el('input', { maxlength: 100, value: wizard.proxy, oninput: (e) => { wizard.proxy = e.target.value; } });
  show(steps, chosen, el('form', { class: 'card', onsubmit: act(async () => {
    await api('requests', { method: 'POST', body: { facilityId: f.id, dispenseDate: date.value, documentIds: [...wizard.docs], note: note.value, proxyName: proxy.value } });
    wizard = freshWizard();
    state.tab = 'requests';
    toast('تم إرسال طلبك إلى الصيدلية');
    render();
  }) },
  field(`موعد الصرف (قبل ${f.lead_days} أيام على الأقل${closed.length ? '، العطلة: ' + closed.join(' و') : ''})`, date),
  el('p', {}, 'رسائل واتساب إلى ', ltr(state.me.whatsapp), ' ', el('button', { type: 'button', class: 'ghost small', onclick: () => go(2) }, 'تعديل الرقم')),
  field('من سيستلم نيابة عنك؟ (اختياري)', proxy), field('ملاحظة للصيدلي (اختياري)', note),
  el('div', { class: 'row' }, el('button', { type: 'submit' }, 'إرسال الطلب'), el('button', { type: 'button', class: 'ghost', onclick: () => go(2) }, 'رجوع'))));
}

async function payDialog(request) {
  const methods = await api('payment-methods');
  const m = modal(`الدفع: ${money(request.amount_fils)}`,
    methods.some((x) => x.mode === 'sandbox') ? el('div', { class: 'notice warn' }, 'وضع تجريبي: لن يُخصم أي مبلغ ولا تُطلب أي بيانات بطاقة.') : null,
    methods.map((x) => el('p', {}, el('button', { onclick: act(async () => {
      const result = await api(`requests/${request.id}/pay`, { method: 'POST', body: { method: x.method } });
      m.close(); toast(result.message); render();
    }) }, L.method[x.method]))));
}

function resubmitDialog(request) {
  const selected = new Set(request.documents.filter((d) => !d.expired).map((d) => d.id));
  const body = el('div', {});
  const m = modal('استكمال الوثائق', body);
  const draw = act(async () => {
    const documents = await api('documents');
    body.replaceChildren(...documentPicker(documents, selected, draw), el('button', { onclick: act(async () => {
      await api(`requests/${request.id}/resubmit`, { method: 'POST', body: { documentIds: [...selected] } });
      m.close(); toast('أُعيد إرسال الطلب'); render();
    }) }, 'إعادة الإرسال'));
  });
  draw();
}

function requestCard(r) {
  const buttons = [];
  if (r.status === 'ready' && r.amount_fils > 0 && r.payment_status === 'unpaid') buttons.push(el('button', { onclick: act(() => payDialog(r)) }, 'ادفع الآن'));
  if (r.status === 'ready' && r.payment_status === 'pending') buttons.push(el('button', { onclick: act(async () => { await api(`requests/${r.id}/pay/simulate-confirm`, { method: 'POST', body: {} }); toast('تم تأكيد الدفع التجريبي'); render(); }) }, 'محاكاة تأكيد إي فواتيركم'));
  if (r.status === 'needs_info') buttons.push(el('button', { onclick: () => resubmitDialog(r) }, 'استكمال الطلب'));
  if (['submitted', 'in_review', 'needs_info'].includes(r.status)) buttons.push(el('button', { class: 'danger', onclick: act(async () => { if (!confirm('إلغاء الطلب؟')) return; await api(`requests/${r.id}/cancel`, { method: 'POST', body: {} }); render(); }) }, 'إلغاء'));
  if (r.facility_whatsapp) buttons.push(el('a', { class: 'button ghost', target: '_blank', rel: 'noopener', href: waLink(r.facility_whatsapp, `استفسار عن طلب واتس ثرو رقم ${r.code}`) }, 'مراسلة الصيدلية عبر واتساب'));
  const rating = r.status === 'collected'
    ? el('div', { class: 'row' }, el('span', { class: 'muted' }, r.rating ? 'تقييمك:' : 'قيّم الخدمة:'),
      [1, 2, 3, 4, 5].map((n) => el('button', { class: 'small ' + (r.rating >= n ? '' : 'ghost'), 'aria-label': `${n} من 5`, onclick: act(async () => { await api(`requests/${r.id}/rate`, { method: 'POST', body: { rating: n } }); render(); }) }, '★')))
    : null;
  const lastNote = [...r.events].reverse().find((e) => e.note && ['needs_info', 'rejected'].includes(e.status));
  return el('div', { class: 'card' },
    el('div', { class: 'row between' }, el('h2', {}, r.facility_name), statusBadge(r.status)),
    el('div', { class: 'muted' }, 'رقم الطلب ', ltr(r.code), ' · موعد الصرف ', ltr(r.dispense_date)),
    r.pickup_at && ['ready', 'collected'].includes(r.status) ? el('div', { class: 'notice good' }, 'الاستلام: ', ltr(r.pickup_at.replace('T', ' ')), ` · ${r.window_label}`) : null,
    ['needs_info', 'rejected'].includes(r.status) && lastNote ? el('div', { class: 'notice warn' }, lastNote.note) : null,
    r.medicines ? el('div', {}, el('b', {}, 'العلاج: '), r.medicines) : null,
    r.amount_fils > 0 ? el('div', {}, `المبلغ: ${money(r.amount_fils)} · `, r.payment_status === 'paid' ? badge('مدفوع', 'good') : r.payment_status === 'pending' ? badge('بانتظار تأكيد الدفع', 'warn') : badge(r.payment_method === 'cash' ? 'الدفع عند الشباك' : 'غير مدفوع', 'off'), r.payment_status !== 'paid' && r.payment_ref ? el('div', { class: 'muted' }, ltr(r.payment_ref)) : null) : null,
    el('ul', { class: 'timeline' }, r.events.map((e) => el('li', {}, `${L.status[e.status] || e.status} · ${when(e.at)}`))),
    el('div', { class: 'row' }, buttons), rating);
}

async function myRequestsScreen() {
  const list = await api('requests');
  show(el('div', { class: 'row between' }, el('h1', {}, 'طلباتي'), el('button', { class: 'ghost', onclick: act(render) }, 'تحديث')),
    list.length ? list.map(requestCard) : el('div', { class: 'card' }, 'لا توجد طلبات بعد.'));
}

async function documentsScreen() {
  const documents = await api('documents');
  const phone = whatsappField(savedNumber());
  phone.card.append(el('p', {}, el('button', { onclick: act(async () => { await phone.save(); toast('تم حفظ رقم الواتساب'); render(); }) }, 'حفظ الرقم')));
  show(phone.card, el('h1', {}, 'وثائقي المحفوظة'),
    table(['النوع', 'الملف', 'الصلاحية', ''], documents.map((d) => [L.doc[d.kind], d.filename, d.expired ? badge('منتهية', 'bad') : d.expiresOn || '—',
      el('div', { class: 'row' }, el('button', { class: 'ghost small', onclick: act(() => openDocument(d)) }, 'عرض'),
        el('button', { class: 'danger small', onclick: act(async () => { if (!confirm('حذف الوثيقة؟')) return; await api(`documents/${d.id}`, { method: 'DELETE' }); render(); }) }, 'حذف'))]), 'لم تحفظ أي وثيقة بعد.'),
    el('h2', {}, 'إضافة وثيقة'),
    Object.entries(L.doc).map(([kind, label]) => el('div', { class: 'card' }, el('h3', {}, label), uploadControl(kind, () => render()))));
}

async function inboxScreen() {
  const list = await api('notifications');
  show(el('h1', {}, 'الإشعارات'), list.length ? list.map((n) => el('div', { class: 'card' }, n.read_at ? null : badge('جديد', 'good'), el('div', {}, n.body), el('div', { class: 'muted' }, when(n.created_at)))) : el('div', { class: 'card' }, 'لا توجد إشعارات.'));
  if (list.some((n) => !n.read_at)) await api('notifications/read', { method: 'POST', body: {} });
}
