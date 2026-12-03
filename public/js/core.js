'use strict';
// Shared helpers. All text goes into the DOM through textContent, never innerHTML.
const L = {
  status: { submitted: 'تم الإرسال', in_review: 'قيد المراجعة', preparing: 'قيد التجهيز', needs_info: 'بحاجة لاستكمال', ready: 'جاهز للاستلام', collected: 'تم الاستلام', rejected: 'مرفوض', cancelled: 'ملغى', paid: 'تم الدفع' },
  tone: { submitted: '', in_review: '', preparing: 'warn', needs_info: 'warn', ready: 'good', collected: 'good', rejected: 'bad', cancelled: 'off' },
  type: { hospital: 'مستشفى', comprehensive: 'مركز صحي شامل', primary: 'مركز صحي أولي', sub: 'مركز صحي فرعي', mch: 'أمومة وطفولة' },
  sector: { moh: 'وزارة الصحة', rms: 'الخدمات الطبية الملكية', university: 'جامعي', private: 'خاص وأخرى' },
  doc: { prescription: 'الوصفة الطبية', insurance: 'التأمين الصحي أو الإعفاء', white_card: 'الكرت الأبيض أو التحويلة', report: 'تقارير طبية (إن وجدت)' },
  method: { efawateercom: 'إي فواتيركم', applepay: 'Apple Pay', googlepay: 'Google Pay', cash: 'نقداً عند الشباك' },
  channel: { whatsapp: 'واتساب', sms: 'رسالة نصية', app: 'إشعار داخل التطبيق' },
  delivery: { queued: 'بانتظار الإرسال', sending: 'قيد الإرسال', sent: 'قبِلها واتساب للإرسال', failed: 'تعذر الإرسال', not_connected: 'لم تُرسل (واتساب غير مربوط)' },
  days: ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'],
};
const REQUIRED_DOCS = ['prescription', 'insurance', 'white_card'];

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v;
    else if (k === 'value' || k === 'checked') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  if (tag === 'select' && attrs && attrs.value !== undefined) node.value = attrs.value;
  return node;
}
const field = (label, control) => el('label', { class: 'field' }, el('span', {}, label), control);
const check = (label, props) => el('label', { class: 'check' }, el('input', { type: 'checkbox', ...props }), el('span', {}, label));
const options = (map) => Object.entries(map).map(([value, text]) => el('option', { value }, text));
const badge = (text, tone = '') => el('span', { class: 'badge ' + tone }, text);
const statusBadge = (s) => badge(L.status[s] || s, L.tone[s]);
const ltr = (text) => el('span', { class: 'ltr' }, String(text));
const money = (fils) => (fils / 1000).toFixed(3) + ' د.أ';
const when = (iso) => (iso ? new Date(iso).toLocaleString('ar-JO-u-nu-latn', { timeZone: 'Asia/Amman', dateStyle: 'medium', timeStyle: 'short' }) : '—');
const normalizeAr = (s) => String(s || '').replace(/[ً-ٟـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').toLowerCase();
const waLink = (number, text) => `https://wa.me/${String(number).replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
const table = (heads, rows, empty = 'لا توجد بيانات') => (rows.length
  ? el('div', { class: 'table' }, el('table', {}, el('thead', {}, el('tr', {}, heads.map((h) => el('th', {}, h)))), el('tbody', {}, rows.map((r) => el('tr', {}, r.map((c) => el('td', {}, c)))))))
  : el('p', { class: 'muted' }, empty));

// /patient, /pharmacy and /admin each show one view and keep their own session. "/" offers all.
// Matched on the last path segment so it also works when hosted in a subfolder.
const PORTAL = { patient: 'patient', pharmacy: 'pharmacist', admin: 'admin' }[location.pathname.split('/').filter(Boolean).pop()] || null;
const TOKEN_KEY = PORTAL ? 'wt-token:' + PORTAL : 'wt-token';
const state = { token: sessionStorage.getItem(TOKEN_KEY), me: null, config: null, tab: null };

async function api(path, { method = 'GET', body, raw } = {}) {
  const res = await fetch('/api/' + path, {
    method,
    headers: { ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw && res.ok) return res.blob();
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.me) { signOut(false); }
  if (!res.ok) throw new Error(data.error || 'تعذر الاتصال بالخادم');
  return data;
}

let toastTimer;
function toast(message, bad = false) {
  const t = document.getElementById('toast');
  t.textContent = message;
  t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, 4000);
}
// Wraps an action so failures reach the user and double taps are ignored.
const act = (fn) => async (event) => {
  event?.preventDefault();
  const button = event?.submitter || (event?.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null);
  if (button) button.disabled = true;
  try { await fn(event); } catch (e) { toast(e.message, true); } finally { if (button) button.disabled = false; }
};

function modal(title, ...content) {
  const dialog = el('dialog', {});
  const close = () => { dialog.close(); dialog.remove(); };
  dialog.append(el('div', { class: 'row between' }, el('h2', {}, title), el('button', { class: 'ghost small', onclick: close }, 'إغلاق')),
    el('div', {}, content.flat(Infinity).filter(Boolean)));
  dialog.addEventListener('cancel', () => setTimeout(() => dialog.remove()));
  document.body.append(dialog);
  dialog.showModal();
  return { close, dialog };
}

async function openDocument(doc) {
  const blob = await api(`documents/${doc.id}/file`, { raw: true });
  const url = URL.createObjectURL(blob);
  const preview = doc.mime === 'application/pdf' ? el('iframe', { src: url, title: doc.filename }) : el('img', { class: 'doc', src: url, alt: L.doc[doc.kind] });
  const m = modal(L.doc[doc.kind], preview, el('p', {}, el('a', { href: url, download: doc.filename }, 'تنزيل الملف')));
  m.dialog.addEventListener('close', () => URL.revokeObjectURL(url));
}

function shell(tabs, current, subtitle) {
  document.getElementById('top').replaceChildren(
    el('div', { class: 'bar' },
      el('div', { class: 'brand' }, 'واتس ', el('span', {}, 'ثرو')),
      state.config?.demo ? badge('نسخة تجريبية', 'warn') : '',
      el('div', { class: 'who' }, subtitle || ''),
      state.me ? el('button', { class: 'ghost small', onclick: act(() => signOut(true)) }, 'خروج') : ''),
    el('nav', {}, tabs.map(([key, label]) => el('button', { class: key === current ? 'on' : '', onclick: () => { state.tab = key; render(); } }, label))),
  );
}

const show = (...nodes) => document.getElementById('view').replaceChildren(...nodes.flat(Infinity).filter(Boolean));

async function signIn(token) {
  state.token = token;
  const me = await api('me');
  if (PORTAL && me.role !== PORTAL) {
    await api('auth/logout', { method: 'POST', body: {} }).catch(() => {});
    state.token = null;
    throw new Error('هذا الحساب لا يخص هذه الصفحة');
  }
  sessionStorage.setItem(TOKEN_KEY, token);
  state.me = me;
  state.tab = null;
  render();
}
async function signOut(tellServer) {
  if (tellServer) await api('auth/logout', { method: 'POST', body: {} }).catch(() => {});
  sessionStorage.removeItem(TOKEN_KEY);
  Object.assign(state, { token: null, me: null, tab: null });
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  patientReset();
  render();
}

function loginScreen() {
  shell([], null, '');
  const username = el('input', { autocomplete: 'username', required: true, dir: 'ltr' });
  const password = el('input', { type: 'password', autocomplete: 'current-password', required: true, dir: 'ltr' });
  const patientCard = el('div', { class: 'card' }, el('h2', {}, 'المراجعون'),
    el('p', { class: 'muted' }, 'عند الربط مع تطبيق سند يتم الدخول تلقائياً بهويتك.'),
    state.config.demo
      ? state.config.demoPatients.map((p) => el('p', {}, el('button', { onclick: act(async () => signIn((await api('auth/demo', { method: 'POST', body: { nationalId: p.nationalId } })).token)) }, 'دخول تجريبي: ' + p.name)))
      : el('p', { class: 'notice' }, 'يرجى فتح الخدمة من داخل تطبيق سند.'));
  const staffTitle = { pharmacist: 'دخول الطبيب / الصيدلية', admin: 'دخول الإدارة' }[PORTAL] || 'الصيدلية والإدارة';
  // The static demo has no server to check passwords, so it offers one-click accounts.
  const staffCard = state.config.staticDemo
    ? el('div', { class: 'card' }, el('h2', {}, staffTitle), state.config.demoStaff.filter((u) => !PORTAL || u.role === PORTAL).map((u) => el('p', {},
      el('button', { onclick: act(async () => signIn((await api('auth/staff', { method: 'POST', body: { username: u.username } })).token)) }, 'دخول تجريبي: ' + u.name))))
    : el('form', { class: 'card', onsubmit: act(async () => signIn((await api('auth/staff', { method: 'POST', body: { username: username.value, password: password.value } })).token)) },
      el('h2', {}, staffTitle), field('اسم المستخدم', username), field('كلمة المرور', password), el('button', { type: 'submit' }, 'دخول'));
  show(
    el('div', { class: 'card' }, el('h1', {}, 'خدمة واتس ثرو'),
      el('p', {}, 'اطلب علاجك الشهري للأمراض المزمنة مسبقاً واستلمه من شباك الخدمة دون انتظار.'),
      el('div', { class: 'row' }, badge('خدمة مجانية', 'good'), badge('آمنة وسهلة', 'good'), badge('بدون انتظار', 'good'))),
    PORTAL === 'patient' ? patientCard : PORTAL ? staffCard : el('div', { class: 'two' }, patientCard, staffCard),
  );
}

async function render() {
  try {
    if (!state.me) return loginScreen();
    if (state.me.role === 'patient') return await patientView();
    if (state.me.role === 'pharmacist') return await pharmacyView();
    return await adminView();
  } catch (e) { toast(e.message, true); }
}

async function boot() {
  state.config = await api('config');
  const assertion = new URLSearchParams(location.hash.slice(1)).get('sanad');
  if (assertion) {
    history.replaceState(null, '', location.pathname);
    try { return await signIn((await api('auth/sanad', { method: 'POST', body: { assertion } })).token); } catch (e) { toast(e.message, true); }
  }
  if (state.token) { try { state.me = await api('me'); } catch { state.token = null; sessionStorage.removeItem(TOKEN_KEY); } }
  render();
}
