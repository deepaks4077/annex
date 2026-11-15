import { describe, expect, test } from 'bun:test';
import {
  CHAT_MIN_PX,
  SIDEBAR_DEFAULT_PX,
  SIDEBAR_MAX_PCT,
  SIDEBAR_MIN_PX,
  sidebarSize,
} from '../src/candidates/studio/sidebar-size.ts';

describe('Studio sidebar size', () => {
  test('caps the sidebar at the chosen percentage of the app', () => {
    const size = sidebarSize(900, 1600);
    expect(size.width).toBe((1600 * SIDEBAR_MAX_PCT) / 100);
    expect(size.max).toBe(640);
    expect(size.narrow).toBe(false);
  });

  test('reserves the minimum chat width even when the percentage allows more', () => {
    const size = sidebarSize(900, 700);
    expect(size.width).toBe(700 - CHAT_MIN_PX);
    expect(size.max).toBe(220);
  });

  test('never resizes below the sidebar minimum', () => {
    expect(sidebarSize(0, 1200).width).toBe(SIDEBAR_MIN_PX);
    expect(sidebarSize(-100, 1200).width).toBe(SIDEBAR_MIN_PX);
  });

  test('auto-collapses only when the sidebar and chat minimums cannot both fit', () => {
    const threshold = SIDEBAR_MIN_PX + CHAT_MIN_PX;
    expect(sidebarSize(280, threshold).narrow).toBe(false);
    expect(sidebarSize(280, threshold).width).toBe(SIDEBAR_MIN_PX);
    for (const width of [threshold - 1, 400, 0]) {
      expect(sidebarSize(280, width)).toEqual({
        width: SIDEBAR_MIN_PX,
        max: SIDEBAR_MIN_PX,
        narrow: true,
      });
    }
  });

  test('re-clamps a chosen width when the app shrinks and grows', () => {
    const requested = 600;
    expect(sidebarSize(requested, 1600).width).toBe(600);
    expect(sidebarSize(requested, 1000).width).toBe(400);
    expect(sidebarSize(requested, 700).width).toBe(220);
    expect(sidebarSize(requested, 600).narrow).toBe(true);
    expect(sidebarSize(requested, 1600).width).toBe(600);
  });

  test('keeps valid choices and clamps the default or invalid saved widths', () => {
    expect(sidebarSize(312, 1200).width).toBe(312);
    expect(sidebarSize(SIDEBAR_DEFAULT_PX, 700).width).toBe(220);
    expect(sidebarSize(NaN, 1200).width).toBe(SIDEBAR_DEFAULT_PX);
    expect(sidebarSize(Infinity, 1200).width).toBe(SIDEBAR_DEFAULT_PX);
  });
});
