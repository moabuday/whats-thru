'use strict';
// Shared by the server and the browser. Turns what a person types into +<country><number>.
// A number without "+" or "00" is Jordanian: 0791234567 and 791234567 both become +962791234567.
function normalizeMobile(value, { landline = false } = {}) {
  let text = String(value ?? '')
    .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x0660)
    .replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 0x06f0)
    .replace(/[\s\-().‎‏]/g, '');
  const international = /^(\+|00)/.test(text) || /^962\d{8,}$/.test(text);
  text = text.replace(/^(\+|00)/, '');
  if (!/^\d+$/.test(text)) return null;
  if (international && !text.startsWith('962')) return /^[1-9]\d{7,14}$/.test(text) ? '+' + text : null;
  const local = (international ? text.slice(3) : text).replace(/^0/, '');
  // Jordanian mobiles are 77/78/79 plus seven digits; a business sender may also be a landline.
  const valid = landline ? /^[2-9]\d{7,8}$/.test(local) : /^7[789]\d{7}$/.test(local);
  return valid ? '+962' + local : null;
}
if (typeof module !== 'undefined') module.exports = { normalizeMobile };
