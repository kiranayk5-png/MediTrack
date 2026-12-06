const crypto = require('node:crypto');

function normalizeBatchNumber(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleUpperCase('en');
}

function batchLockName(pharmacyId, medicineId, batchNumber) {
  const identity = `${pharmacyId}:${medicineId}:${normalizeBatchNumber(batchNumber)}`;
  return `batch-identity:${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 40)}`;
}

module.exports = { normalizeBatchNumber, batchLockName };
