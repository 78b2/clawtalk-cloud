/** Mirrors the Prisma `UserRole` enum in `apps/api/prisma/schema.prisma` (spec 19 §5.2). */
export const UserRole = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  ADMIN: 'ADMIN',
  SUPERVISOR: 'SUPERVISOR',
  AGENT: 'AGENT',
} as const;

export type UserRole = (typeof UserRole)[keyof typeof UserRole];
