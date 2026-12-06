const express = require('express');
const { z } = require('zod');
const pool = require('../db');
const { authenticate, allowRoles, pharmacyScope } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { AppError } = require('../lib/errors');
const { mysqlBooleanOrFailClosed } = require('../lib/mysqlBoolean');
const { writeAudit } = require('../lib/audit');
const { normalizeMedicine, duplicateLockName } = require('../lib/medicineDuplicate');
const { normalizeBatchNumber, batchLockName } = require('../lib/batchIdentity');

const router = express.Router();
const id = z.coerce.number().int().positive();
const medicineSchema = z.object({
  body: z.object({
    name: z.string().trim().min(1).max(200), genericName: z.string().trim().max(200).nullable().optional(), brandName: z.string().trim().max(150).nullable().optional(),
    strength: z.string().trim().max(100).nullable().optional(), dosageForm: z.string().trim().max(80).nullable().optional(), route: z.string().trim().max(80).nullable().optional(),
    manufacturer: z.string().trim().max(200).nullable().optional(), prescriptionRequired: z.boolean().optional(), description: z.string().max(5000).nullable().optional(), isActive: z.boolean().optional(),
  }), query: z.any(), params: z.any(),
});

router.use(authenticate);

router.get('/', async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 10));
    const offset = (page - 1) * limit;
    const search = String(req.query.search || '').trim().slice(0, 100);
    const active = req.query.active;
    const params = [];
    const where = ['m.is_active IN (0, 1)'];
    if (active === 'true' || active === 'false') { where.push('m.is_active = ?'); params.push(active === 'true'); }
    if (search) {
      where.push('(m.name LIKE ? OR m.generic_name LIKE ? OR m.brand_name LIKE ? OR m.manufacturer LIKE ? OR EXISTS (SELECT 1 FROM medicine_identifiers mi WHERE mi.medicine_id = m.id AND mi.identifier_value LIKE ?))');
      const term = `%${search}%`;
      params.push(term, term, term, term, term);
    }
    const whereSql = where.join(' AND ');
    const [[{ total }]] = await pool.execute(`SELECT COUNT(*) AS total FROM medicines m WHERE ${whereSql}`, params);
    const [rows] = await pool.execute(
      `SELECT m.id, m.name, m.generic_name AS genericName, m.brand_name AS brandName, m.strength, m.dosage_form AS dosageForm,
              m.route, m.manufacturer, m.prescription_required AS prescriptionRequired, m.description, m.is_active AS isActive,
              (SELECT GROUP_CONCAT(CONCAT(mi.identifier_type, ':', mi.identifier_value) ORDER BY mi.is_primary DESC SEPARATOR ', ')
               FROM medicine_identifiers mi WHERE mi.medicine_id = m.id) AS identifiers
       FROM medicines m WHERE ${whereSql} ORDER BY m.name LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    res.json({ data: rows, pagination: { page, limit, total: Number(total), pages: Math.ceil(Number(total) / limit) } });
  } catch (error) { next(error); }
});

router.get('/:medicineId/batches', async (req, res, next) => {
  try {
    const medicineId = id.parse(req.params.medicineId);
    const pharmacyId = pharmacyScope(req);
    const params = [medicineId];
    let pharmacyClause = '';
    if (pharmacyId) { pharmacyClause = ' AND b.pharmacy_id = ?'; params.push(pharmacyId); }
    const [rows] = await pool.execute(
      `SELECT b.id, b.pharmacy_id AS pharmacyId, b.batch_number AS batchNumber, b.expiry_date AS expiryDate, b.manufacture_date AS manufactureDate,
              b.purchase_price AS purchasePrice, b.selling_price AS sellingPrice, s.name AS supplierName,
              COALESCE(i.quantity_on_hand, 0) AS quantityOnHand, COALESCE(i.reorder_level, 0) AS reorderLevel,
              EXISTS(SELECT 1 FROM recall_records rr WHERE rr.medicine_id = b.medicine_id AND rr.status <> 'closed'
                     AND (rr.batch_id IS NULL OR rr.batch_id = b.id) AND rr.pharmacy_id = b.pharmacy_id) AS recalled
       FROM medicine_batches b LEFT JOIN inventory i ON i.batch_id = b.id AND i.pharmacy_id = b.pharmacy_id
       LEFT JOIN suppliers s ON s.id = b.supplier_id AND s.pharmacy_id = b.pharmacy_id
       WHERE b.medicine_id = ?${pharmacyClause} ORDER BY b.expiry_date, b.id`, params,
    );
    res.json({ data: rows.map((row) => ({ ...row, recalled: mysqlBooleanOrFailClosed(row.recalled) })) });
  } catch (error) { next(error); }
});

router.get('/:medicineId', async (req, res, next) => {
  try {
    const medicineId = id.parse(req.params.medicineId);
    const [rows] = await pool.execute('SELECT id, name, generic_name AS genericName, brand_name AS brandName, strength, dosage_form AS dosageForm, route, manufacturer, prescription_required AS prescriptionRequired, description, is_active AS isActive FROM medicines WHERE id = ?', [medicineId]);
    if (!rows.length) throw new AppError(404, 'Medicine not found.', 'NOT_FOUND');
    const [identifiers] = await pool.execute('SELECT id, identifier_type AS identifierType, identifier_value AS identifierValue, is_primary AS isPrimary FROM medicine_identifiers WHERE medicine_id = ? ORDER BY is_primary DESC, id', [medicineId]);
    res.json({ ...rows[0], identifiers });
  } catch (error) { next(error); }
});

async function findDuplicate(conn, body, excludeId = null) {
  const normalized = normalizeMedicine(body);
  const [rows] = await conn.execute(
    `SELECT id, name, generic_name AS genericName, brand_name AS brandName, strength,
            dosage_form AS dosageForm, manufacturer
     FROM medicines ${excludeId ? 'WHERE id <> ?' : ''} FOR UPDATE`,
    excludeId ? [excludeId] : [],
  );
  return rows.find((row) => JSON.stringify(normalizeMedicine(row)) === JSON.stringify(normalized)) || null;
}

function medicineValues(body) {
  return [body.name, body.genericName ?? null, body.brandName ?? null, body.strength ?? null,
    body.dosageForm ?? null, body.route ?? null, body.manufacturer ?? null,
    body.prescriptionRequired ?? false, body.description ?? null, body.isActive ?? true];
}

router.post('/', allowRoles('platform_admin', 'pharmacy_manager'), validate(medicineSchema), async (req, res, next) => {
  let conn; let lockName;
  try {
    const b = req.validated.body;
    if (req.user.role !== 'platform_admin' && b.isActive === false) {
      throw new AppError(403, 'Only platform administrators can set global medicine activation status.', 'MEDICINE_STATUS_ADMIN_ONLY');
    }
    conn = await pool.getConnection();
    lockName = duplicateLockName(b);
    const [locks] = await conn.execute('SELECT GET_LOCK(?, 5) AS acquired', [lockName]);
    if (Number(locks[0]?.acquired) !== 1) throw new AppError(503, 'Medicine duplicate check is busy. Please retry.', 'DUPLICATE_CHECK_BUSY');
    await conn.beginTransaction();
    const duplicate = await findDuplicate(conn, b);
    if (duplicate) throw new AppError(409, 'A medicine with the same name, generic name, brand, strength, dosage form and manufacturer already exists.', 'DUPLICATE_MEDICINE', { existing: duplicate });
    const [result] = await conn.execute(
      `INSERT INTO medicines (name, generic_name, brand_name, strength, dosage_form, route, manufacturer, prescription_required, description, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      medicineValues(b),
    );
    await writeAudit(conn, { userId: req.user.id, action: 'medicine.created', entityType: 'medicine', entityId: result.insertId, details: { name: b.name } });
    await conn.commit();
    res.status(201).json({ id: result.insertId });
  } catch (error) { if (conn) await conn.rollback().catch(() => {}); next(error); }
  finally { if (conn) { if (lockName) await conn.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {}); conn.release(); } }
});

