'use strict';
const queue = { status: 'active', search: '', facilityId: '' };

async function pharmacyView() {
  const tab = state.tab || 'queue';
  state.me = await api('me');
  shell([['queue', 'طلبات الصيدلية'], ['status', 'حالة الصيدلية']], tab, `${state.me.name} · ${state.me.facility?.name || ''}`);
  if (tab === 'queue') return queueScreen();
  const f = state.me.facility;
  const note = el('input', { value: f.busy_note || '', maxlength: 200, placeholder: 'مثال: ضغط مرتفع اليوم، يرجى المحاولة غداً' });
  const set = (busy) => act(async () => { await api('staff/busy', { method: 'POST', body: { busy, note: busy ? note.value : '' } }); toast('تم التحديث'); render(); });
  show(el('div', { class: 'card' }, el('h1', {}, f.name), el('p', {}, 'الحالة: ', f.busy ? badge('مشغولة', 'warn') : badge('تستقبل الطلبات', 'good')),
    field('رسالة للمراجعين عند الانشغال', note), el('div', { class: 'row' }, f.busy ? el('button', { onclick: set(false) }, 'استئناف استقبال الطلبات') : el('button', { class: 'danger', onclick: set(true) }, 'تعيين كمشغولة'))));
}

async function queueScreen(extra) {
  const params = new URLSearchParams({ status: queue.status, q: queue.search, facilityId: queue.facilityId });
  const data = await api('staff/queue?' + params);
  const count = (s) => data.counts[s] || 0;
  const tabs = [['active', 'بانتظار التجهيز', count('submitted') + count('in_review') + count('preparing')], ...['needs_info', 'ready', 'collected', 'rejected'].map((s) => [s, L.status[s], count(s)]), ['all', 'الكل', null]];
  const search = el('input', { type: 'search', value: queue.search, placeholder: 'رقم الطلب، الرقم الوطني، الاسم' });
  const dateFlag = (r) => (!['submitted', 'in_review', 'preparing'].includes(r.status) ? null : r.dispense_date < data.today ? badge('متأخر', 'bad') : r.dispense_date === data.today ? badge('اليوم', 'warn') : null);
  show(el('h1', {}, 'طلبات الصيدلية'), extra,
    el('div', { class: 'chips' }, tabs.map(([k, label, n]) => el('button', { class: queue.status === k ? 'on' : '', onclick: act(() => { queue.status = k; return render(); }) }, n === null ? label : `${label} (${n})`))),
    el('form', { class: 'row', onsubmit: act(() => { queue.search = search.value; return render(); }) }, el('div', { style: 'flex:1;min-width:200px' }, search), el('button', { type: 'submit' }, 'بحث'), el('button', { type: 'button', class: 'ghost', onclick: act(render) }, 'تحديث')),
    el('div', { class: 'card' }, el('div', { class: 'muted' }, `${data.total} طلب${data.total > 200 ? ' (يعرض أول 200)' : ''}`),
      table(['الطلب', 'المراجع', 'المنشأة', 'موعد الصرف', 'الحالة', ''], data.requests.map((r) => [ltr(r.code), el('div', {}, r.patient_name, el('div', { class: 'muted' }, ltr(r.national_id))), r.facility_name,
        el('div', {}, ltr(r.dispense_date), ' ', dateFlag(r)), statusBadge(r.status), el('button', { class: 'small', onclick: act(() => requestDialog(r.id)) }, 'فتح')]), 'لا توجد طلبات في هذه القائمة')));
}

