// Spec 21 §4 & §11.2 — Dev seed idempotency and fixture logins with DEV_FIXTURE_PASSWORD (I).
import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ownerPool, resetDb, type PgPool } from '../helpers/db.js';
import { runDevSeed } from '../helpers/dev-fixtures.js';
import { REDIS_URL, TEST_DATABASE_MIGRATE_URL, TEST_WEB_ORIGIN, applyApiTestEnv, describeRedis } from '../helpers/env.js';

const CSRF = { Origin: TEST_WEB_ORIGIN, 'X-AZID-CSRF': '1' };

describeRedis('3 db:seed:dev (idempotent & fixture logins)', () => {
  let owner: PgPool;
  let redis: Redis;
  let app: INestApplication;

  beforeAll(async () => {
    owner = ownerPool();
    redis = new Redis(REDIS_URL);
    await resetDb(owner);

    const run1 = await runDevSeed(TEST_DATABASE_MIGRATE_URL);
    expect(run1.code, run1.output).toBe(0);
    const run2 = await runDevSeed(TEST_DATABASE_MIGRATE_URL);
    expect(run2.code, run2.output).toBe(0);

    applyApiTestEnv({ REDIS_URL });
    const { validateEnv } = await import('../../src/config/env.schema.js');
    const env = validateEnv(process.env);
    const { AppModule } = await import('../../src/app.module.js');
    const { configureApp } = await import('../../src/common/http/configure-app.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, env);
    await app.init();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit().catch(() => undefined);
    if (owner) {
      await resetDb(owner).catch(() => undefined);
      await owner.end();
    }
  });

  it('fixture logins (1001, 1002, sup) work for both devtest and devother using DEV_FIXTURE_PASSWORD', async () => {
    const pw = process.env.DEV_FIXTURE_PASSWORD;
    expect(pw, 'DEV_FIXTURE_PASSWORD must be set in .env / environment').toBeTruthy();

    for (const slug of ['devtest', 'devother'] as const) {
      for (const [who, expectedRole, expectedExt] of [
        ['1001', 'AGENT', '1001'],
        ['1002', 'AGENT', '1002'],
        ['sup', 'SUPERVISOR', null],
      ] as const) {
        const res = await request(app.getHttpServer())
          .post('/auth/login')
          .set(CSRF)
          .send({ email: `${slug}-${who}@example.invalid`, password: pw });
        expect(res.status, `${slug}-${who}: ${res.text}`).toBe(200);
        expect(res.body.user.tenantSlug).toBe(slug);
        expect(res.body.user.role).toBe(expectedRole);
        expect(res.body.user.extension).toBe(expectedExt);
      }
    }
  });
});
