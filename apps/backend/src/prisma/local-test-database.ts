export function requireLocalAllocationTestDatabase(
  value: string | undefined,
): string {
  if (!value) throw new Error('ALLOCATION_TEST_DATABASE_URL is required');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid allocation test database URL');
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/walpaca_allocation_test' ||
    url.searchParams.has('host') ||
    url.searchParams.has('hostaddr')
  ) {
    throw new Error(
      'Allocation benchmark requires the dedicated local test database',
    );
  }
  return value;
}
