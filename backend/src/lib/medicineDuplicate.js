const crypto = require('node:crypto');

const FIELDS = ['name', 'genericName', 'brandName', 'strength', 'dosageForm', 'manufacturer'];

function normalizeMedicine(value = {}) {
  return Object.fromEntries(FIELDS.map((field) => [
    field,
    String(value[field] ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en'),
  ]));
}

function duplicateLockName(value) {
  const signature = JSON.stringify(normalizeMedicine(value));
  return `medicine-duplicate:${crypto.createHash('sha256').update(signature).digest('hex').slice(0, 40)}`;
}

module.exports = { FIELDS, normalizeMedicine, duplicateLockName };
