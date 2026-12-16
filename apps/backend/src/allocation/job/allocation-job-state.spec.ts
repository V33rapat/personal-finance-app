import { canRequestJobCommand } from './allocation-job-state';

describe('allocation job commands', () => {
  it('only resumes failed work', () => {
    expect(canRequestJobCommand('failed', 'resume')).toBe(true);
    expect(canRequestJobCommand('completed', 'resume')).toBe(false);
    expect(canRequestJobCommand('reversal_failed', 'resume')).toBe(false);
  });

  it('allows reversal after completion or cancelling remaining work', () => {
    expect(canRequestJobCommand('completed', 'reverse_all')).toBe(true);
    expect(canRequestJobCommand('cancelled_remaining', 'reverse_all')).toBe(
      true,
    );
    expect(canRequestJobCommand('reversal_failed', 'reverse_all')).toBe(true);
    expect(canRequestJobCommand('reversed', 'reverse_all')).toBe(false);
  });
});
