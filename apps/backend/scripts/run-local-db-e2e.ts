import { spawnSync } from 'node:child_process';
import { requireLocalAllocationTestDatabase } from '../src/prisma/local-test-database';

const database = requireLocalAllocationTestDatabase(
  process.env.ALLOCATION_TEST_DATABASE_URL,
);
const result = spawnSync(
  process.execPath,
  [
    require.resolve('jest/bin/jest'),
    '--config',
    './test/jest-e2e.json',
    '--runInBand',
    '--detectOpenHandles',
    'app.e2e-spec.ts',
    'resource-authorization.e2e-spec.ts',
    'spending-budget.e2e-spec.ts',
    'release-announcement.e2e-spec.ts',
    'financial-workflows.e2e-spec.ts',
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: database,
      DIRECT_URL: database,
      JWT_SECRET: 'walpaca-local-e2e-only',
    },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
