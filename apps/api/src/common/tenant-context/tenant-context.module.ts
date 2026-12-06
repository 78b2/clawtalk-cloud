import { Global, Module } from '@nestjs/common';
import { TenantContext } from './tenant-context.js';

/** Global module providing the request-scoped TenantContext ALS holder (spec 21 D18). */
@Global()
@Module({
  providers: [TenantContext],
  exports: [TenantContext],
})
export class TenantContextModule {}