router.put('/:medicineId', allowRoles('platform_admin', 'pharmacy_manager'), validate(medicineSchema), async (req, res, next) => {
  let conn; let lockName;
  try {
    const medicineId = id.parse(req.params.medicineId);
    const b = req.validated.body;
    conn = await pool.getConnection();
    lockName = duplicateLockName(b);
    const [locks] = await conn.execute('SELECT GET_LOCK(?, 5) AS acquired', [lockName]);
    if (Number(locks[0]?.acquired) !== 1) throw new AppError(503, 'Medicine duplicate check is busy. Please retry.', 'DUPLICATE_CHECK_BUSY');
    await conn.beginTransaction();
    const [[current]] = await conn.execute('SELECT is_active AS isActive FROM medicines WHERE id=? FOR UPDATE', [medicineId]);
    if (!current) throw new AppError(404, 'Medicine not found.', 'NOT_FOUND');
    const requestedActive = typeof b.isActive === 'boolean' ? b.isActive : Number(current.isActive) === 1;
    if (req.user.role !== 'platform_admin' && requestedActive !== (Number(current.isActive) === 1)) {
      throw new AppError(403, 'Only platform administrators can change global medicine activation status.', 'MEDICINE_STATUS_ADMIN_ONLY');
    }
    // Omitted status fields preserve the current catalogue state for every editor.
    b.isActive = req.user.role === 'platform_admin' && typeof b.isActive === 'boolean'
      ? b.isActive
      : Number(current.isActive) === 1;
    const duplicate = await findDuplicate(conn, b, medicineId);
    if (duplicate) throw new AppError(409, 'A medicine with the same name, generic name, brand, strength, dosage form and manufacturer already exists.', 'DUPLICATE_MEDICINE', { existing: duplicate });
    const [result] = await conn.execute(
      `UPDATE medicines SET name = ?, generic_name = ?, brand_name = ?, strength = ?, dosage_form = ?, route = ?, manufacturer = ?,
       prescription_required = ?, description = ?, is_active = ? WHERE id = ?`,
      [...medicineValues(b), medicineId],
    );
    if (!result.affectedRows) { const [[row]] = await conn.execute('SELECT id FROM medicines WHERE id=?', [medicineId]); if (!row) throw new AppError(404, 'Medicine not found.', 'NOT_FOUND'); }
    await writeAudit(conn, { userId: req.user.id, action: 'medicine.updated', entityType: 'medicine', entityId: medicineId, details: { name: b.name } });
    await conn.commit();
    res.json({ message: 'Medicine updated.' });
  } catch (error) { if (conn) await conn.rollback().catch(() => {}); next(error); }
  finally { if (conn) { if (lockName) await conn.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {}); conn.release(); } }
});

