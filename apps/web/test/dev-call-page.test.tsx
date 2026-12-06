// Spec 20 §9 `/dev/call` dev page (U) — Vitest + jsdom + Testing Library. Real calls are covered by E2E (WP9).
//
// CONTRACT (QA, Sprint 2) for WP7:
// - `apps/web/src/app/dev/call/page.tsx` default-exports a synchronously renderable component (not `async`).
// - It reads `process.env.NEXT_PUBLIC_AZID_DEV_TOOLS` and calls `notFound()` from `next/navigation` unless it is '1'.
// - Nothing talks to the network on first render (sip.js is only used after a button click).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const NOT_FOUND = new Error('NEXT_NOT_FOUND');

vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw NOT_FOUND;
  }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dev/call',
  useSearchParams: () => new URLSearchParams(),
}));

const original = process.env.NEXT_PUBLIC_AZID_DEV_TOOLS;

async function loadPage(flag: string | undefined) {
  if (flag === undefined) delete process.env.NEXT_PUBLIC_AZID_DEV_TOOLS;
  else process.env.NEXT_PUBLIC_AZID_DEV_TOOLS = flag;
  vi.resetModules();
  const mod = (await import('../src/app/dev/call/page')) as { default: () => React.ReactElement | null };
  return mod.default;
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (original === undefined) delete process.env.NEXT_PUBLIC_AZID_DEV_TOOLS;
  else process.env.NEXT_PUBLIC_AZID_DEV_TOOLS = original;
});

describe('2 /dev/call page', () => {
  it('calls `notFound()` unless `NEXT_PUBLIC_AZID_DEV_TOOLS === "1"`', async () => {
    for (const flag of [undefined, '', '0', 'true']) {
      const Page = await loadPage(flag);
      expect(() => render(<Page />), `flag=${String(flag)}`).toThrow(NOT_FOUND);
      cleanup();
    }
  });

  it('with the flag, renders the controls, the status and a remote audio element', async () => {
    const Page = await loadPage('1');
    const { container } = render(<Page />);
    expect(screen.getByTestId('status').textContent?.trim()).toBe('idle');
    for (const name of [/^register$/i, /^call 9196$/i, /^call 9197$/i, /^call extension$/i, /^hang up$/i, /^mute mic$/i]) {
      expect(screen.getByRole('button', { name }), String(name)).toBeTruthy();
    }
    expect(screen.getByLabelText(/tenant/i)).toBeTruthy();
    expect(screen.getByLabelText(/extension/i)).toBeTruthy();
    const autoAnswer = screen.getByRole('checkbox', { name: /auto-?answer/i });
    expect(autoAnswer).toBeTruthy();
    const audio = container.querySelector('audio');
    expect(audio, 'remote <audio> element').not.toBeNull();
    expect(audio!.autoplay).toBe(true);
  });

  it('the status only ever shows one of the §9 states', async () => {
    const Page = await loadPage('1');
    render(<Page />);
    expect(['idle', 'registered', 'calling', 'established', 'terminated', 'failed']).toContain(
      screen.getByTestId('status').textContent?.trim(),
    );
  });

  it('`/dev/call` is not in the nav', async () => {
    const { AppShell } = await import('../src/components/shell/app-shell');
    const { container } = render(
      <AppShell>
        <p>x</p>
      </AppShell>,
    );
    const hrefs = [...container.querySelectorAll('nav a')].map((a) => a.getAttribute('href'));
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs.filter((h) => h?.startsWith('/dev'))).toEqual([]);
  });
});