async function requestDialog(id) {
  const r = await api('staff/requests/' + id);
  let m;
  const send = (action, extra = {}) => act(async () => {
    await api(`staff/requests/${id}/action`, { method: 'POST', body: { action, ...extra } });
    m.close(); toast('تم تحديث الطلب'); await render(); await requestDialog(id);
  });
  const can = (...s) => s.includes(r.status);
  const note = el('textarea', { rows: 2, maxlength: 500 });
  const medicines = el('textarea', { rows: 3, maxlength: 2000, value: r.medicines || '', placeholder: 'الأدوية المجهزة والكميات، والنواقص إن وجدت' });
  const pickup = el('input', { type: 'datetime-local', value: `${r.dispense_date}T09:00` });
  const amount = el('input', { type: 'number', min: 0, step: '0.001', value: '0', dir: 'ltr' });
  const cash = el('input', { type: 'checkbox' });
  const message = r.status === 'ready' ? `علاجك جاهز للاستلام من ${r.facility_name} بتاريخ ${r.pickup_at?.replace('T', ' الساعة ')}. رقم الطلب ${r.code}.`
    : r.status === 'collected' ? 'شكراً لاستخدامك خدمة واتس ثرو.' : `بخصوص طلبك رقم ${r.code} في ${r.facility_name}:`;
  m = modal(`طلب ${r.code}`,
    el('div', { class: 'row' }, statusBadge(r.status), el('span', {}, r.patient_name), ltr(r.national_id), ltr(r.patient_phone)),
    el('p', {}, 'موعد الصرف ', ltr(r.dispense_date), r.proxy_name ? ` · المستلم: ${r.proxy_name}` : ''),
    r.note ? el('div', { class: 'notice' }, 'ملاحظة المراجع: ' + r.note) : null,
    el('h3', {}, 'الوثائق'),
    r.documents.length ? el('div', { class: 'row' }, r.documents.map((d) => el('button', { class: 'ghost small', onclick: act(() => openDocument(d)) }, L.doc[d.kind] + (d.expired ? ' (منتهية)' : '')))) : el('p', { class: 'muted' }, 'لا توجد وثائق (بيانات تجريبية)'),
    can('submitted', 'in_review', 'preparing') ? el('div', {},
      el('div', { class: 'row' }, can('submitted') ? el('button', { onclick: send('review') }, 'بدء المراجعة') : null, can('submitted', 'in_review') ? el('button', { onclick: send('prepare') }, 'بدء التجهيز') : null),
      el('div', { class: 'card' }, el('h3', {}, 'العلاج جاهز'), field('الأدوية', medicines), el('div', { class: 'filters' }, field('موعد الاستلام', pickup), field('المبلغ المستحق (دينار)', amount)),
        el('button', { onclick: (e) => send('ready', { medicines: medicines.value, pickupAt: pickup.value, amountFils: Math.round(Number(amount.value) * 1000), note: '' })(e) }, 'إنجاز الطلب وإشعار المراجع'))) : null,
    can('submitted', 'in_review', 'preparing', 'needs_info') ? el('div', { class: 'card' }, field('السبب (للاستكمال أو الرفض)', note), el('div', { class: 'row' },
      can('needs_info') ? null : el('button', { class: 'ghost', onclick: (e) => send('needs_info', { note: note.value })(e) }, 'طلب استكمال'),
      el('button', { class: 'danger', onclick: (e) => send('reject', { note: note.value })(e) }, 'رفض الطلب'))) : null,
    can('ready') ? el('div', { class: 'card' }, el('p', {}, `المبلغ: ${money(r.amount_fils)} · `, r.payment_status === 'paid' ? badge(`مدفوع (${L.method[r.payment_method]})`, 'good') : badge('غير مدفوع', 'warn')),
      r.amount_fils > 0 && r.payment_status !== 'paid' ? el('label', { class: 'check' }, cash, el('span', {}, 'استلمت المبلغ نقداً')) : null,
      el('button', { onclick: (e) => send('collect', { cashReceived: cash.checked })(e) }, 'تسليم العلاج')) : null,
    r.medicines && !can('submitted', 'in_review', 'preparing') ? el('p', {}, el('b', {}, 'العلاج: '), r.medicines) : null,
    r.patient_phone ? el('p', {}, el('a', { class: 'button ghost', target: '_blank', rel: 'noopener', href: waLink(r.patient_phone, message) }, 'إرسال رسالة للمراجع عبر واتساب')) : null,
    r.messages?.length ? [el('h3', {}, 'رسائل واتساب التلقائية'), el('ul', { class: 'timeline' }, r.messages.map((x) => el('li', {}, `${L.status[x.kind] || x.kind} · ${when(x.created_at)} · ${L.delivery[x.delivery] || x.delivery}`)))] : null,
    el('h3', {}, 'سجل الطلب'),el('ul', { class: 'timeline' }, r.events.map((e) => el('li', {}, `${L.status[e.status] || e.status} · ${when(e.at)} · ${e.actor}${e.note ? ' · ' + e.note : ''}`))),
    el('h3', {}, 'سجل المراجع في هذه الصيدلية'),
    table(['الطلب', 'الموعد', 'الحالة', 'العلاج'], r.history.map((h) => [ltr(h.code), ltr(h.dispense_date), statusBadge(h.status), h.medicines || '—']), 'لا توجد طلبات سابقة'));
}
