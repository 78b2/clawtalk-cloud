import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TenantContext } from '../common/tenant-context/tenant-context.js';
import { TenantContextModule } from '../common/tenant-context/tenant-context.module.js';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from './prisma.service.js';

/** Global: every module can inject `PrismaService` without importing this one. Needs ConfigModule (global). */
@Global()
@Module({
  imports: [TenantContextModule],
  providers: [
    {
      provide: PrismaService,
      inject: [ConfigService, TenantContext],
      useFactory: (config: ConfigService<Env, true>, tenantContext: TenantContext) =>
        new PrismaService({ connectionString: config.get('DATABASE_URL', { infer: true }), max: 10 }, tenantContext),
    },
  ],
  exports: [PrismaService],
})
export class DatabaseModule {}
