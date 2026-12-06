import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { AgentReportResponse, PeakHoursReportResponse, VolumeReportResponse } from '@azidtalk/shared-types';
import type { TenantId } from '../../database/tenant-id.js';
import { ClickHouseClient } from '../outbox/clickhouse.js';
import { AGENTS_SQL, agentRowSchema, buildVolumeSql, peakHourRowSchema, PEAK_HOURS_SQL, volumeRowSchema } from './report-sql.js';
import { enumerateBuckets, rangeEndExclusiveParam, rangeStartParam, type ReportGranularity } from './report-range.js';

interface Range {
  from: string;
  to: string;
}

/** Historical reports from ClickHouse, always scoped to one tenant (spec 26, task 7.8). */
@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(@Inject(ClickHouseClient) private readonly client: ClickHouseClient | null) {}

  async volume(tenantId: TenantId, granularity: ReportGranularity, range: Range): Promise<VolumeReportResponse> {
    const rows = await this.run(buildVolumeSql(granularity), tenantId, range, (r) => volumeRowSchema.parse(r));
    const byBucket = new Map(rows.map((r) => [r.bucket, r]));
    // Zero-filled: every bucket in the range is present, so a quiet day shows as 0, not as a gap.
    const buckets = enumerateBuckets(granularity, range.from, range.to).map((bucket) => {
      const row = byBucket.get(bucket);
      const calls = row?.calls ?? 0;
      const answered = row?.answered ?? 0;
      return { bucket, calls, answered, unanswered: calls - answered, talkSec: row?.talk_sec ?? 0 };
    });
    return { granularity, from: range.from, to: range.to, timezone: 'UTC', buckets };
  }

  async agents(tenantId: TenantId, range: Range): Promise<AgentReportResponse> {
    const rows = await this.run(AGENTS_SQL, tenantId, range, (r) => agentRowSchema.parse(r));
    return {
      from: range.from,
      to: range.to,
      timezone: 'UTC',
      agents: rows.map((r) => ({ userId: r.user_id, legs: r.legs, answered: r.answered, talkSec: r.talk_sec })),
    };
  }

  async peakHours(tenantId: TenantId, range: Range): Promise<PeakHoursReportResponse> {
    const rows = await this.run(PEAK_HOURS_SQL, tenantId, range, (r) => peakHourRowSchema.parse(r));
    const byHour = new Map(rows.map((r) => [r.hour, r]));
    // Always 24 entries, so a chart never has holes.
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      calls: byHour.get(hour)?.calls ?? 0,
      answered: byHour.get(hour)?.answered ?? 0,
    }));
    return { from: range.from, to: range.to, timezone: 'UTC', hours };
  }

  /**
   * Runs one query with the tenant and the range bound as parameters. Any failure (ClickHouse down, timeout, a bad
   * answer) becomes 503 `unavailable`. The cause is logged without credentials and never sent to the client.
   */
  private async run<T>(sql: string, tenantId: TenantId, range: Range, parse: (row: unknown) => T): Promise<T[]> {
    if (!this.client) throw new ServiceUnavailableException({ error: 'unavailable' });
    try {
      await this.client.ensureSchema();
      return await this.client.queryJsonEachRow(
        sql,
        { tenant_id: tenantId, from: rangeStartParam(range.from), to: rangeEndExclusiveParam(range.to) },
        parse,
      );
    } catch (err) {
      this.logger.warn(`Analytics query failed: ${err instanceof Error ? err.message : String(err)}`);
      throw new ServiceUnavailableException({ error: 'unavailable' });
    }
  }
}
