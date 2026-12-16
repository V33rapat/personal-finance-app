BEGIN;
LOCK TABLE allocation_jobs, allocation_job_destinations, money_allocations, transfers IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE allocation_jobs ADD COLUMN allocation_id uuid;
ALTER TABLE money_allocations ADD CONSTRAINT money_allocations_id_user_id_key UNIQUE (id, user_id);
ALTER TABLE allocation_jobs ADD CONSTRAINT allocation_jobs_allocation_id_key UNIQUE (allocation_id);
ALTER TABLE allocation_jobs ADD CONSTRAINT allocation_jobs_allocation_id_user_id_key UNIQUE (allocation_id, user_id);
ALTER TABLE allocation_jobs ADD CONSTRAINT allocation_jobs_allocation_id_user_id_fkey
  FOREIGN KEY (allocation_id, user_id) REFERENCES money_allocations(id, user_id) ON DELETE RESTRICT ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM allocation_job_destinations d JOIN allocation_jobs j ON j.id = d.job_id
    JOIN transfers t ON t.id = d.transfer_id
    WHERE t.allocation_id IS NOT NULL OR t.from_wallet_id <> j.source_wallet_id
      OR t.to_wallet_id <> d.wallet_id OR t.amount <> d.amount
      OR (t.deleted_at IS NULL) <> (d.state = 'completed')
  ) THEN RAISE EXCEPTION 'Allocation job transfer history does not match'; END IF;
END $$;

INSERT INTO money_allocations (id, user_id, source_wallet_id, amount, allocation_date, note, created_at, updated_at, deleted_at)
SELECT id, user_id, source_wallet_id, amount, allocation_date, note, created_at, updated_at, reversed_at
FROM allocation_jobs WHERE allocation_id IS NULL;

UPDATE transfers t SET allocation_id = d.job_id
FROM allocation_job_destinations d WHERE d.transfer_id = t.id;

UPDATE allocation_jobs SET allocation_id = id WHERE allocation_id IS NULL;
COMMIT;
