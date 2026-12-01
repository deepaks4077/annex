# Annex

A private, local workspace on your Mac where your personal agents can do real work. Like an annex
off the side of your house 🙂

Today there's one agent, Alex. Give Alex a folder and a task in plain words, and Alex does the
work and shows you what changed.

![Annex: a new conversation, with a sidebar of conversations, Shared and the model picker at the top, and suggestions such as "Summarise a PDF" and "Tidy a folder of receipts"](.github/assets/annex-new-conversation.png)

- **Alex works on its own computer:** a small, separate one inside your Mac.
- **It works on copies of your folders.** Nothing of yours changes until you say so.
- **It asks before anything risky.**
- **It runs on your Mac,** and your keys stay in your Mac's Keychain.

**Status: early.** This is **Annex Preview**. Expect rough edges.

## Install

You need:

- a Mac with Apple silicon (M1 or newer) and macOS 27 or later;
- the Terminal app;
- `git` (if you don't have it, `xcode-select --install` installs it).

Open Terminal and run these, one at a time:

```sh
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"
git clone https://github.com/deepaks4077/annex.git Annex
cd Annex
bun install
bun run setup
bun run preview
```

After installing Bun, close Terminal and open it again before the next command. `bun run setup`
says what it will download and asks before it starts. `bun run preview` opens Annex in your browser,
and a few short screens get you started. You'll need an OpenRouter account for the AI model.

## Install with your AI agent

Paste this into Claude Code, Codex or a similar coding agent:

```text
Install Annex on my Mac: clone https://github.com/deepaks4077/annex.git and follow its INSTALL.md.
```

The agent clones Annex and follows `INSTALL.md` from your copy. It will:

- check that your Mac can run Annex;
- ask before it installs Bun;
- show you what setup downloads, and wait for your OK;
- start Annex and give you the link to open it.

It never asks for your AI key. You add that yourself in Annex's own setup screen.

## More

- [Using Annex](USING.md): every day, updating, privacy, help, and removing it.
- [Contributing](CONTRIBUTING.md): working on Annex's code.
- [Security](SECURITY.md) explains how to report a vulnerability privately.
- [Code of conduct](CODE_OF_CONDUCT.md) explains how we treat each other.

## Licence

Annex's own code is under the Apache License 2.0 (see [LICENSE](LICENSE)). If you share Annex or something built from it, keep the [NOTICE](NOTICE) file with it. The parts it downloads or
bundles, such as smolvm and the Linux system with its packages, keep their own licences; they're
listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Contact Information

Annex is a project from [Deepak Sharma](https://www.dsharma.me).
