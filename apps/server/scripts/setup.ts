#!/usr/bin/env bun
/**
 * `bun run setup` (Annex Preview): gets Alex's computer ready on this Mac.
 *
 * 1. smolvm 1.34.1, the program that runs Alex's computer: downloaded from its GitHub release,
 *    checked against the pinned fingerprint, unpacked. Its VM program must carry the hypervisor
 *    permission in its signature; the upstream release already does (ad hoc signed), so setup only
 *    checks it and never re-signs.
 * 2. Alex's Linux system (`imageSource`): the finished image downloaded from GitHub Container
 *    Registry, or (maintainers) built from the pinned Debian base in a throwaway VM. Either way it
 *    must match its pinned fingerprint exactly.
 * 3. Prepare: turns the Linux system once into the ready-to-start form in the sandbox folder.
 *
 * The downloads are the existing scripts in test/sandbox (run as they are). Running setup again
 * does only what's missing. `--yes` skips the question.
 *
 * Folders follow the app's own settings: ALEXAGENT_CACHE_DIR (smolvm and the Linux system; default
 * ~/Library/Caches/AlexAgent), ALEXAGENT_SMOLVM_DIR, ALEXAGENT_IMAGE_DIR, ALEXAGENT_DATA_DIR and
 * ALEXAGENT_RUNTIME_DIR.
 */
import { createInterface } from 'node:readline/promises';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import {
  BASE_IMAGE_PIN,
  SANDBOX_IMAGE_PIN,
  SANDBOX_IMAGE_PUBLISHED,
  sha256File,
} from '../src/tools/sandbox/image.ts';
import {
  findLocalRuntime,
  imagePath,
  sandboxImage,
  smolvmDir,
  verifySmolvm,
} from '../src/tools/sandbox/local-runtime.ts';
import { basePackPath, createSmolvmRuntime, SMOLVM_PIN } from '../src/tools/sandbox/smolvm.ts';
import { checkSmolvmSignature } from './smolvm-signature.ts';
import { runSetup, SetupProblem, type SetupStep } from './setup-plan.ts';

type Env = Record<string, string | undefined>;

const here = import.meta.dir;
const script = (name: string) => join(here, '..', 'test', 'sandbox', name);

