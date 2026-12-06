// Prisma 7 CLI config (spec 19 §5.2). Migrations run as the owner role, never as `azid_app`.
// No dotenv: the URL comes from the process environment (`node --env-file`, CI secrets, or the shell).
// `prisma generate` needs no URL, so a missing DATABASE_MIGRATE_URL is left for the migrate commands to report.
// SHADOW_DATABASE_URL (optional): only for running `migrate diff --from-migrations` locally. CI does not use it; its drift gate diffs the freshly deployed DB (spec 19 D16).
// Point it at an empty database owned by azid_owner, e.g. azidtalk_shadow. `migrate dev` works without it
// (azid_owner has CREATEDB and creates a temporary shadow database itself).
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env.DATABASE_MIGRATE_URL,
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
