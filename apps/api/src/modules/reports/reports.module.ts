import { Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox.module.js';
import { ReportsController } from './reports.controller.js';
import { ReportsService } from './reports.service.js';

/** Historical reports on ClickHouse (spec 26, task 7.8). The ClickHouse client comes from OutboxModule. */
@Module({
  imports: [OutboxModule],
  controllers: [ReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}
