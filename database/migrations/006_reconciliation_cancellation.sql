-- Add requester cancellation metadata for draft and pending reconciliation requests.
-- Additive, non-destructive migration. Review and apply manually; the app never migrates.
ALTER TABLE inventory_reconciliation_sessions
    MODIFY status ENUM('draft', 'submitted', 'approved', 'rejected', 'stale', 'cancelled') NOT NULL DEFAULT 'draft',
    ADD COLUMN cancelled_by BIGINT UNSIGNED NULL AFTER reviewed_at,
    ADD COLUMN cancelled_at TIMESTAMP NULL AFTER cancelled_by,
    ADD KEY idx_reconciliation_cancelled_by (cancelled_by),
    ADD CONSTRAINT fk_reconciliation_cancelled_by FOREIGN KEY (cancelled_by) REFERENCES users (id)
        ON UPDATE CASCADE ON DELETE SET NULL;
