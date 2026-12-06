import { Controller, Get, HttpStatus, Inject, Optional, Res } from '@nestjs/common';
import type { HealthResponse } from '@azidtalk/shared-types';
import type { Response } from 'express';
import { PrismaService } from '../database/prisma.service.js';
import { Public } from '../modules/auth/public.decorator.js';
import { EslBridgeService } from '../modules/telephony/esl/esl-bridge.service.js';

/** A DB that doesn't answer within this budget counts as down, so /health never hangs. */
const DB_PROBE_TIMEOUT_MS = 3_000;

@Controller('health')
export class HealthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(EslBridgeService) private readonly esl?: EslBridgeService,
  ) {}

  /** `200 {status:'ok',db:'up',esl}` or `503 {status:'error',db:'down',esl}`. Never includes error details. */
  @Public()
  @Get()
  async check(@Res() res: Response): Promise<void> {
    const eslStatus = this.esl?.getStatus() ?? 'disabled';
    if (await this.dbUp()) {
      const ok: HealthResponse = { status: 'ok', db: 'up', esl: eslStatus };
      res.status(HttpStatus.OK).json(ok);
      return;
    }
    const down: HealthResponse = { status: 'error', db: 'down', esl: eslStatus };
    res.status(HttpStatus.SERVICE_UNAVAILABLE).json(down);
  }

  private async dbUp(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const probe = this.prisma.$queryRaw`SELECT 1`.then(
      () => true,
      () => false,
    );
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DB_PROBE_TIMEOUT_MS);
    });
    try {
      return await Promise.race([probe, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
