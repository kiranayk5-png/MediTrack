const request = require('./helpers/request');
const jwt = require('jsonwebtoken');
const pool = require('../src/db');
const app = require('../src/app');
const config = require('../src/config');

jest.mock('../src/db', () => ({ execute: jest.fn(), getConnection: jest.fn() }));
jest.mock('../src/lib/sessionStore', () => require('./helpers/sessionStoreMock'));

const data = { name: 'Medicine A', genericName: 'Ingredient A', brandName: 'Brand A', strength: '10 mg', dosageForm: 'Tablet', manufacturer: 'Maker A' };
function auth(role = 'platform_admin') {
  const token = jwt.sign({ role, pharmacyId: role === 'platform_admin' ? null : 4 }, config.jwtSecret, { subject: '4', jwtid: `medicine-${role}`, expiresIn: '1h' });
  return `meditrack_session=${token}`;
}
function mockConnection(results) {
  const connection = { beginTransaction: jest.fn().mockResolvedValue(), commit: jest.fn().mockResolvedValue(), rollback: jest.fn().mockResolvedValue(), release: jest.fn(), execute: jest.fn().mockResolvedValue([[], []]) };
  results.forEach((result) => connection.execute.mockResolvedValueOnce(result));
  pool.getConnection.mockResolvedValue(connection);
  return connection;
}