// Medicines are shared globally, so only platform administrators may change
// activation state for every pharmacy at once.
router.patch('/:medicineId/status', allowRoles('platform_admin'), async (req, res, next) => {
  let conn;
  try {
    const medicineId = id.parse(req.params.medicineId);
    const { isActive } = z.object({ isActive: z.boolean() }).parse(req.body);
    conn = await pool.getConnection(); await conn.beginTransaction();
    const [result] = await conn.execute('UPDATE medicines SET is_active=? WHERE id=?', [isActive, medicineId]);
    if (!result.affectedRows) { const [[row]] = await conn.execute('SELECT id FROM medicines WHERE id=?', [medicineId]); if (!row) throw new AppError(404, 'Medicine not found.', 'NOT_FOUND'); }
    await writeAudit(conn, { userId: req.user.id, action: isActive ? 'medicine.reactivated' : 'medicine.deactivated', entityType: 'medicine', entityId: medicineId });
    await conn.commit(); res.json({ message: isActive ? 'Medicine reactivated.' : 'Medicine deactivated.', isActive });
  } catch (error) { if (conn) await conn.rollback().catch(() => {}); next(error); }
  finally { conn?.release(); }
});

router.delete('/:medicineId', allowRoles('platform_admin'), async (req, res, next) => {
  let conn;
  try {
    const medicineId = id.parse(req.params.medicineId);
    conn = await pool.getConnection(); await conn.beginTransaction();
    const [[medicine]] = await conn.execute('SELECT id,name FROM medicines WHERE id=? FOR UPDATE', [medicineId]);
    if (!medicine) throw new AppError(404, 'Medicine not found.', 'NOT_FOUND');
    const [refs] = await conn.execute(
      `SELECT
       (SELECT COUNT(*) FROM medicine_identifiers WHERE medicine_id=?) AS identifiers,
       (SELECT COUNT(*) FROM medicine_batches WHERE medicine_id=?) AS batches,
       (SELECT COUNT(*) FROM scan_history WHERE medicine_id=?) AS scans,
       (SELECT COUNT(*) FROM recall_records WHERE medicine_id=?) AS recalls,
       (SELECT COUNT(*) FROM forecast_results WHERE medicine_id=?) AS forecasts`,
      [medicineId, medicineId, medicineId, medicineId, medicineId],
    );
    const references = refs[0];
    if (Object.values(references).some((count) => Number(count) > 0)) {
      throw new AppError(409, 'This medicine cannot be permanently deleted because it has identifiers, batches, inventory or historical records. Deactivate it instead.', 'MEDICINE_IN_USE', { references });
    }
    await writeAudit(conn, { userId: req.user.id, action: 'medicine.deleted', entityType: 'medicine', entityId: medicineId, details: { name: medicine.name } });
    await conn.execute('DELETE FROM medicines WHERE id=?', [medicineId]);
    await conn.commit(); res.status(204).end();
  } catch (error) { if (conn) await conn.rollback().catch(() => {}); next(error); }
  finally { conn?.release(); }
});

