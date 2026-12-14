// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ThemeProvider, useTheme } from './useTheme';

/** The 'system' theme follows the OS appearance, live. */

let systemDark = false;
const listeners = new Set<() => void>();
const setSystemDark = (dark: boolean) =>
  act(() => {
    systemDark = dark;
    listeners.forEach((l) => l());
  });

const wrapper = ({ children }: { children: ReactNode }) => <ThemeProvider>{children}</ThemeProvider>;
const html = () => document.documentElement.classList;

beforeEach(() => {
  systemDark = false;
  listeners.clear();
  localStorage.clear();
  document.documentElement.className = '';
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(prefers-color-scheme: dark)' && systemDark; },
    media: query,
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useTheme', () => {
  it('resolves a stored system theme from the OS and follows it when it changes', async () => {
    localStorage.setItem('query-new-theme', 'system');
    systemDark = true;
    const { result } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.theme).toBe('system');
    expect(result.current.resolvedTheme).toBe('dark');
    expect(html().contains('dark')).toBe(true);

    await setSystemDark(false);
    expect(result.current.resolvedTheme).toBe('light');
    expect(html().contains('dark')).toBe(false);
  });

  it('persists a picked system theme and ignores the OS for explicit themes', async () => {
    systemDark = true;
    const { result } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.resolvedTheme).toBe('light');
    expect(html().contains('dark')).toBe(false);

    act(() => result.current.setTheme('system'));
    expect(localStorage.getItem('query-new-theme')).toBe('system');
    expect(html().contains('dark')).toBe(true);

    act(() => result.current.setTheme('vibe'));
    expect(result.current.resolvedTheme).toBe('vibe');
    expect([...html()]).toEqual(['vibe']);
    await setSystemDark(false);
    expect([...html()]).toEqual(['vibe']);
  });
});
