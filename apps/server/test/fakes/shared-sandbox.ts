import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { AlexAgentOverrides } from '../../src/app.ts';
import { DOWNLOAD_MISSING, SHARED_DIR } from '../../src/files/shared-guest.ts';
import { FAKE_DEV_COMMANDS } from '../../src/sandbox-choice.ts';
import type {
  AgentId,
  ExecBytesRequest,
  ExecBytesResult,
  ExecEvent,
} from '../../src/tools/sandbox/contract.ts';
import {
  createFakeSandboxManager,
  type FakeCommandContext,
  type FakeSandboxManager,
} from './fake-sandbox-manager.ts';

type FakeState = ReturnType<FakeSandboxManager['saveState']>;
const encoder = new TextEncoder();
const metaTime = '1795968000.0';

async function copy(from: string, to: string, ctx: FakeCommandContext): Promise<void> {
  const st = await ctx.info(from);
  if (!st) throw new Error('Exact staging path is not present');
  if (st.kind === 'file') {
    await ctx.writeFile(to, await ctx.readFile(from));
  } else if (st.kind === 'dir') {
    await ctx.mkdir(to);
    for (const name of await ctx.list(from)) await copy(join(from, name), join(to, name), ctx);
  }
}

export function binary(stdout: ReadableStream<Uint8Array>, code = 0): ExecBytesResult {
  return { stdout, exited: Promise.resolve({ code }), stderr: Promise.resolve('') };
}

export function byteChunks(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream(
    {
      pull(controller) {
        const chunk = chunks[next++];
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}

export function sharingSandbox(savedState?: FakeState) {
  let manager: FakeSandboxManager;
  const history = {
    copies: [] as string[],
    restarts: [] as AgentId[],
    uses: [] as AgentId[],
    mounts: [] as { agent: AgentId; handover: string | undefined }[],
    links: [] as { nlink: number; ino: number }[],
    rawSnapshot: Buffer.alloc(0),
    failCopy: 0,
    room: undefined as number | undefined,
    beforeCopy: () => Promise.resolve(),
    wait: () => Promise.resolve(),
    download: undefined as ((req: ExecBytesRequest) => ExecBytesResult | undefined) | undefined,
  };
  const copyIdentities = new Map<string, string>();
  const snapshot = async (_: string[], ctx: FakeCommandContext): Promise<ExecEvent[]> => {
    const data = await Promise.all(
      (await ctx.list(SHARED_DIR)).map(async (name) => {
        const item = await ctx.info(join(SHARED_DIR, name));
        return item
          ? `${item.kind === 'dir' ? 'd' : 'f'}\t${item.size}\t${metaTime}\t${name}\0`
          : '';
      }),
    );
    return [{ type: 'stdout', data: data.join('') }];
  };
  const ok = (data: string): ExecEvent[] => [{ type: 'stdout', data }];
  const fail = (): ExecEvent[] => [{ type: 'exit', code: 1 }];
  const parts: AlexAgentOverrides = {
    zip: (tar) => tar,
    createSandboxManager: (deps) => {
      manager = createFakeSandboxManager({
        ...deps,
        ...(savedState ? { savedState } : {}),
        commands: {
          ...FAKE_DEV_COMMANDS,
          hold: async () => {
            await history.wait();
            return ok('done');
          },
          'annex-share-copy': async ([source, hidden], ctx) => {
            if (!source || !hidden) return fail();
            history.copies.push(source);
            await history.beforeCopy();
            if (history.copies.length === history.failCopy) return fail();
            const host = history.mounts.at(-1)?.handover;
            if (!host) return fail();
            const st = await lstat(join(host, basename(source)));
            if (st.isFile()) history.links.push({ nlink: st.nlink, ino: st.ino });
            const dest = join(SHARED_DIR, hidden);
            await copy(source, dest, ctx);
            const identity = `1:${history.copies.length}`;
            copyIdentities.set(dest, identity);
            return ok(identity);
          },
          'annex-share-move': async ([hidden, name, identity], ctx) => {
            if (!hidden || !name || !identity) return fail();
            const from = join(SHARED_DIR, hidden);
            const to = join(SHARED_DIR, name);
            if (await ctx.info(to)) return ok('taken');
            await copy(from, to, ctx);
            await ctx.remove(from);
            copyIdentities.delete(from);
            copyIdentities.set(to, identity);
            return ok('moved');
          },
          'annex-share-remove': async ([hidden, name, identity], ctx) => {
            if (!hidden || !name) return fail();
            await ctx.remove(join(SHARED_DIR, hidden));
            const to = join(SHARED_DIR, name);
            if (identity && copyIdentities.get(to) === identity) {
              await ctx.remove(to);
              copyIdentities.delete(to);
            }
            return [];
          },
          'annex-share-list': snapshot,
        },
      });
      const start = manager.ensureRunning.bind(manager);
      manager.ensureRunning = async (agent, needs) => {
        history.mounts.push({
          agent,
          handover: needs.mounts.find((mount) => mount.guestPath === '/work/.in')?.hostPath,
        });
        const handle = await start(agent, needs);
        return {
          ...handle,
          exec(req) {
            const operation = req.argv[3];
            if (!operation?.startsWith('annex-share-')) return handle.exec(req);
            return handle.exec({ ...req, argv: [operation, ...req.argv.slice(4)] });
          },
          execBytes(req) {
            if (req.argv.at(-1) === 'annex-share-list') {
              const output = (async () => {
                const data: Uint8Array[] = [];
                let code = 1;
                for await (const event of handle.exec({
                  argv: ['annex-share-list'],
                  timeoutMs: req.timeoutMs,
                })) {
                  if (event.type === 'stdout') data.push(encoder.encode(event.data));
                  if (event.type === 'exit') code = event.code ?? 1;
                }
                data.push(history.rawSnapshot);
                return { data, code };
              })();
              return {
                stdout: new ReadableStream({
                  async start(controller) {
                    for (const data of (await output).data) controller.enqueue(data);
                    controller.close();
                  },
                }),
                exited: output.then((out) => ({ code: out.code })),
                stderr: Promise.resolve(''),
              };
            }
            const overridden = history.download?.(req);
            if (overridden) return overridden;
            const raw = req.argv.at(-4);
            if (!raw) return binary(byteChunks(), DOWNLOAD_MISSING);
            const name = Buffer.from(raw, 'base64').toString();
            const file = join(SHARED_DIR, name);
            // Match the real command's missing result and expose file bytes via the original fake.
            const output = handle.readFile(file).then(
              (data) => ({ data, code: 0 }),
              () => ({ data: undefined, code: DOWNLOAD_MISSING }),
            );
            return {
              stdout: new ReadableStream({
                async start(controller) {
                  const { data } = await output;
                  if (data) controller.enqueue(data);
                  controller.close();
                },
              }),
              exited: output.then((out) => ({ code: out.code })),
              stderr: Promise.resolve(''),
            };
          },
        };
      };
      const stop = manager.stop.bind(manager);
      manager.stop = (agent, reason) => {
        history.restarts.push(agent);
        return stop(agent, reason);
      };
      const note = manager.noteUse.bind(manager);
      manager.noteUse = (agent, at) => {
        history.uses.push(agent);
        note(agent, at);
      };
      const headroom = manager.diskHeadroom.bind(manager);
      manager.diskHeadroom = (agent) =>
        history.room === undefined ? headroom(agent) : Promise.resolve(history.room);
      return Promise.resolve(manager);
    },
  };
  return {
    parts,
    history,
    get manager() {
      return manager;
    },
  };
}
