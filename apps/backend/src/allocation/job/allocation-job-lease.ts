import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';

interface AllocationJobLease {
  id: string;
  lease_token: string;
  state: 'running' | 'reversing';
  user_id: string;
}

export async function claimAllocationJob(
  db: Pick<PrismaClient, '$queryRaw'>,
  edit = false,
): Promise<AllocationJobLease | null> {
  const token = randomUUID();
  const table = edit
    ? Prisma.sql`allocation_edit_jobs`
    : Prisma.sql`allocation_jobs`;
  const [job] = await db.$queryRaw<AllocationJobLease[]>`
    WITH candidate AS (
      SELECT id FROM ${table}
      WHERE state = 'queued'
         OR (state = 'running' AND lease_expires_at <= CURRENT_TIMESTAMP)
         OR (state = 'reversing' AND (lease_expires_at IS NULL OR lease_expires_at <= CURRENT_TIMESTAMP))
      ORDER BY created_at, id
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${table} j
    SET state = CASE WHEN j.state = 'reversing' THEN j.state ELSE 'running'::allocation_job_state END,
        lease_token = ${token}::uuid,
        lease_expires_at = CURRENT_TIMESTAMP + INTERVAL '30 seconds',
        updated_at = CURRENT_TIMESTAMP
    FROM candidate c
    WHERE j.id = c.id
    RETURNING j.id, j.lease_token, j.state, j.user_id
  `;
  return job ?? null;
}