router.post('/:medicineId/identifiers', allowRoles('platform_admin', 'pharmacy_manager'), async (req, res, next) => {
  try {
    const medicineId = id.parse(req.params.medicineId);
    const body = z.object({ identifierType: z.enum(['barcode', 'gtin', 'national_code', 'internal_code', 'other']), identifierValue: z.string().trim().min(1).max(100), isPrimary: z.boolean().default(false) }).parse(req.body);
    const [result] = await pool.execute('INSERT INTO medicine_identifiers (medicine_id, identifier_type, identifier_value, is_primary) VALUES (?, ?, ?, ?)', [medicineId, body.identifierType, body.identifierValue, body.isPrimary]);
    res.status(201).json({ id: result.insertId });
  } catch (error) { next(error); }
});

router.post('/:medicineId/batches', allowRoles('platform_admin', 'pharmacy_manager', 'inventory_clerk'), async (req, res, next) => {
  let conn; let lockName;
  try {
    conn = await pool.getConnection();
    const medicineId = id.parse(req.params.medicineId);
    const pharmacyId = pharmacyScope(req);
    if (!pharmacyId) throw new AppError(400, 'Select a pharmacy for batch receiving.', 'PHARMACY_REQUIRED');
    const body = z.object({ supplierId: z.number().int().positive().nullable().optional(), batchNumber: z.string().trim().min(1).max(100), manufactureDate: z.string().date().nullable().optional(), expiryDate: z.string().date(), purchasePrice: z.number().nonnegative(), sellingPrice: z.number().nonnegative(), quantity: z.number().int().positive(), reorderLevel: z.number().int().nonnegative().default(0) }).parse(req.body);
    if (body.manufactureDate && body.manufactureDate > body.expiryDate) throw new AppError(400, 'Manufacture date must be on or before expiry date.', 'INVALID_BATCH_DATES');
    body.batchNumber = body.batchNumber.normalize('NFKC').trim().replace(/\s+/g, ' ');
    lockName = batchLockName(pharmacyId, medicineId, body.batchNumber);
    const [locks] = await conn.execute('SELECT GET_LOCK(?, 5) AS acquired', [lockName]);
    if (Number(locks[0]?.acquired) !== 1) throw new AppError(503, 'Batch duplicate check is busy. Please retry.', 'BATCH_CHECK_BUSY');
    await conn.beginTransaction();
    const [existing] = await conn.execute('SELECT id,batch_number AS batchNumber FROM medicine_batches WHERE pharmacy_id=? AND medicine_id=? FOR UPDATE', [pharmacyId, medicineId]);
    if (existing.some((row) => normalizeBatchNumber(row.batchNumber) === normalizeBatchNumber(body.batchNumber))) {
      throw new AppError(409, 'This medicine already has that batch number at the selected pharmacy.', 'DUPLICATE_BATCH');
    }
    const [batches] = await conn.execute(
      'INSERT INTO medicine_batches (pharmacy_id, medicine_id, supplier_id, batch_number, manufacture_date, expiry_date, purchase_price, selling_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [pharmacyId, medicineId, body.supplierId ?? null, body.batchNumber, body.manufactureDate ?? null, body.expiryDate, body.purchasePrice, body.sellingPrice],
    );
    await conn.execute('INSERT INTO inventory (pharmacy_id, batch_id, quantity_on_hand, reorder_level) VALUES (?, ?, ?, ?)', [pharmacyId, batches.insertId, body.quantity, body.reorderLevel]);
    await conn.execute('INSERT INTO stock_history (pharmacy_id, batch_id, user_id, movement_type, quantity_delta, quantity_after, reason) VALUES (?, ?, ?, \'received\', ?, ?, \'Initial batch receipt\')', [pharmacyId, batches.insertId, req.user.id, body.quantity, body.quantity]);
    await writeAudit(conn, { pharmacyId, userId: req.user.id, action: 'batch.received', entityType: 'medicine_batch', entityId: batches.insertId, details: { medicineId, batchNumber: body.batchNumber, quantity: body.quantity } });
    await conn.commit();
    res.status(201).json({ id: batches.insertId });
  } catch (error) { if (conn) await conn.rollback().catch(() => {}); next(error.code === 'ER_DUP_ENTRY' ? new AppError(409, 'This medicine already has that batch number at the selected pharmacy.', 'DUPLICATE_BATCH') : error); }
  finally { if (conn) { if (lockName) await conn.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {}); conn.release(); } }
});

