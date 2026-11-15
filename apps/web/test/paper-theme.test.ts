import { describe, expect, test } from 'bun:test';
import {
  nextPaperTheme,
  PAPER_THEME_STORAGE_KEY,
  readPaperTheme,
  writePaperTheme,
  type PaperThemeStorage,
} from '../src/candidates/studio/paper-theme.ts';

describe('Paper theme preference', () => {
  test('cycles System → Light → Dark → System', () => {
    expect(nextPaperTheme('system')).toBe('light');
    expect(nextPaperTheme('light')).toBe('dark');
    expect(nextPaperTheme('dark')).toBe('system');
  });

  test('persists every mode and reads it back after a fresh storage access', () => {
    const saved = new Map<string, string>();
    const storage: PaperThemeStorage = () => ({
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => {
        saved.set(key, value);
      },
    });
    expect(readPaperTheme(storage)).toBe('system');
    for (const theme of ['light', 'dark', 'system'] as const) {
      expect(writePaperTheme(theme, storage)).toBe(theme);
      expect(saved.get(PAPER_THEME_STORAGE_KEY)).toBe(theme);
      expect(readPaperTheme(storage)).toBe(theme);
    }
  });

  test('missing and malformed values use System', () => {
    for (const value of [null, '', 'LIGHT', 'null', '"dark"', 'sepia']) {
      expect(readPaperTheme(() => ({ getItem: () => value, setItem: () => {} }))).toBe('system');
    }
  });

  test('blocked localStorage property getter falls back on both read and write', () => {
    const blocked: PaperThemeStorage = () => {
      throw new Error('SecurityError');
    };
    expect(readPaperTheme(blocked)).toBe('system');
    expect(writePaperTheme('dark', blocked)).toBe('system');
  });

  test('getItem failures fall back to System', () => {
    expect(
      readPaperTheme(() => ({
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {},
      })),
    ).toBe('system');
  });

  test('setItem failures reset an existing override to System', () => {
    const storage: PaperThemeStorage = () => ({
      getItem: () => 'light',
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    const current = readPaperTheme(storage);
    expect(current).toBe('light');
    expect(writePaperTheme(nextPaperTheme(current), storage)).toBe('system');
  });
});
