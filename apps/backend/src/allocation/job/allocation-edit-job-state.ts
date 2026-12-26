export type AllocationEditJobState =
  | 'queued'
  | 'running'
  | 'failed'
  | 'completed'
  | 'cancelled_remaining'
  | 'reversing'
  | 'reversal_failed'
  | 'reversed';

export type AllocationEditCommand =
  | 'resume'
  | 'cancel_remaining'
  | 'reverse_all';

export const activeEditStates = [
  'queued',
  'running',
  'failed',
  'reversing',
  'reversal_failed',
] as const;

export function canRequestEditCommand(
  state: AllocationEditJobState,
  command: AllocationEditCommand,
): boolean {
  switch (command) {
    case 'resume':
      return state === 'failed';
    case 'cancel_remaining':
      return state === 'queued' || state === 'running' || state === 'failed';
    case 'reverse_all':
      return (
        state === 'queued' ||
        state === 'running' ||
        state === 'failed' ||
        state === 'reversal_failed'
      );
  }
}
