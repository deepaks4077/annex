import { useState } from 'react';

export type PaperTheme = 'system' | 'light' | 'dark';
export const PAPER_THEME_STORAGE_KEY = 'alexagent.studio.paper-theme';

type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>;
/** A getter keeps even access to window.localStorage inside our try/catch. */
export type PaperThemeStorage = () => ThemeStorage;
const browserStorage: PaperThemeStorage = () => window.localStorage;

export function readPaperTheme(storage: PaperThemeStorage = browserStorage): PaperTheme {
  try {
    const value = storage().getItem(PAPER_THEME_STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

/** Returns the effective preference: a failed write always falls back to System. */
export function writePaperTheme(
  theme: PaperTheme,
  storage: PaperThemeStorage = browserStorage,
): PaperTheme {
  try {
    storage().setItem(PAPER_THEME_STORAGE_KEY, theme);
    return theme;
  } catch {
    return 'system';
  }
}

export function nextPaperTheme(theme: PaperTheme): PaperTheme {
  return theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
}

/** Bind theme to the Studio root's data-theme; CSS resolves System via media query. */
export function usePaperTheme() {
  const [theme, setTheme] = useState<PaperTheme>(() => readPaperTheme());
  function chooseTheme(next: PaperTheme) {
    setTheme(writePaperTheme(next));
  }
  function cycleTheme() {
    // Keep storage side effects outside React state updaters (which may be replayed).
    setTheme(writePaperTheme(nextPaperTheme(theme)));
  }
  return { theme, cycleTheme, chooseTheme };
}
