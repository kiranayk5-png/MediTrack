import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCancellationRequest, calculateDiscrepancy, canCancelReconciliation, canReviewReconciliation } from './reconciliation.js';

test('calculates positive, negative, zero, and uncounted discrepancies', () => {
  assert.equal(calculateDiscrepancy(12, 9), 3);
  assert.equal(calculateDiscrepancy(4, 9), -5);
  assert.equal(calculateDiscrepancy(9, 9), 0);
  assert.equal(calculateDiscrepancy(null, 9), null);
});

test('review action requires a manager role, submitted state, and a different reviewer', () => {
  const submittedByClerk = { status: 'submitted', createdBy: 12 };
  assert.equal(canReviewReconciliation({ id: 19, role: 'pharmacy_manager' }, submittedByClerk), true);
  assert.equal(canReviewReconciliation({ id: 12, role: 'pharmacy_manager' }, submittedByClerk), false);
  assert.equal(canReviewReconciliation({ id: 19, role: 'pharmacist' }, submittedByClerk), false);
  assert.equal(canReviewReconciliation({ id: 19, role: 'platform_admin' }, submittedByClerk), true);
  assert.equal(canReviewReconciliation({ id: 19, role: 'pharmacy_manager' }, { ...submittedByClerk, status: 'draft' }), false);
});

test('request owner can cancel only draft or pending reconciliation sessions', () => {
  assert.equal(canCancelReconciliation({ id: 12 }, { status: 'draft', createdBy: 12 }), true);
  assert.equal(canCancelReconciliation({ id: 12 }, { status: 'submitted', createdBy: 12 }), true);
  for (const status of ['approved', 'rejected', 'stale', 'cancelled']) {
    assert.equal(canCancelReconciliation({ id: 12 }, { status, createdBy: 12 }), false);
  }
  assert.equal(canCancelReconciliation({ id: 13 }, { status: 'submitted', createdBy: 12 }), false);
});

test('cancellation uses the authenticated API POST endpoint with the selected session ID', () => {
  assert.deepEqual(buildCancellationRequest(34), {
    path: '/reconciliations/34/cancel',
    options: { method: 'POST', body: '{}' },
  });
});
