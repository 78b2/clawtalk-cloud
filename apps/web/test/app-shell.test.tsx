// Spec 19 §8 1.5 app-shell.test.tsx (U) — Vitest + jsdom + Testing Library.
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AppShell } from '../src/components/shell/app-shell';

afterEach(() => {
  cleanup();
});

const renderShell = () =>
  render(
    <AppShell>
      <p>child content marker</p>
    </AppShell>,
  );

describe('1.5 AppShell', () => {
  it('the header contains "ClawTalk Cloud"', () => {
    renderShell();
    const header = screen.getByRole('banner');
    expect(header.tagName).toBe('HEADER');
    expect(header.textContent).toContain('ClawTalk Cloud');
  });

  it('there is a nav landmark labelled "Primary"', () => {
    renderShell();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(nav.tagName).toBe('NAV');
    expect(nav.getAttribute('aria-label')).toBe('Primary');
  });

  it('children render inside `main`', () => {
    renderShell();
    const main = screen.getByRole('main');
    expect(main.tagName).toBe('MAIN');
    expect(within(main).getByText('child content marker')).toBeTruthy();
    // Exactly one main landmark.
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('the shadcn Button is used', () => {
    const { container } = renderShell();
    // shadcn/ui (v4) Button renders `data-slot="button"` on its root element.
    const buttons = container.querySelectorAll('[data-slot="button"]');
    expect(buttons.length, 'no shadcn <Button> (data-slot="button") rendered by AppShell').toBeGreaterThan(0);
  });
});
