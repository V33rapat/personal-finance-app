BEGIN;
ALTER TABLE allocation_job_destinations ADD COLUMN source_wallet_id uuid REFERENCES wallets(id);
ALTER TABLE allocation_jobs DROP CONSTRAINT allocation_jobs_amount_check;
ALTER TABLE allocation_jobs ADD CONSTRAINT allocation_jobs_amount_check CHECK (amount > 0 OR (amount = 0 AND state IN ('reversing', 'reversed', 'reversal_failed')));
CREATE TABLE allocation_edit_jobs (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  allocation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  idempotency_key varchar(128) NOT NULL,
  request_hash char(64) NOT NULL,
  state allocation_job_state NOT NULL DEFAULT 'queued',
  lease_token uuid,
  lease_expires_at timestamptz(6),
  failure_code text,
  before_snapshot jsonb NOT NULL,
  target_snapshot jsonb NOT NULL,
  wallet_ids uuid[] NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT allocation_edit_jobs_allocation_id_user_id_fkey FOREIGN KEY (allocation_id, user_id) REFERENCES money_allocations(id,user_id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX allocation_edit_jobs_user_id_idempotency_key_key ON allocation_edit_jobs(user_id,idempotency_key);
CREATE INDEX allocation_edit_jobs_allocation_id_state_idx ON allocation_edit_jobs(allocation_id,state);
CREATE INDEX allocation_edit_jobs_state_lease_expires_at_created_at_idx ON allocation_edit_jobs(state,lease_expires_at,created_at);
CREATE UNIQUE INDEX allocation_edit_jobs_one_active ON allocation_edit_jobs(allocation_id)
WHERE state IN ('queued','running','failed','reversing','reversal_failed');
CREATE TABLE allocation_edit_job_steps (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  job_id uuid NOT NULL REFERENCES allocation_edit_jobs(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 20),
  wallet_id uuid NOT NULL REFERENCES wallets(id),
  before_transfer_id uuid REFERENCES transfers(id),
  after_transfer_id uuid REFERENCES transfers(id),
  target_source_id uuid REFERENCES wallets(id),
  target_amount numeric(20,2),
  state allocation_job_item_state NOT NULL DEFAULT 'pending',
  CHECK ((target_source_id IS NULL AND target_amount IS NULL) OR (target_source_id IS NOT NULL AND target_amount > 0 AND target_source_id <> wallet_id)),
  CHECK (before_transfer_id IS NOT NULL OR target_source_id IS NOT NULL)
);
CREATE UNIQUE INDEX allocation_edit_job_steps_job_id_position_key ON allocation_edit_job_steps(job_id,position);
CREATE UNIQUE INDEX allocation_edit_job_steps_job_id_wallet_id_key ON allocation_edit_job_steps(job_id,wallet_id);
ALTER TABLE allocation_edit_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE allocation_edit_job_steps ENABLE ROW LEVEL SECURITY;
COMMIT;
