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
  if (!env.WHATSAPP_TOKEN) return null;
  return {
    token: env.WHATSAPP_TOKEN,
    // The admin's sender setting takes precedence over this.
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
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

// sender() returns the admin's { enabled, phoneNumberId }. The access token never leaves the server environment.
function createWhatsApp(base, q, audit, sender) {
  const send = base?.fetch || fetch;
  let chain = Promise.resolve();

  // The configuration in force right now, or null when messages cannot be sent.
  function active() {
    if (!base) return null;
    const admin = sender();
    const phoneNumberId = admin.phoneNumberId || base.phoneNumberId;
    return admin.enabled && phoneNumberId ? { ...base, phoneNumberId } : null;
  }

  // The number the patient entered wins over the one on file. Sample patients' numbers on file are made up,
  // and a configured test recipient captures all of their messages.
  const recipient = (p) => internationalNumber(p.is_demo ? base.testRecipient || p.whatsapp : p.whatsapp || p.phone);

  // What a new notification row should be marked as.
  function initialDelivery(kind, patientId) {
    if (!active() || !Object.hasOwn(TEMPLATES, kind)) return 'not_connected';
    const p = q.get('SELECT phone,whatsapp,is_demo,consent_at FROM patients WHERE id=?', patientId);
    if (p.is_demo && !base.testRecipient && !p.whatsapp) return 'not_connected';
    return p.consent_at && recipient(p) ? 'queued' : 'failed';
  }

  async function deliver(m, config) {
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
    const config = active();
    if (!config) return chain;
    const rows = q.all(`SELECT n.id, n.kind, r.code, r.pickup_at, f.name facility_name, p.name patient_name, p.phone, p.whatsapp, p.is_demo
      FROM notifications n JOIN requests r ON r.id=n.request_id JOIN facilities f ON f.id=r.facility_id JOIN patients p ON p.id=n.patient_id
      WHERE n.channel='whatsapp' AND n.delivery='queued'`);
    if (!rows.length) return chain;
    rows.forEach((m) => q.run("UPDATE notifications SET delivery='sending' WHERE id=?", m.id));
    chain = chain.then(() => Promise.all(rows.map((m) => deliver(m, config))));
    return chain;
  }

  return { status: () => ({ tokenOnServer: !!base, connected: !!active() }), initialDelivery, flush };
}

module.exports = { createWhatsApp, whatsappFromEnv, internationalNumber };
