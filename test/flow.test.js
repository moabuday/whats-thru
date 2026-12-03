'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../server/app');
const { ammanDate, addDays, weekday } = require('../server/db');
const { normalizeMobile } = require('../public/js/phone');
const config = require('../config/demo.json');

test('patient to pharmacy to admin flow', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'));
  // A fake gateway: the test never contacts WhatsApp, whatever the environment holds.
  const outbox = [];
  let gatewayDown = false;
  const fakeFetch = async (url, init) => {
    if (gatewayDown) return new Response(JSON.stringify({ error: { code: 1 } }), { status: 500 });
    outbox.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.test', message_status: 'accepted' }] }), { status: 200 });
  };
  const app = createApp({ dataDir, demo: true, whatsapp: { token: 'test-token', phoneNumberId: '123', testRecipient: '0790000000', fetch: fakeFetch } });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}/api/`;
  const call = async (method, url, token, body) => {
    const res = await fetch(base + url, { method, headers: token ? { Authorization: 'Bearer ' + token } : {}, body: body && JSON.stringify(body) });
    const type = res.headers.get('content-type');
    return { status: res.status, data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  for (const page of ['patient', 'pharmacy', 'admin']) {
    const res = await fetch(base.replace('api/', page));
    assert.equal(res.status, 200, page);
    assert.ok((await res.text()).includes('js/core.js'), page);
  }
  const staff = async (name) => { const u = config.users.find((x) => x.username === name); return (await call('POST', 'auth/staff', null, { username: name, password: u.password })).data.token; };

  const patient = (await call('POST', 'auth/demo', null, { nationalId: '0000000001' })).data.token;
  const other = (await call('POST', 'auth/demo', null, { nationalId: '0000000002' })).data.token;
  const sweileh = await staff('sweileh');
  const basheer = await staff('basheer');
  const admin = await staff('admin');

  const facilities = (await call('GET', 'facilities', patient)).data;
  assert.ok(facilities.length > 700);
  const target = facilities.find((f) => f.name.includes('صويلح الشامل'));

  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('test-document-body')]).toString('base64');
  assert.equal((await call('POST', 'documents', patient, { kind: 'prescription', data: png })).status, 403, 'consent is required');
  await call('POST', 'me/consent', patient, {});
  assert.equal((await call('POST', 'documents', patient, { kind: 'prescription', data: Buffer.from('<script>alert(1)</script>').toString('base64') })).status, 400);
  const ids = [];
  for (const kind of ['prescription', 'insurance', 'white_card']) ids.push((await call('POST', 'documents', patient, { kind, filename: kind + '.png', data: png })).data.id);
  const stored = fs.readdirSync(path.join(dataDir, 'uploads'));
  assert.ok(!fs.readFileSync(path.join(dataDir, 'uploads', stored[0])).includes('test-document-body'), 'encrypted at rest');

  let date = addDays(ammanDate(), 4);
  while ([5, 6].includes(weekday(date))) date = addDays(date, 1);
  assert.equal((await call('POST', 'requests', patient, { facilityId: target.id, dispenseDate: addDays(ammanDate(), 1), documentIds: ids })).status, 400, 'lead time enforced');
  assert.equal((await call('POST', 'requests', patient, { facilityId: target.id, dispenseDate: date, documentIds: ids.slice(0, 2) })).status, 400, 'documents enforced');
  // Phone entry: local Jordanian forms get +962; the number is required before a request.
  for (const typed of ['0791234567', '791234567', '+962 79 123 4567', '00962791234567', '9620791234567', '٠٧٩١٢٣٤٥٦٧']) assert.equal(normalizeMobile(typed), '+962791234567', typed);
  assert.equal(normalizeMobile('+44 7911 123456'), '+447911123456');
  for (const typed of ['0612345678', '079123', 'abc', '']) assert.equal(normalizeMobile(typed), null, typed);
  assert.equal((await call('POST', 'requests', patient, { facilityId: target.id, dispenseDate: date, documentIds: ids })).status, 400, 'WhatsApp number required');
  assert.equal((await call('POST', 'me/whatsapp', patient, { number: '12' })).status, 400);
  assert.equal((await call('POST', 'me/whatsapp', patient, { number: '079 123 4567' })).data.whatsapp, '+962791234567');

  // The admin's sender setting decides which WhatsApp number sends.
  assert.equal((await call('PUT', 'admin/settings', sweileh, { whatsapp: { enabled: true } })).status, 403);
  assert.equal((await call('PUT', 'admin/settings', admin, { whatsapp: { enabled: true, phoneNumberId: '1/../x' } })).status, 400);
  assert.equal((await call('PUT', 'admin/settings', admin, { whatsapp: { enabled: true, senderNumber: '065344158', phoneNumberId: '555666777' } })).status, 200);
  assert.equal((await call('GET', 'config')).data.whatsappSender, '+96265344158');

  const created = await call('POST', 'requests', patient, { facilityId: target.id, dispenseDate: date, documentIds: ids });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.id;
  await app.flushWhatsApp();
  assert.equal(outbox.length, 1, 'submission confirmation sent once');
  assert.equal(outbox[0].url, 'https://graph.facebook.com/v27.0/555666777/messages');
  assert.equal(outbox[0].auth, 'Bearer test-token');
  assert.equal(outbox[0].body.to, '962790000000', 'sample patients only reach the test recipient');
  assert.equal(outbox[0].body.template.name, 'wt_request_received');
  assert.equal(outbox[0].body.template.language.code, 'ar');
  assert.ok(outbox[0].body.template.components[0].parameters.some((p) => p.text === created.data.code));

  // Isolation between patients and between pharmacies.
  assert.equal((await call('GET', `documents/${ids[0]}/file`, other)).status, 404);
  assert.equal((await call('GET', `documents/${ids[0]}/file`, basheer)).status, 404);
  assert.equal((await call('GET', `staff/requests/${id}`, basheer)).status, 404);
  assert.equal((await call('GET', 'admin/dashboard', sweileh)).status, 403);
  assert.equal((await call('GET', 'staff/queue', patient)).status, 403);
  assert.ok((await call('GET', `documents/${ids[0]}/file`, sweileh)).data.includes('test-document-body'));

  const action = (body) => call('POST', `staff/requests/${id}/action`, sweileh, body);
  assert.equal((await action({ action: 'collect' })).status, 409);
  assert.equal((await action({ action: 'review' })).status, 200);
  assert.equal((await action({ action: 'ready', pickupAt: date + 'T09:00', amountFils: 2500, medicines: 'x' })).status, 200);
  assert.ok((await call('GET', 'notifications', patient)).data.some((n) => n.kind === 'ready'));
  assert.equal((await action({ action: 'collect' })).status, 409, 'unpaid');
  assert.equal((await call('POST', `requests/${id}/pay`, patient, { method: '__proto__' })).status, 409);
  assert.equal((await call('POST', `requests/${id}/pay`, patient, { method: 'efawateercom' })).status, 200);
  assert.equal((await call('POST', `requests/${id}/pay/simulate-confirm`, patient, {})).status, 200);
  assert.equal((await action({ action: 'collect' })).data.status, 'collected');
  assert.ok((await call('GET', 'notifications', patient)).data.some((n) => n.kind === 'collected'), 'thank-you message');
  await app.flushWhatsApp();
  assert.deepEqual(outbox.map((m) => m.body.template.name), ['wt_request_received', 'wt_medicines_ready', 'wt_medicines_received']);
  assert.ok(!JSON.stringify(outbox[1].body).includes('"x"'), 'no medicine names in messages');
  const messages = (await call('GET', `staff/requests/${id}`, sweileh)).data.messages;
  assert.deepEqual(messages.map((m) => m.delivery), ['sent', 'sent', 'sent']);

  // A gateway failure is recorded and does not block the request itself.
  gatewayDown = true;
  const second = await call('POST', 'requests', other, { facilityId: target.id, dispenseDate: date, documentIds: [] });
  assert.equal(second.status, 400);
  await call('POST', 'me/consent', other, {});
  await call('POST', 'me/whatsapp', other, { number: '0781234567' });
  const otherIds = [];
  for (const kind of ['prescription', 'insurance', 'white_card']) otherIds.push((await call('POST', 'documents', other, { kind, filename: kind + '.png', data: png })).data.id);
  const third = await call('POST', 'requests', other, { facilityId: target.id, dispenseDate: date, documentIds: otherIds });
  assert.equal(third.status, 200);
  await app.flushWhatsApp();
  assert.equal((await call('GET', `staff/requests/${third.data.id}`, sweileh)).data.messages[0].delivery, 'failed');
  gatewayDown = false;
  await call('POST', `requests/${third.data.id}/cancel`, other, {});

  // Refill reminder fires once, using the facility's own rule.
  app.q.run('UPDATE refills SET next_date=?', addDays(ammanDate(), 2));
  assert.equal((await call('POST', 'admin/reminders', admin, { facilityId: target.id, daysBefore: 2, sendHour: 9, channel: 'whatsapp', template: 'تذكير {name} {date}' })).status, 200);
  assert.equal((await call('POST', 'admin/reminders/run', admin, {})).data.sent, 1);
  assert.equal((await call('POST', 'admin/reminders/run', admin, {})).data.sent, 0);

  // Admin controls.
  assert.equal((await call('PATCH', `admin/facilities/${target.id}`, admin, { whatsapp: 'abc' })).status, 400);
  assert.equal((await call('PATCH', `admin/facilities/${target.id}`, admin, { busy: true, busy_note: 'مشغولة' })).status, 200);
  assert.equal((await call('POST', 'requests', patient, { facilityId: target.id, dispenseDate: date, documentIds: ids })).status, 409, 'busy blocks requests');
  const added = await call('POST', 'admin/facilities', admin, { name: 'صيدلية اختبار', governorate: 'جرش', enabled: true });
  assert.equal(added.status, 200);
  assert.equal((await call('DELETE', `admin/facilities/${added.data.id}`, admin)).status, 200);
  assert.equal((await call('PUT', 'admin/settings', admin, { payments: { applepay: { enabled: false } } })).status, 200);
  assert.ok(!(await call('GET', 'payment-methods', patient)).data.some((m) => m.method === 'applepay'));

  const board = (await call('GET', 'admin/dashboard', admin)).data;
  assert.ok(board.totals.total > 100 && board.daily.length === 30);
  assert.equal((await call('POST', 'admin/clear-demo', admin, {})).status, 200);
  assert.equal((await call('GET', 'admin/dashboard', admin)).data.totals.total, 2);
});
