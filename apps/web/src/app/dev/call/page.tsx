// `/dev/call` (spec 20 §9, §15 WP7). Dev-only: the flag is inlined at build time, so a build without it 404s.
// Synchronous on purpose (renders under RTL); the interactive part is the client component next to it.
import { notFound } from 'next/navigation';

import { DevCallClient } from './dev-call-client';

export default function DevCallPage() {
  if (process.env.NEXT_PUBLIC_AZID_DEV_TOOLS !== '1') notFound();
  return <DevCallClient defaultApi={process.env.NEXT_PUBLIC_API_URL ||'http://localhost:4000'} />;
}
