import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ConversationSummary, Folder } from '@alexagent/protocol';
import { FolderChip, FolderPanel } from '../src/candidates/studio/FolderPanel.tsx';
import { SandboxChip } from '../src/candidates/studio/SandboxChip.tsx';

test('folder bar uses display paths while the compact header chip shows only the folder name', () => {
  for (const [path, displayPath, name] of [
    ['/Users/person/Documents/Receipts', '~/Documents/Receipts', 'Receipts'],
    ['/Users/person', '~', 'person'],
    ['/Volumes/Receipts', '/Volumes/Receipts', 'Receipts'],
    ['/Users/person2/Receipts', '/Users/person2/Receipts', 'Receipts'],
    ['/Volumes/Older', undefined, 'Older'],
  ] as const) {
    const folder: Folder = {
      path,
      displayPath,
      guestPath: '/work/Receipts',
      grantedAt: '2026-11-14T12:00:00Z',
    };
    const c: ConversationSummary = {
      id: 'receipts',
      title: 'Receipts',
      model: 'example/model',
      status: 'idle',
      createdAt: folder.grantedAt,
      lastActiveAt: folder.grantedAt,
      preview: null,
      folder,
    };
    const bar = renderToStaticMarkup(<FolderPanel c={c} running={false} />);
    const chip = renderToStaticMarkup(<FolderChip folder={folder} />);
    expect(bar).toContain(`<code>${displayPath ?? path}</code>`);
    expect(bar).toContain(`title="${path}\nThe agent sees its copy as /work/Receipts"`);
    expect(bar).not.toContain('<button');
    expect(chip).toContain(`title="${path}"`);
    expect(chip).toContain(`>📁 ${name} · copy</span>`);
  }
});

test('a running sandbox shows its status and offers Reset computer', () => {
  const html = renderToStaticMarkup(
    <SandboxChip id="receipts" sandbox={{ state: 'running', pendingRestart: false }} />,
  );
  expect(html).toContain('Sandbox running');
  expect(html).toContain('Reset computer');
  expect(html).not.toContain('>Pause<');
});