describe('medicine create, duplicate guard, status and deletion', () => {
  beforeEach(() => { pool.execute.mockReset(); pool.getConnection.mockReset(); });

  test('rejects normalized duplicates and reports the existing medicine', async () => {
    const conn = mockConnection([[[{ acquired: 1 }], []], [[{ id: 9, ...data, name: ' medicine   a ' }], []], [[{ released: 1 }], []]]);
    const response = await request(app).post('/api/medicines').set('Cookie', auth()).send(data).expect(409);
    expect(response.body.error.code).toBe('DUPLICATE_MEDICINE');
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalled();
  });

  test('allows a different strength and atomically audits the new medicine', async () => {
    const conn = mockConnection([
      [[{ acquired: 1 }], []],
      [[{ id: 9, ...data, strength: '20 mg' }], []],
      [{ insertId: 51 }, []], [{}, []], [[{ released: 1 }], []],
    ]);
    await request(app).post('/api/medicines').set('Cookie', auth()).send(data).expect(201);
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.execute.mock.calls[3][0]).toContain('INSERT INTO audit_logs');
  });

  test('only platform administrators can permanently delete medicines', async () => {
    await request(app).delete('/api/medicines/9').set('Cookie', auth('pharmacy_manager')).expect(403);
    expect(pool.getConnection).not.toHaveBeenCalled();
  });

  test('blocks deletion when the medicine has dependent records', async () => {
    const conn = mockConnection([
      [[{ id: 9, name: 'Medicine A' }], []],
      [[{ identifiers: 0, batches: 1, scans: 0, recalls: 0, forecasts: 0 }], []],
    ]);
    const response = await request(app).delete('/api/medicines/9').set('Cookie', auth()).expect(409);
    expect(response.body.error.code).toBe('MEDICINE_IN_USE');
    expect(conn.execute.mock.calls.some(([sql]) => sql.startsWith('DELETE FROM medicines'))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
  });

  test('deletes an unused medicine only after writing its audit event in the same transaction', async () => {
    const conn = mockConnection([
      [[{ id: 9, name: 'Unused medicine' }], []],
      [[{ identifiers: 0, batches: 0, scans: 0, recalls: 0, forecasts: 0 }], []],
      [{}, []], [{ affectedRows: 1 }, []],
    ]);
    await request(app).delete('/api/medicines/9').set('Cookie', auth()).expect(204);
    expect(conn.execute.mock.calls[2][0]).toContain('INSERT INTO audit_logs');
    expect(conn.execute.mock.calls[3][0]).toBe('DELETE FROM medicines WHERE id=?');
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });

  test('deactivates and reactivates through role-protected, audited updates', async () => {
    const conn = mockConnection([
      [{ affectedRows: 1 }, []], [{}, []],
      [{ affectedRows: 1 }, []], [{}, []],
    ]);
    await request(app).patch('/api/medicines/9/status').set('Cookie', auth()).send({ isActive: false }).expect(200);
    await request(app).patch('/api/medicines/9/status').set('Cookie', auth()).send({ isActive: true }).expect(200);
    expect(conn.commit).toHaveBeenCalledTimes(2);
    expect(conn.execute.mock.calls[1][1][2]).toBe('medicine.deactivated');
    expect(conn.execute.mock.calls[3][1][2]).toBe('medicine.reactivated');
  });

  test('does not let pharmacy managers change shared catalogue activation state', async () => {
    await request(app).patch('/api/medicines/9/status').set('Cookie', auth('pharmacy_manager')).send({ isActive: false }).expect(403);
    expect(pool.getConnection).not.toHaveBeenCalled();
  });

  test('prevents pharmacy managers from creating an inactive global catalogue entry', async () => {
    const response = await request(app).post('/api/medicines').set('Cookie', auth('pharmacy_manager'))
      .send({ ...data, isActive: false }).expect(403);
    expect(response.body.error.code).toBe('MEDICINE_STATUS_ADMIN_ONLY');
    expect(pool.getConnection).not.toHaveBeenCalled();
  });

  test('prevents pharmacy managers from changing global medicine status through edit', async () => {
    const conn = mockConnection([
      [[{ acquired: 1 }], []], [[{ isActive: 1 }], []],
    ]);
    const response = await request(app).put('/api/medicines/9').set('Cookie', auth('pharmacy_manager'))
      .send({ ...data, isActive: false }).expect(403);
    expect(response.body.error.code).toBe('MEDICINE_STATUS_ADMIN_ONLY');
    expect(conn.execute.mock.calls.some(([sql]) => sql.startsWith('UPDATE medicines SET'))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
  });

  test('preserves an inactive medicine when a pharmacy manager edits other catalogue fields', async () => {
    const conn = mockConnection([
      [[{ acquired: 1 }], []], [[{ isActive: 0 }], []], [[], []],
      [{ affectedRows: 1 }, []], [{}, []], [[{ released: 1 }], []],
    ]);
    await request(app).put('/api/medicines/9').set('Cookie', auth('pharmacy_manager'))
      .send({ ...data, name: 'Updated medicine' }).expect(200);
    const update = conn.execute.mock.calls.find(([sql]) => sql.startsWith('UPDATE medicines SET'));
    expect(update[1][9]).toBe(false);
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });

  test('rejects normalized duplicate batch numbers in the pharmacy-medicine identity scope', async () => {
    const conn = mockConnection([
      [[{ acquired: 1 }], []], [[{ id: 8, batchNumber: 'LOT  7' }], []],
    ]);
    const response = await request(app).post('/api/medicines/9/batches').set('Cookie', auth('pharmacy_manager')).send({
      batchNumber: ' lot 7 ', expiryDate: '2028-01-01', purchasePrice: 1, sellingPrice: 2, quantity: 3,
    }).expect(409);
    expect(response.body.error.code).toBe('DUPLICATE_BATCH');
    expect(conn.execute.mock.calls[0][0]).toContain('GET_LOCK');
    expect(conn.rollback).toHaveBeenCalled();
  });

  test('prevents platform deletion by non-admins', async () => {
    await request(app).delete('/api/medicines/batches/12').set('Cookie', auth('pharmacy_manager')).expect(403);
    expect(pool.getConnection).not.toHaveBeenCalled();
  });

  test('blocks deleting a batch with movement history', async () => {
    const conn = mockConnection([
      [[{ id: 12, pharmacyId: 4, medicineId: 9, batchNumber: 'LOT-12' }], []],
      [[{ id: 5, quantity: 0 }], []],
      [[{ movements: 1, sales: 0, transfers: 0, recalls: 0, storageLogs: 0, expiryAlerts: 0, reconciliations: 0 }], []],
    ]);
    const response = await request(app).delete('/api/medicines/batches/12').set('Cookie', auth()).expect(409);
    expect(response.body.error.code).toBe('BATCH_IN_USE');
    expect(conn.execute.mock.calls.some(([sql]) => sql.startsWith('DELETE FROM medicine_batches'))).toBe(false);
  });

  test('deletes a zero-stock unused batch and audits the deletion transactionally', async () => {
    const conn = mockConnection([
      [[{ id: 12, pharmacyId: 4, medicineId: 9, batchNumber: 'LOT-12' }], []],
      [[{ id: 5, quantity: 0 }], []],
      [[{ movements: 0, sales: 0, transfers: 0, recalls: 0, storageLogs: 0, expiryAlerts: 0, reconciliations: 0 }], []],
      [{}, []], [{ affectedRows: 1 }, []],
    ]);
    await request(app).delete('/api/medicines/batches/12').set('Cookie', auth()).expect(204);
    expect(conn.execute.mock.calls[4][0]).toContain('INSERT INTO audit_logs');
    expect(conn.commit).toHaveBeenCalled();
  });

  test('allows a validated correction before stock moves and records an audit entry', async () => {
    pool.execute.mockResolvedValueOnce([[{ pharmacyId: 4, medicineId: 9 }], []]);
    const conn = mockConnection([
      [[{ acquired: 1 }], []],
      [[{ id: 12, pharmacyId: 4, medicineId: 9, batchNumber: 'LOT-12' }], []],
      [[{ quantity: 5 }], []], [[{ movementType: 'received', quantityDelta: 5 }], []],
      [[{ sales: 0, transfers: 0, recalls: 0, storageLogs: 0, reconciliations: 0 }], []],
      [[], []], [{ affectedRows: 1 }, []], [{}, []],
    ]);
    await request(app).put('/api/medicines/batches/12').set('Cookie', auth('pharmacy_manager')).send({
      batchNumber: 'LOT-12-CORRECTED', manufactureDate: '2025-01-01', expiryDate: '2028-01-01', purchasePrice: 2, sellingPrice: 4,
    }).expect(200);
    expect(conn.execute.mock.calls[6][0]).toContain('UPDATE medicine_batches');
    expect(conn.execute.mock.calls[7][0]).toContain('INSERT INTO audit_logs');
  });

  test('rejects corrections when the batch has non-receipt stock history', async () => {
    pool.execute.mockResolvedValueOnce([[{ pharmacyId: 4, medicineId: 9 }], []]);
    const conn = mockConnection([
      [[{ acquired: 1 }], []], [[{ id: 12, pharmacyId: 4, medicineId: 9, batchNumber: 'LOT-12' }], []],
      [[{ quantity: 4 }], []], [[{ movementType: 'sale', quantityDelta: -1 }], []],
      [[{ sales: 1, transfers: 0, recalls: 0, storageLogs: 0, reconciliations: 0 }], []],
    ]);
    const response = await request(app).put('/api/medicines/batches/12').set('Cookie', auth('pharmacy_manager')).send({
      batchNumber: 'LOT-X', manufactureDate: null, expiryDate: '2028-01-01', purchasePrice: 2, sellingPrice: 4,
    }).expect(409);
    expect(response.body.error.code).toBe('BATCH_HISTORY_LOCKED');
    expect(conn.execute.mock.calls.some(([sql]) => sql.startsWith('UPDATE medicine_batches'))).toBe(false);
  });
});
