// Spec 20 §10.2 start tasks (U): UserRole drift, typed ConfigService.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { UserRole as SharedUserRole } from '@azidtalk/shared-types';
import { describe, expect, it } from 'vitest';
import { $Enums } from '../../src/generated/prisma/client.js';
import { apiRoot } from '../helpers/env.js';

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'generated') continue; // Prisma output, not ours
      out.push(...sourceFiles(full));
    } else if (e.isFile() && /\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name) && statSync(full).size > 0) out.push(full);
  }
  return out;
}

describe('2 Start tasks', () => {
  it('UserRole drift: the sorted keys of the shared-types `UserRole` equal Prisma’s `$Enums.UserRole`', () => {
    const shared = Object.keys(SharedUserRole).sort();
    const prisma = Object.keys($Enums.UserRole).sort();
    expect(prisma.length).toBeGreaterThan(0);
    expect(shared).toEqual(prisma);
    // Values too (a key/value mismatch would be the same drift).
    for (const k of prisma) expect((SharedUserRole as Record<string, string>)[k], k).toBe(($Enums.UserRole as Record<string, string>)[k]);
  });

  it('typed config: no `config.get(` or `getOrThrow<` call without `ConfigService<Env, true>` (grep over `src/`)', () => {
    const problems: string[] = [];
    let configUsers = 0;
    for (const file of sourceFiles(path.join(apiRoot, 'src'))) {
      const rel = path.relative(apiRoot, file).split(path.sep).join('/');
      const text = readFileSync(file, 'utf8');
      // A generic on get/getOrThrow means the value isn't typed from Env.
      for (const m of text.matchAll(/\.(get|getOrThrow)\s*<[^>]*>\s*\(/g))
        problems.push(`${rel}: ${m[0]} (generic accessor; use ConfigService<Env, true>)`);
      const callsConfig = /\bconfig(Service)?\s*\.\s*(get|getOrThrow)\s*(<[^>]*>)?\s*\(/.test(text);
      if (callsConfig) {
        configUsers++;
        if (!/ConfigService\s*<\s*Env\s*,\s*true\s*>/.test(text))
          problems.push(`${rel}: calls config.get/getOrThrow without ConfigService<Env, true>`);
      }
      // Any untyped ConfigService parameter/property annotation.
      for (const m of text.matchAll(/:\s*ConfigService\b(?!\s*<\s*Env\s*,\s*true\s*>)/g))
        problems.push(`${rel}: untyped \`${m[0].trim()}\``);
    }
    expect(configUsers, 'no src file reads config — the grep would be vacuous').toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
});