router.put('/batches/:batchId', allowRoles('platform_admin', 'pharmacy_manager'), async (req, res, next) => {
  let conn; let lockName;
  try {
    const batchId = id.parse(req.params.batchId);
    const body = z.object({ batchNumber: z.string().trim().min(1).max(100), manufactureDate: z.string().date().nullable(), expiryDate: z.string().date(), purchasePrice: z.number().nonnegative(), sellingPrice: z.number().nonnegative() }).parse(req.body);
    body.batchNumber = body.batchNumber.normalize('NFKC').trim().replace(/\s+/g, ' ');
    if (body.manufactureDate && body.manufactureDate > body.expiryDate) throw new AppError(400, 'Manufacture date must be on or before expiry date.', 'INVALID_BATCH_DATES');
    const [[identity]] = await pool.execute('SELECT pharmacy_id AS pharmacyId,medicine_id AS medicineId FROM medicine_batches WHERE id=?', [batchId]);
    if (!identity) throw new AppError(404, 'Batch not found.', 'NOT_FOUND');
    lockName = batchLockName(identity.pharmacyId, identity.medicineId, body.batchNumber);
    conn = await pool.getConnection();
    const [locks] = await conn.execute('SELECT GET_LOCK(?, 5) AS acquired', [lockName]);
    if (Number(locks[0]?.acquired) !== 1) throw new AppError(503, 'Batch duplicate check is busy. Please retry.', 'BATCH_CHECK_BUSY');
    await conn.beginTransaction();
    const [[batch]] = await conn.execute('SELECT id,pharmacy_id AS pharmacyId,medicine_id AS medicineId,batch_number AS batchNumber,manufacture_date AS manufactureDate,expiry_date AS expiryDate,purchase_price AS purchasePrice,selling_price AS sellingPrice FROM medicine_batches WHERE id=? FOR UPDATE', [batchId]);
    if (!batch) throw new AppError(404, 'Batch not found.', 'NOT_FOUND');
    const pharmacyScopeId = pharmacyScope(req);
    if (pharmacyScopeId && Number(pharmacyScopeId) !== Number(batch.pharmacyId)) throw new AppError(404, 'Batch not found.', 'NOT_FOUND');
    const [inventory] = await conn.execute('SELECT quantity_on_hand AS quantity FROM inventory WHERE batch_id=? AND pharmacy_id=? FOR UPDATE', [batchId, batch.pharmacyId]);
    const [history] = await conn.execute('SELECT movement_type AS movementType,quantity_delta AS quantityDelta FROM stock_history WHERE batch_id=? AND pharmacy_id=? FOR UPDATE', [batchId, batch.pharmacyId]);
    const [[refs]] = await conn.execute(
      `SELECT
       (SELECT COUNT(*) FROM sale_items WHERE batch_id=? AND pharmacy_id=?) AS sales,
       (SELECT COUNT(*) FROM stock_transfers WHERE batch_id=? AND source_pharmacy_id=?) AS transfers,
       (SELECT COUNT(*) FROM recall_records WHERE batch_id=? AND pharmacy_id=?) AS recalls,
       (SELECT COUNT(*) FROM storage_logs WHERE batch_id=? AND pharmacy_id=?) AS storageLogs,
       (SELECT COUNT(*) FROM inventory_reconciliation_items WHERE batch_id=?) AS reconciliations`,
      [batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId],
    );
    const received = history.filter((row) => row.movementType === 'received').reduce((sum, row) => sum + Number(row.quantityDelta), 0);
    const current = Number(inventory[0]?.quantity ?? 0);
    if (Object.values(refs).some((count) => Number(count) > 0) || history.some((row) => row.movementType !== 'received') || current !== received) {
      throw new AppError(409, 'Batch details cannot be changed after stock has moved or the batch has been used in a transaction. Historical batch data is protected.', 'BATCH_HISTORY_LOCKED');
    }
    const [duplicates] = await conn.execute('SELECT id,batch_number AS batchNumber FROM medicine_batches WHERE pharmacy_id=? AND medicine_id=? AND id<>? FOR UPDATE', [batch.pharmacyId,batch.medicineId,batchId]);
    if (duplicates.some((row) => normalizeBatchNumber(row.batchNumber) === normalizeBatchNumber(body.batchNumber))) throw new AppError(409, 'Another batch at this pharmacy already uses that batch number.', 'DUPLICATE_BATCH');
    await conn.execute('UPDATE medicine_batches SET batch_number=?,manufacture_date=?,expiry_date=?,purchase_price=?,selling_price=? WHERE id=?', [body.batchNumber,body.manufactureDate,body.expiryDate,body.purchasePrice,body.sellingPrice,batchId]);
    await writeAudit(conn, { pharmacyId: batch.pharmacyId, userId: req.user.id, action: 'batch.corrected', entityType: 'medicine_batch', entityId: batchId, details: {
      before: { batchNumber: batch.batchNumber, manufactureDate: batch.manufactureDate, expiryDate: batch.expiryDate, purchasePrice: batch.purchasePrice, sellingPrice: batch.sellingPrice },
      after: body,
    } });
    await conn.commit(); res.json({ message: 'Batch details corrected.' });
  } catch (error) { if (conn) await conn.rollback().catch(() => {}); next(error.code === 'ER_DUP_ENTRY' ? new AppError(409, 'Another batch at this pharmacy already uses that batch number.', 'DUPLICATE_BATCH') : error); }
  finally { if (conn) { if (lockName) await conn.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {}); conn.release(); } }
});

