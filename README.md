# Whats Thru (واتس ثرو)

Arabic, right-to-left web app that lets chronic-disease patients pre-order their monthly medicines. Prototype, intended to be embedded in Sanad later. No npm dependencies; needs Node 24 or newer.

## Online demo

An unofficial prototype. It runs entirely in your browser with made-up data: nothing is sent anywhere. Do not upload real documents.

| View | Link |
|---|---|
| المراجع (end user) | https://moabuday.github.io/whats-thru/patient/ |
| الطبيب / الصيدلية (pharmacy) | https://moabuday.github.io/whats-thru/pharmacy/ |
| الإدارة (admin) | https://moabuday.github.io/whats-thru/admin/ |

The demo is published by `.github/workflows/pages.yml` on every push to `main`. It replaces the server with `pages/demo-api.js`, a simplified imitation without any security.

## Run

    npm start        # http://127.0.0.1:4600
    npm test         # end-to-end API test

| View | Link |
|---|---|
| End user | http://127.0.0.1:4600/patient |
| Doctor / pharmacy | http://127.0.0.1:4600/pharmacy |
| Admin | http://127.0.0.1:4600/admin |

Demo staff accounts are in `config/demo.json`. To start over with fresh demo data, stop the server and delete `data/whatsthru.db*`.

## What is covered

| Requirement | Where |
|---|---|
| Patient view | Consent, facility filters (governorate, district, sector, type, name), saved documents with expiry, request tracking, payment, notifications, rating |
| Pharmacy view | Queue per facility, document viewer, patient history, review → prepare → ready → handed over, request more info, reject, busy toggle |
| Admin view | Facilities (add, edit, remove, enable, busy), WhatsApp numbers, reminders per facility, payment channels, users, audit log, dashboard with gaps and CSV export |
| Directory | `docs/facility-list.md`, imported from moh.gov.jo (`npm run import:moh`, then `node scripts/export-list.js`) |

## What is simulated or not connected

- **Sanad sign-in:** `POST /api/auth/sanad` accepts an HMAC-signed assertion (`SANAD_SHARED_SECRET`, link `#sanad=<assertion>`). It is a placeholder until Sanad's real protocol is known.
- **eFawateercom, Apple Pay, Google Pay:** simulated. No money moves. Switching a channel to "live" blocks it until a real gateway is integrated.
- **WhatsApp and SMS:** messages are recorded but not sent. Pharmacists and patients can open a prefilled WhatsApp chat by hand.
- **Dashboard history:** generated demo data, removable from the dashboard. "Hours saved" rests on the two waiting-time assumptions in settings.

## To confirm with the Ministry

- The source page does not say which hospital belongs to which sector. The assignment in `server/db.js` was done by hand.
- Health centres have no district in the source, so the district filter only narrows hospitals.
- MoH hospitals and comprehensive centres start enabled. Only Sweileh has a WhatsApp number (from the poster).

## Before real patient data

HTTPS behind a reverse proxy; `NODE_ENV=production`, `ADMIN_PASSWORD`, `DOC_KEY` from a secret store; `FRAME_ANCESTORS` set to the Sanad origin; multi-factor sign-in for staff; a managed database with backups; retention and deletion policy; review against Jordan's Personal Data Protection Law; independent penetration test; government-approved hosting. Uploads are encrypted on disk, but the database itself is not.

## Suggested next features

1. **Hakeem e-prescription link:** pull the prescription directly, so no photos and fewer rejections.
2. **Automatic insurance eligibility check** at submission.
3. **WhatsApp Business API:** requests sent on WhatsApp enter the same queue.
4. **Pickup QR code or one-time code** to verify the person at the window.
5. **Document expiry alerts** before the next refill.
6. **Family and caregiver accounts** for elderly patients.
7. **Demand forecast and stock view** from upcoming refills, to reduce shortages.
8. **Home delivery** for people with limited mobility.
9. **Missed-refill follow-up** as an adherence measure, with clinical governance.
10. **Accessibility:** large-text mode, voice guidance, SMS fallback.
