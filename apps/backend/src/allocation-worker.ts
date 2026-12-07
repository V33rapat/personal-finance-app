import './config/load-env';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { setTimeout as delay } from 'node:timers/promises';
import { AppModule } from './app.module';
import { AllocationJobService } from './allocation/job/allocation-job.service';

async function run() {
  const app = await NestFactory.createApplicationContext(AppModule);
  const jobs = app.get(AllocationJobService);
  const logger = new Logger('AllocationWorker');
  let stop = false;
  const stopWorker = () => {
    stop = true;
  };
  process.once('SIGTERM', stopWorker);
  process.once('SIGINT', stopWorker);
  try {
    while (!stop) {
      try {
        if (!(await jobs.processNext())) await delay(1000);
      } catch {
        logger.warn('Allocation queue unavailable; polling again');
        await delay(3000);
      }
    }
  } finally {
    await app.close();
  }
}

void run().catch(() => {
  process.exitCode = 1;
});
