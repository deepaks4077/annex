/**
 * Test preload (bunfig.toml): after the whole run, remove every temp folder a test made through
 * `tempDir()` or `stagingDirFor()`, even when a test failed or stopped early.
 */
import { afterAll } from 'bun:test';
import { rmSync } from 'node:fs';
import { madeTempDirs } from './helpers.ts';

afterAll(() => {
  for (const dir of madeTempDirs) rmSync(dir, { recursive: true, force: true });
});
