import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { AllocationJobService } from './allocation-job.service';
import { AllocationEditJobService } from './allocation-edit-job.service';

@Injectable()
export class AllocationJobProcessor implements OnModuleDestroy {
  private readonly logger = new Logger(AllocationJobProcessor.name);
  private stopping = false;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private active?: Promise<void>;

  constructor(
    private readonly jobs: AllocationJobService,
    private readonly edits?: AllocationEditJobService,
  ) {}

  start() {
    if (this.running || this.stopping) return;
    this.running = true;
    this.schedule(0);
  }

  private schedule(ms: number) {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.active = this.poll();
    }, ms);
  }

  private async poll() {
    try {
      const processed = await this.jobs.processNext();
      const edited = await this.edits?.processNext();
      this.schedule(processed || edited ? 0 : 1000);
    } catch {
      this.logger.warn('Allocation queue unavailable; polling again');
      this.schedule(3000);
    }
  }

  async onModuleDestroy() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.active;
  }
}
