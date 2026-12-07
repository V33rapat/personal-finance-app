import { requireLocalAllocationTestDatabase } from './local-test-database';

describe('allocation benchmark database guard', () => {
  it.each([
    undefined,
    '',
    'invalid',
    'postgresql://example.com/walpaca_allocation_test',
    'postgresql://localhost/personal_finance',
    'postgresql://localhost/walpaca_allocation_test?host=example.com',
    'postgresql://localhost/walpaca_allocation_test?hostaddr=192.0.2.1',
    'https://localhost/walpaca_allocation_test',
  ])('rejects unsafe database target %#', (url) => {
    expect(() => requireLocalAllocationTestDatabase(url)).toThrow();
  });

  it('accepts the dedicated local database', () => {
    const url = 'postgresql://localhost:5432/walpaca_allocation_test';
    expect(requireLocalAllocationTestDatabase(url)).toBe(url);
  });
});
