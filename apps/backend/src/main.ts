import './config/load-env';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './app.configuration';
import { AllocationJobProcessor } from './allocation/job/allocation-job-processor';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureApp(app);
  app.enableShutdownHooks();

  await app.listen(process.env.PORT ?? 3001);
  app.get(AllocationJobProcessor).start();
}

void bootstrap();
