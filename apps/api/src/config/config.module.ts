import { ConfigModule } from '@nestjs/config';
import { validateEnv } from './env.schema.js';

/**
 * Global, validated config. Inject `ConfigService<Env, true>` anywhere.
 * No env file is read here: `node --env-file-if-exists=../../.env` loads it (spec 19 D11).
 */
export const AppConfigModule = ConfigModule.forRoot({
  isGlobal: true,
  ignoreEnvFile: true,
  cache: true,
  validate: validateEnv,
});
