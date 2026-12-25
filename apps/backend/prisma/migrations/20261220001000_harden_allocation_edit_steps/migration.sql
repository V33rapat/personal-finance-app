BEGIN;
ALTER TABLE allocation_edit_job_steps
  ADD CONSTRAINT allocation_edit_steps_target_pair_check
    CHECK ((target_source_id IS NULL) = (target_amount IS NULL)),
  ADD CONSTRAINT allocation_edit_steps_result_check
    CHECK ((after_transfer_id IS NOT NULL) =
           (state IN ('completed', 'reversed') AND target_source_id IS NOT NULL)),
  ADD CONSTRAINT allocation_edit_steps_distinct_transfers_check
    CHECK (before_transfer_id IS NULL OR after_transfer_id IS NULL OR
           before_transfer_id <> after_transfer_id);
COMMIT;
