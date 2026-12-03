// Imports the facility directory from the public Ministry of Health website into data/moh-directory.json.
// The site is ASP.NET WebForms, so paging is done by replaying its __doPostBack fields.
'use strict';
const fs = require('fs');
const path = require('path');

const BASE = 'https://www.moh.gov.jo/AR/List/';
const CENTRES = BASE + encodeURIComponent('المراكز_الصحية');
const HOSPITALS = BASE + encodeURIComponent('المستشفيات___');
const PREFIX = 'ctl00$ctl00$MainContent$ContentDetails$GridViewControl$';
const CATEGORIES = { comprehensive: '132', primary: '133', sub: '131', mch: '128' };

const decode = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const text = (html) => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(tag); return m ? decode(m[1]) : null; };

function formFields(html) {
  const body = new URLSearchParams();
  for (const [tag] of html.matchAll(/<input\b[^>]*>/gi)) {
    const type = (attr(tag, 'type') || 'text').toLowerCase();
    const name = attr(tag, 'name');
    if (name && (type === 'hidden' || type === 'text')) body.set(name, attr(tag, 'value') || '');
  }
  return body;
}

function rows(html) {
  const out = [];
  for (const [, tr] of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => text(m[1]));
    if (cells.length >= 3 && cells[0]) out.push(cells);
  }
  return out;
}

function nextTarget(html, page) {
  const links = [...html.matchAll(/<a\b[^>]*href="javascript:__doPostBack\((?:&#39;|')([^&']*pagerList[^&']*)(?:&#39;|')[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => ({ target: m[1], label: text(m[2]) }));
  const direct = links.find((l) => l.label === String(page + 1));
  if (direct) return direct.target;
  const last = links[links.length - 1];
  return last && last.label === '...' ? last.target : null;
}

let cookie = '';
async function request(url, body) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    body,
    headers: { 'User-Agent': 'directory-import', ...(cookie ? { Cookie: cookie } : {}) },
  });
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  const set = res.headers.getSetCookie().map((c) => c.split(';')[0]);
  if (set.length) cookie = set.join('; ');
  return res.text();
}

async function crawl(url, category) {
  let html = await request(url);
  if (category) {
    const body = formFields(html);
    body.set(PREFIX + 'ddlCategory1', category);
    body.set('__EVENTTARGET', PREFIX + 'ddlCategory1');
    html = await request(url, body);
  }
  const all = [];
  const seen = new Set();
  for (let page = 1; page < 150; page++) {
    const found = rows(html);
    const signature = JSON.stringify(found);
    if (!found.length || seen.has(signature)) break;
    seen.add(signature);
    all.push(...found);
    const target = nextTarget(html, page);
    if (!target) break;
    const body = formFields(html);
    if (category) body.set(PREFIX + 'ddlCategory1', category);
    body.set('__EVENTTARGET', target);
    body.set('__EVENTARGUMENT', '');
    await new Promise((r) => setTimeout(r, 150));
    html = await request(url, body);
  }
  return all;
}

(async () => {
  const facilities = [];
  for (const r of await crawl(HOSPITALS)) {
    facilities.push({ type: 'hospital', name: r[0], location: r[1], address: r[2] || '', contact: r[3] || '' });
  }
  console.log('hospitals', facilities.length);
  for (const [type, id] of Object.entries(CATEGORIES)) {
    cookie = '';
    const found = await crawl(CENTRES, id);
    console.log(type, found.length);
    for (const r of found) facilities.push({ type, name: r[0], location: r[1], address: '', contact: r[2] || '' });
  }
  const file = path.join(__dirname, '..', 'data', 'moh-directory.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ source: 'https://www.moh.gov.jo', fetchedAt: new Date().toISOString(), facilities }, null, 1));
  console.log('saved', facilities.length, file);
})().catch((e) => { console.error(e); process.exit(1); });
