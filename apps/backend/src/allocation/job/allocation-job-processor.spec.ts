import { AllocationJobProcessor } from './allocation-job-processor';
import { AllocationJobService } from './allocation-job.service';

describe('AllocationJobProcessor', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('polls once when started twice and stops scheduling after shutdown', async () => {
    const processNext = jest.fn().mockResolvedValue(false);
    const processor = new AllocationJobProcessor({
      processNext,
    } as unknown as AllocationJobService);
    processor.start();
    processor.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(processNext).toHaveBeenCalledTimes(1);
    await processor.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(5000);
    expect(processNext).toHaveBeenCalledTimes(1);
  });

  it('retries after an unexpected failure', async () => {
    const processNext = jest
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(false);
    const processor = new AllocationJobProcessor({
      processNext,
    } as unknown as AllocationJobService);
    processor.start();
    await jest.advanceTimersByTimeAsync(3000);
    expect(processNext).toHaveBeenCalledTimes(2);
    await processor.onModuleDestroy();
  });
});
