CREATE TYPE "allocation_job_state" AS ENUM (
    'queued', 'running', 'failed', 'completed',
    'cancelled_remaining', 'reversal_failed', 'reversed'
);
CREATE TYPE "allocation_job_item_state" AS ENUM (
    'pending', 'completed', 'cancelled', 'reversed'
);

CREATE TABLE "allocation_jobs" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "user_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "source_wallet_id" UUID NOT NULL,
    "amount" DECIMAL(20,2) NOT NULL,
    "allocation_date" DATE NOT NULL,
    "note" TEXT,
    "state" "allocation_job_state" NOT NULL DEFAULT 'queued',
    "lease_token" UUID,
    "lease_expires_at" TIMESTAMPTZ(6),
    "failure_code" VARCHAR(80),
    "remaining_cancelled_at" TIMESTAMPTZ(6),
    "reversed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "allocation_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "allocation_jobs_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "allocation_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "allocation_jobs_source_wallet_id_fkey" FOREIGN KEY ("source_wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "allocation_job_destinations" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "job_id" UUID NOT NULL,
    "wallet_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "amount" DECIMAL(20,2) NOT NULL,
    "state" "allocation_job_item_state" NOT NULL DEFAULT 'pending',
    "transfer_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "allocation_job_destinations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "allocation_job_destinations_amount_check" CHECK ("amount" > 0),
    CONSTRAINT "allocation_job_destinations_position_check" CHECK ("position" BETWEEN 1 AND 10),
    CONSTRAINT "allocation_job_destinations_transfer_check" CHECK (
        ("transfer_id" IS NOT NULL) = ("state" IN ('completed', 'reversed'))
    ),
    CONSTRAINT "allocation_job_destinations_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "allocation_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "allocation_job_destinations_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "allocation_job_destinations_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "transfers"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "allocation_jobs_user_id_idempotency_key_key" ON "allocation_jobs"("user_id", "idempotency_key");
CREATE INDEX "allocation_jobs_state_lease_expires_at_created_at_idx" ON "allocation_jobs"("state", "lease_expires_at", "created_at");
CREATE UNIQUE INDEX "allocation_job_destinations_transfer_id_key" ON "allocation_job_destinations"("transfer_id");
CREATE UNIQUE INDEX "allocation_job_destinations_job_id_position_key" ON "allocation_job_destinations"("job_id", "position");
CREATE UNIQUE INDEX "allocation_job_destinations_job_id_wallet_id_key" ON "allocation_job_destinations"("job_id", "wallet_id");
CREATE INDEX "allocation_job_destinations_wallet_id_idx" ON "allocation_job_destinations"("wallet_id");

ALTER TABLE "allocation_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "allocation_job_destinations" ENABLE ROW LEVEL SECURITY;
