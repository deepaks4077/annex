# Contributing to Annex

Thanks for helping. This page is about working on Annex's code. To install and use Annex, see the
[README](README.md) and [USING.md](USING.md).

## Getting started

You need what the README lists (an Apple-silicon Mac with macOS 27 or later, Bun 1.4.4 and git).
Then:

```sh
bun install
bun run setup
bun run dev
```

Without an AI key, scripted test replies are available only in `bun run dev` and tests.
`bun run start` and `bun run preview` need an OpenRouter key to chat and never offer those test
models.

## Proposing a change

1. Make the change on a branch of your own, with tests for what it changes.
2. Run `bun run check` (typecheck, lint, format check and tests, the same as CI) and make it pass.
3. Open a pull request against `main`, saying what changed and why, in plain words.

## Commands

| Command           | What it does                                                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun install`     | Install dependencies and the git hooks                                                                                                                                            |
| `bun run setup`   | Fetch and check the sandbox program and Linux system, and prepare the sandbox. `--yes` skips the question                                                                         |
| `bun run preview` | Build the web app, start it, and open the browser signed in. Keys: only those saved in the app (`ALEXAGENT_SECRETS=app`)                                                          |
| `bun run dev`     | Server (port 4317) and web app with live reload. Data in `~/Library/Application Support/AlexAgent Dev/data`; keys from environment variables (`ALEXAGENT_SECRETS`, default `env`) |
| `bun run start`   | Build the web app and serve everything from port 4317. Default data folder; keys from the environment, then the Keychain                                                          |
| `bun run open`    | Open the running app in the browser, signed in                                                                                                                                    |
| `bun test`        | Run every test, including the `kill -9` crash test                                                                                                                                |
| `bun run check`   | Typecheck, lint, format check and tests (the same as CI)                                                                                                                          |
| `bun run format`  | Fix formatting                                                                                                                                                                    |
| `bun run build`   | Build the web app into `apps/web/dist`                                                                                                                                            |

The git hooks check formatting and lint before each commit, and run the typecheck and tests before
each push. They also refuse a commit whose files or message hold something shaped like a real key
(an API key, a token, a private key). With [gitleaks](https://github.com/gitleaks/gitleaks)
installed (`brew install gitleaks`), that check knows many more kinds of key. Made-up keys in tests
should say so, for example `TESTKEY` or `FAKE` in the value.

Without an AI key, scripted test replies are available only in `bun run dev` and tests.
`bun run start` and Preview require an OpenRouter key to chat and never offer those test models.

## The sandbox

Commands run in a real Linux sandbox (a small virtual machine, smolvm 1.34.1) on your Mac. `bun run
setup` fetches the sandbox program and the Linux system once into one folder that every copy of the
repository uses: `ALEXAGENT_CACHE_DIR` if set; else `~/Library/Application Support/AlexAgent Dev/`
on a Mac that already has them there; else `~/Library/Caches/AlexAgent`. See
`apps/server/test/sandbox/README.md` for the scripts it runs and the real-VM tests. Without them the
app uses a pretend sandbox and says so when it starts (`sandbox: real` or the reason it isn't).

Deleting a conversation in the app removes its sandbox. `~/Library/Caches/aart/` can be deleted
while the app isn't running; the sandboxes in it are then lost, but your folders and conversations
aren't.

## Layout

```
apps/server        Bun + Hono server
  scripts/           setup, preview and release scripts
  src/harness/       the only code that uses Pi Durable
  src/conversations/ create, list, rename, send, stop, delete, recovery
  src/http/          routes, live updates (SSE), local-only checks
  src/runtime/       the only code that uses Bun-specific APIs
apps/web           React + Vite browser app (Studio, in the Paper look)
packages/protocol  types and validation shared by the server and the browser
```

## Settings (environment variables)

| Variable                                   | Default                                                                                                                                                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALEXAGENT_PORT`                           | `4317`                                                                                                                                                                                                                            |
| `ALEXAGENT_DATA_DIR`                       | `~/Library/Application Support/AlexAgent`                                                                                                                                                                                         |
| `ALEXAGENT_SECRETS`                        | `keychain`: environment variables, then the Keychain (including earlier hand-made items). `app`: only the Keychain items saved in the app. `env`: only `OPENROUTER_API_KEY` / `TINYFISH_API_KEY`. `none`                          |
| `ALEXAGENT_SPEED` / `ALEXAGENT_SLOW_SPEED` | Scripted model speed in tokens per second: `60` / `8`                                                                                                                                                                             |
| `ALEXAGENT_IDLE_CLOSE_MS`                  | `600000`: close quiet conversations after 10 minutes                                                                                                                                                                              |
| `ALEXAGENT_SANDBOX`                        | Which sandbox runs commands. Unset: the real one if it is fetched and checks out, else the pretend one (the log says why). `real`: always the real one (refuses to start without it). `fake`: the pretend one, which runs nothing |
| `ALEXAGENT_RUNTIME_DIR`                    | `~/Library/Caches/aart`: the sandboxes themselves (kept short: macOS limits the paths inside it)                                                                                                                                  |
| `ALEXAGENT_CACHE_DIR`                      | Where `bun run setup` keeps the sandbox program and Linux system (see "The sandbox" above)                                                                                                                                        |
| `ALEXAGENT_SMOLVM_DIR`                     | `<cache folder>/smolvm-1.34.1`: the sandbox program                                                                                                                                                                               |
| `ALEXAGENT_IMAGE_DIR`                      | `<cache folder>/images`: the sandbox's Linux system                                                                                                                                                                               |
| `ALEXAGENT_TOOL_TIMEOUT_MS`                | `600000`: time limit for one step (command)                                                                                                                                                                                       |

## The README screenshot

`.github/assets/annex-conversation.png` is made with a development-only script that starts a
throwaway Annex with one made-up conversation:

```sh
bun run build
bun apps/server/scripts/demo-conversation.ts --port 4428
```

It keeps everything in `/tmp/annex-demo` (removed when you press Ctrl-C), uses a fake key held in
memory and a pretend OpenRouter inside the script (no network, no cost, no Keychain), and needs
`bun run setup` done first. Its made-up home contains `Documents/Receipts`, displayed as
`~/Documents/Receipts`; your own home and folders are never used for conversation data.
Open the link it prints in a separate browser profile, choose the
conversation and **Review changes**, and take the screenshot at 1440x900 at 2x in the light theme.
It isn't a package script, and `bun run start` and `bun run preview` never use it.