async function runScript(name: string, env: Env): Promise<void> {
  const child = Bun.spawn([process.execPath, script(name)], {
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const code = await child.exited;
  if (code !== 0) throw new SetupProblem(`${name} stopped with an error (exit ${String(code)}).`);
}

const fileHas = (path: string, sha256: string) =>
  sha256File(path).then(
    (got) => got === sha256,
    () => false,
  );

/**
 * Where Alex's Linux system (the pinned sandbox image) comes from:
 * - `registry` (everyone, the default): the finished image downloaded from its public package
 *   (`SANDBOX_IMAGE_PUBLISHED` on ghcr.io), checked against the pinned fingerprint.
 * - `build` (maintainers, `ALEXAGENT_IMAGE_SOURCE=build`): the Debian base from Docker Hub, then the
 *   extra layer built in a throwaway VM from fixed snapshots of Debian's servers and PyPI; the
 *   result must match the same pinned fingerprint exactly.
 */
export type ImageSource = 'registry' | 'build';

export function imageSource(env: Env): ImageSource {
  const v = env.ALEXAGENT_IMAGE_SOURCE ?? 'registry';
  if (v !== 'registry' && v !== 'build')
    throw new SetupProblem(`ALEXAGENT_IMAGE_SOURCE must be registry or build (got "${v}")`);
  return v;
}

/** The steps that get Alex's Linux system from `source`. */
export function imageSteps(env: Env, source: ImageSource): SetupStep[] {
  const target = imagePath(SANDBOX_IMAGE_PIN.manifestDigest, env);
  const ready = () => fileHas(target, SANDBOX_IMAGE_PIN.archiveSha256);
  if (source === 'registry')
    return [
      {
        id: 'sandbox-image',
        title: "Alex's Linux system (Debian with Python, ripgrep, git and the PDF reader)",
        downloads: [
          {
            what: SANDBOX_IMAGE_PIN.name,
            mb: 97,
            from: `GitHub Container Registry (${SANDBOX_IMAGE_PUBLISHED}; files from pkg-containers.githubusercontent.com, no sign-in)`,
          },
        ],
        done: ready,
        run: () => runScript('fetch-sandbox-image.ts', env),
      },
    ];
  const basePath = imagePath(BASE_IMAGE_PIN.manifestDigest, env);
  return [
    {
      id: 'base-image',
      title: "Alex's Linux system, part 1: Debian with Python 3.12",
      downloads: [{ what: BASE_IMAGE_PIN.name, mb: 44, from: 'Docker Hub (registry-1.docker.io)' }],
      // Only needed to build the sandbox image.
      done: async () => (await ready()) || fileHas(basePath, BASE_IMAGE_PIN.archiveSha256),
      run: () => runScript('fetch-image.ts', env),
    },
    {
      id: 'sandbox-image',
      title: "Alex's Linux system, part 2: adds ripgrep, git and the PDF reader",
      downloads: [
        {
          what: 'ripgrep, git, the English text-recognition data and LiteParse',
          mb: 60,
          from: 'Debian (snapshot.debian.org) and PyPI (pypi.org)',
        },
      ],
      about: 'about 2 minutes; it starts a temporary Linux computer to do it',
      done: ready,
      run: () => runScript('build-image.ts', env),
    },
  ];
}

export function previewSteps(env: Env = process.env): SetupStep[] {
  const smolvm = smolvmDir(env);
  const config = loadConfig(env);

  return [
    {
      id: 'smolvm',
      title: `smolvm ${SMOLVM_PIN.version}, the program that runs Alex's computer`,
      downloads: [
        { what: `smolvm ${SMOLVM_PIN.version}`, mb: 41, from: new URL(SMOLVM_PIN.url).host },
      ],
      about: 'under a minute',
      async done() {
        try {
          await verifySmolvm(smolvm);
        } catch (error) {
          if (Bun.file(join(smolvm, 'checksums.txt')).size > 0)
            throw new SetupProblem(
              `${error instanceof Error ? error.message : String(error)}\nRemove that copy, then run setup again: bun apps/server/test/sandbox/fetch-smolvm.ts --remove`,
            );
          return false;
        }
        const sig = checkSmolvmSignature(join(smolvm, 'smolvm-bin'));
        if (!sig.ok) throw new SetupProblem(sig.problem);
        if (sig.quarantined)
          console.log(
            'Note: macOS marked smolvm as downloaded from the internet; if it refuses to run, tell us (see Help in USING.md).',
          );
        return true;
      },
      run: () => runScript('fetch-smolvm.ts', env),
    },
    ...imageSteps(env, imageSource(env)),
    {
      id: 'prepare',
      title: "Prepare Alex's computer (uses about 1 GB)",
      downloads: [],
      about: 'about 10 seconds',
      done: () =>
        stat(basePackPath(config.runtimeDir, sandboxImage(env))).then(
          () => true,
          () => false,
        ),
      async run() {
        const rt = await findLocalRuntime(env);
        if (!rt.ok) throw new SetupProblem(rt.reason);
        const runtime = await createSmolvmRuntime({
          cliPath: rt.cliPath,
          runtimeDir: config.runtimeDir,
          image: rt.image,
        });
        await runtime.prepare();
      },
    },
  ];
}

if (import.meta.main) {
  const yes = process.argv.includes('--yes') || process.argv.includes('-y');
  const io = {
    say: (line: string) => console.log(line),
    async confirm(question: string) {
      if (yes) return true;
      if (!process.stdin.isTTY) {
        console.log('Run it in Terminal to answer, or add --yes to go ahead without asking.');
        return false;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question(`${question} [Y/n] `)).trim().toLowerCase();
      rl.close();
      return answer === '' || answer === 'y' || answer === 'yes';
    },
  };
  try {
    if (process.platform !== 'darwin' || process.arch !== 'arm64')
      throw new SetupProblem('Annex needs a Mac with Apple silicon (M1 or newer).');
    console.log('Annex Preview setup');
    console.log('');
    const result = await runSetup(previewSteps(), io);
    if (result.cancelled) process.exitCode = 1;
  } catch (error) {
    console.error('');
    console.error(`Setup stopped: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Nothing half-done is kept. Fix the problem above, then run: bun run setup');
    process.exitCode = 1;
  }
}