router.delete('/batches/:batchId', allowRoles('platform_admin'), async (req, res, next) => {
  let conn;
  try {
    const batchId = id.parse(req.params.batchId);
    conn = await pool.getConnection(); await conn.beginTransaction();
    const [[batch]] = await conn.execute('SELECT id,pharmacy_id AS pharmacyId,medicine_id AS medicineId,batch_number AS batchNumber FROM medicine_batches WHERE id=? FOR UPDATE', [batchId]);
    if (!batch) throw new AppError(404, 'Batch not found.', 'NOT_FOUND');
    const [inventory] = await conn.execute('SELECT id,quantity_on_hand AS quantity FROM inventory WHERE batch_id=? AND pharmacy_id=? FOR UPDATE', [batchId,batch.pharmacyId]);
    const [[refs]] = await conn.execute(
      `SELECT
       (SELECT COUNT(*) FROM stock_history WHERE batch_id=? AND pharmacy_id=?) AS movements,
       (SELECT COUNT(*) FROM sale_items WHERE batch_id=? AND pharmacy_id=?) AS sales,
       (SELECT COUNT(*) FROM stock_transfers WHERE batch_id=? AND source_pharmacy_id=?) AS transfers,
       (SELECT COUNT(*) FROM recall_records WHERE batch_id=? AND pharmacy_id=?) AS recalls,
       (SELECT COUNT(*) FROM storage_logs WHERE batch_id=? AND pharmacy_id=?) AS storageLogs,
       (SELECT COUNT(*) FROM expiry_alerts WHERE batch_id=? AND pharmacy_id=?) AS expiryAlerts,
       (SELECT COUNT(*) FROM inventory_reconciliation_items WHERE batch_id=?) AS reconciliations`,
      [batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId,batch.pharmacyId,batchId],
    );
    if (inventory.some((row) => Number(row.quantity) !== 0) || Object.values(refs).some((count) => Number(count) > 0)) {
      throw new AppError(409, 'This batch cannot be deleted because it has stock or dependent transaction history.', 'BATCH_IN_USE');
    }
    if (inventory.length) await conn.execute('DELETE FROM inventory WHERE id=? AND quantity_on_hand=0', [inventory[0].id]);
    await writeAudit(conn, { pharmacyId: batch.pharmacyId, userId: req.user.id, action: 'batch.deleted', entityType: 'medicine_batch', entityId: batchId, details: { medicineId: batch.medicineId, batchNumber: batch.batchNumber } });
    await conn.execute('DELETE FROM medicine_batches WHERE id=?', [batchId]);
    await conn.commit(); res.status(204).end();
  } catch (error) { if (conn) await conn.rollback().catch(() => {}); next(error); }
  finally { conn?.release(); }
});

module.exports = router;
