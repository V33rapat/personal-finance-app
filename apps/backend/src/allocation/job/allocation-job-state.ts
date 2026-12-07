export type AllocationJobState =
  | 'queued'
  | 'running'
  | 'failed'
  | 'completed'
  | 'cancelled_remaining'
  | 'reversal_failed'
  | 'reversing'
  | 'reversed';

export type AllocationJobCommand =
  | 'resume'
  | 'cancel_remaining'
  | 'reverse_all';

export function canRequestJobCommand(
  state: AllocationJobState,
  command: AllocationJobCommand,
): boolean {
  switch (command) {
    case 'resume':
      return state === 'failed';
    case 'cancel_remaining':
      return state === 'queued' || state === 'running' || state === 'failed';
    case 'reverse_all':
      return state !== 'reversed' && state !== 'reversing';
  }
}
