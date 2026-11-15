import { expect, test } from 'bun:test';

test('the app renders Studio directly and the expired session page says how to open it', async () => {
  const app = await Bun.file(new URL('../src/App.tsx', import.meta.url)).text();
  expect(app).toContain('return <Studio />');
  expect(app).not.toMatch(
    /candidate-bar|CANDIDATES|localStorage|URLSearchParams|candidates\/(desk|focus)/,
  );
  expect(app).toContain('Annex is running');
  expect(app).toContain('bun run open');
});

test('the browser exposes no sign-out controls or sign-out client API', async () => {
  const api = await Bun.file(new URL('../src/api.ts', import.meta.url)).text();
  expect(api).not.toMatch(/signOut|session\/logout|sessions\/revoke-all/);
  expect(
    await Bun.file(
      new URL('../src/candidates/studio/SessionSettings.tsx', import.meta.url),
    ).exists(),
  ).toBe(false);
});
