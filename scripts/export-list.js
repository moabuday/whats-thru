// Writes docs/facility-list.md from the imported ministry directory.
'use strict';
const fs = require('fs');
const path = require('path');
const { splitLocation, sectorOf, GOVERNORATES } = require('../server/db');

const root = path.join(__dirname, '..');
const data = JSON.parse(fs.readFileSync(path.join(root, 'data', 'moh-directory.json'), 'utf8'));
const items = data.facilities.map((f) => ({ ...f, name: f.name.replace(/ـ+/g, ''), ...splitLocation(f.location), sector: f.type === 'hospital' ? sectorOf(f.name) : 'moh' }));
const sections = [
  ['مستشفيات وزارة الصحة', (f) => f.type === 'hospital' && f.sector === 'moh'],
  ['مستشفيات الخدمات الطبية الملكية', (f) => f.type === 'hospital' && f.sector === 'rms'],
  ['المستشفيات الجامعية', (f) => f.type === 'hospital' && f.sector === 'university'],
  ['المستشفيات الخاصة وأخرى', (f) => f.type === 'hospital' && f.sector === 'private'],
  ['المراكز الصحية الشاملة', (f) => f.type === 'comprehensive'],
  ['المراكز الصحية الأولية', (f) => f.type === 'primary'],
  ['المراكز الصحية الفرعية', (f) => f.type === 'sub'],
  ['مراكز الأمومة والطفولة المستقلة', (f) => f.type === 'mch'],
];
const out = ['# دليل المنشآت الصحية', '', 'المصدر: ' + data.source + ' (استُورد بتاريخ ' + data.fetchedAt.slice(0, 10) + ').', '', '> تصنيف قطاع المستشفيات (وزارة / خدمات طبية / جامعي / خاص) أُضيف يدوياً لأن المصدر لا يذكره، ويحتاج إلى تأكيد من الوزارة.', ''];
for (const [title, match] of sections) {
  const list = items.filter(match);
  out.push('## ' + title + ' (' + list.length + ')', '');
  for (const g of [...GOVERNORATES, 'غير محدد']) {
    const names = list.filter((f) => f.governorate === g).map((f) => f.name);
    if (names.length) out.push('**' + g + ' (' + names.length + '):** ' + names.join('، '), '');
  }
}
fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
fs.writeFileSync(path.join(root, 'docs', 'facility-list.md'), out.join('\n'));
console.log(sections.map(([t, m]) => t + ': ' + items.filter(m).length).join('\n'));
