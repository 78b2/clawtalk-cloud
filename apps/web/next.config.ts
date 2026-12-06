import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const here = path.dirname(fileURLToPath(import.meta.url));

const nextConfig: NextConfig = {
  // Self-contained server in .next/standalone (the Dockerfile copies it).
  output: 'standalone',
  // Monorepo: trace workspace deps from the repo root so the standalone tree is apps/web/server.js.
  outputFileTracingRoot: path.join(here, '..', '..'),
  turbopack: { root: path.join(here, '..', '..') },
  poweredByHeader: false,
  reactStrictMode: true,
  // Spec 20 §15: stop `next dev` from generating apps/web/AGENTS.md.
  agentRules: false,
  // Build-time inlined (spec 20 §9): `/dev/call` 404s unless the build saw NEXT_PUBLIC_AZID_DEV_TOOLS=1.
  env: {
    NEXT_PUBLIC_AZID_DEV_TOOLS: process.env.NEXT_PUBLIC_AZID_DEV_TOOLS ?? '',
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? '',
  },
};

export default nextConfig;
