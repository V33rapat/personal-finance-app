import {
  AllocationEditCommand,
  AllocationEditJobState,
  canRequestEditCommand,
} from './allocation-edit-job-state';

describe('allocation edit job commands', () => {
  const states: AllocationEditJobState[] = [
    'queued',
    'running',
    'failed',
    'completed',
    'cancelled_remaining',
    'reversing',
    'reversal_failed',
    'reversed',
  ];
  const allowed: Record<AllocationEditCommand, AllocationEditJobState[]> = {
    resume: ['failed'],
    cancel_remaining: ['queued', 'running', 'failed'],
    reverse_all: ['queued', 'running', 'failed', 'reversal_failed'],
  };

  it.each(Object.keys(allowed) as AllocationEditCommand[])(
    'allows %s only in the expected states',
    (command) => {
      for (const state of states) {
        expect(canRequestEditCommand(state, command)).toBe(
          allowed[command].includes(state),
        );
      }
    },
  );
});
