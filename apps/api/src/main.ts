import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { EnvValidationError, validateEnv } from './config/env.schema.js';

const logger = new Logger('Bootstrap');

/** Strips `user:password@` from any URL in a message, so a refusal never echoes a credential. */
function redact(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@');
}

function fail(err: unknown): never {
  const message = err instanceof EnvValidationError ? err.message : redact(err instanceof Error ? err.message : String(err));
  logger.error(message.startsWith('Refusing to start') ? message : `Refusing to start: ${message}`);
  process.exit(1);
}

async function bootstrap(): Promise<void> {
  // Fail fast, naming keys only, before anything else is loaded (spec 19 §6).
  const env = validateEnv(process.env);

  // Imported after validation: ConfigModule.forRoot() runs when app.module is evaluated.
  const { AppModule } = await import('./app.module.js');
  const { configureApp } = await import('./common/http/configure-app.js');
  const { PrismaService } = await import('./database/prisma.service.js');
  const { assertSafeDatabaseRole } = await import('./database/db-role-check.js');
  const { RedactingLogger } = await import('./common/observability/log-redaction.js');

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { abortOnError: false, logger: new RedactingLogger(), rawBody: true });
  app.enableShutdownHooks();
  configureApp(app, env);

  // Runs PrismaService's own boot checks (onModuleInit), then re-asserts the role before accepting traffic.
  await app.init();
  await assertSafeDatabaseRole(app.get(PrismaService));

  await app.listen(env.PORT);
  logger.log(`Listening on port ${env.PORT}`);
}

bootstrap().catch(fail);
