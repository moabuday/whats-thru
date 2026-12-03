// Sends request updates through Meta's WhatsApp Cloud API using pre-approved templates.
// Messages never carry medicine names or documents.
'use strict';

// Template parameters in order: {{1}}, {{2}}, ... Changing these means changing the approved templates.
const TEMPLATES = {
  submitted: { env: 'WHATSAPP_TEMPLATE_SUBMITTED', name: 'wt_request_received', params: (m) => [m.patient_name, m.code, m.facility_name] },
  ready: { env: 'WHATSAPP_TEMPLATE_READY', name: 'wt_medicines_ready', params: (m) => [m.patient_name, m.code, m.facility_name, String(m.pickup_at).replace('T', ' الساعة ')] },
  collected: { env: 'WHATSAPP_TEMPLATE_COLLECTED', name: 'wt_medicines_received', params: (m) => [m.patient_name, m.code, m.facility_name] },
};

function whatsappFromEnv(env = process.env) {
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) return null;
  return {
    token: env.WHATSAPP_TOKEN,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
    apiVersion: env.WHATSAPP_API_VERSION || 'v27.0',
    language: env.WHATSAPP_LANGUAGE || 'ar',
    testRecipient: env.WHATSAPP_TEST_RECIPIENT || '',
    templates: Object.fromEntries(Object.entries(TEMPLATES).map(([kind, t]) => [kind, env[t.env] || t.name])),
  };
}

// Returns digits with country code, accepting local Jordanian mobile numbers; null if unusable.
function internationalNumber(phone) {
  let digits = String(phone || '').replace(/[^\d+]/g, '').replace(/^(\+|00)/, '');
  if (/^07\d{8}$/.test(digits)) digits = '962' + digits.slice(1);
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

function createWhatsApp(config, q, audit) {
  const send = config?.fetch || fetch;
  let chain = Promise.resolve();

  // Sample patients have made-up numbers, so they are only ever redirected to the test recipient.
  const recipient = (patient) => internationalNumber(patient.is_demo ? config.testRecipient : patient.phone);

  // What a new notification row should be marked as.
  function initialDelivery(kind, patientId) {
    if (!config || !Object.hasOwn(TEMPLATES, kind)) return 'not_connected';
    const p = q.get('SELECT phone,is_demo,consent_at FROM patients WHERE id=?', patientId);
    if (p.is_demo && !config.testRecipient) return 'not_connected';
    return p.consent_at && recipient(p) ? 'queued' : 'failed';
  }

  async function deliver(m) {
    let delivery = 'failed';
    let reason = '';
    try {
      const template = TEMPLATES[m.kind];
      const res = await send(`https://graph.facebook.com/${config.apiVersion || 'v27.0'}/${config.phoneNumberId}/messages`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: recipient(m),
          type: 'template',
          template: {
            name: config.templates?.[m.kind] || template.name,
            language: { code: config.language || 'ar' },
            components: [{ type: 'body', parameters: template.params(m).map((text) => ({ type: 'text', text: String(text) })) }],
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      const accepted = res.ok && data.messages?.[0]?.id && data.messages[0].message_status !== 'paused';
      // "sent" means WhatsApp accepted it. Confirming arrival on the phone needs Meta's webhooks.
      if (accepted) delivery = 'sent';
      else reason = `HTTP ${res.status}${data.error?.code ? ' code ' + data.error.code : ''}`;
    } catch (e) {
      reason = e.name;
    }
    try {
      q.run('UPDATE notifications SET delivery=? WHERE id=?', delivery, m.id);
      if (reason) audit('whatsapp', 'send_failed', `${m.code} ${m.kind}: ${reason}`);
    } catch (e) {
      console.error('WhatsApp status not saved:', e.message);
    }
  }

  // Call only after the transaction that queued the messages has committed.
  function flush() {
    if (!config) return chain;
    const rows = q.all(`SELECT n.id, n.kind, r.code, r.pickup_at, f.name facility_name, p.name patient_name, p.phone, p.is_demo
      FROM notifications n JOIN requests r ON r.id=n.request_id JOIN facilities f ON f.id=r.facility_id JOIN patients p ON p.id=n.patient_id
      WHERE n.channel='whatsapp' AND n.delivery='queued'`);
    if (!rows.length) return chain;
    rows.forEach((m) => q.run("UPDATE notifications SET delivery='sending' WHERE id=?", m.id));
    chain = chain.then(() => Promise.all(rows.map(deliver)));
    return chain;
  }

  return { connected: !!config, initialDelivery, flush };
}

module.exports = { createWhatsApp, whatsappFromEnv, internationalNumber };
