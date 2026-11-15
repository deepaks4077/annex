# Installing Annex

These are the steps to install and start Annex on a Mac. They're written for an AI coding agent
(Claude Code, Codex or similar) installing it for someone, and they work just as well for a person
typing the commands.

**Agents:** follow the steps in order. Do only what they say, and talk to the person in plain words.

## Rules

- **Never ask for, read, type, paste or store an AI provider key** (OpenRouter, TinyFish or any
  other). The person adds their key themselves, in Annex's own setup screen. If they offer you one,
  tell them to keep it and add it in Annex instead.
- **Never use `sudo`.** Nothing here needs it.
- **Install Bun only with its official installer** (step 3), and only after the person says yes.
- **Run `bun run setup --yes` only after the person has seen what it downloads and said yes**
  (step 5).
- If a step fails, stop, show the person the message, and point them to the Issues page:
  https://github.com/deepaks4077/annex/issues

## 1. Check the Mac

Annex needs a Mac with Apple silicon (M1 or newer) and macOS 27 or later.

```sh
sysctl -n hw.optional.arm64   # must print 1
sw_vers -productVersion       # must be 27 or higher
```

If either check fails, stop and tell the person plainly: "Annex needs a Mac with Apple silicon and
macOS 27 or later, and this Mac doesn't have that." Don't try to work around it.

`git` must work too (`git --version`). If it doesn't, ask the person to run
`xcode-select --install` and press **Install** in the window that opens, then carry on.

## 2. Get the code

The repository is private for now: the person needs access to it and must be signed in to GitHub
(for example with `gh auth login`). Clone it into a folder called `Annex`, then work inside it:

```sh
git clone https://github.com/deepaks4077/annex.git Annex
cd Annex
```

If the clone is refused, tell the person they need access to the repository and to be signed in to
GitHub, then stop.

## 3. Bun 1.4.4

Annex runs on Bun 1.4.4. Check whether it's there:

```sh
bun --version   # or: ~/.bun/bin/bun --version
```

If it prints `1.4.4`, go on. If not, **ask the person first** ("Annex needs Bun 1.4.4, the program
that runs it. May I install it with Bun's official installer from bun.sh?"). Only if they say yes:

```sh
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"
```

The installer puts Bun in `~/.bun/bin`. In your own shell, use `~/.bun/bin/bun` or add that folder
to `PATH` for the next commands. The person's own Terminal finds it after they open a new window.

## 4. Install the parts Annex uses

```sh
bun install
```

## 5. Set up Alex's computer

Alex works in a small Linux computer inside the Mac. Setup downloads it and prepares it. First run
setup without `--yes`:

```sh
bun run setup
```

When nobody can answer its question, it prints its plan, says "Nothing was changed." and stops
(with exit code 1; that's expected). Show the person the plan **as setup printed it**: what it will
do, how much it downloads and from where (for example smolvm, about 41 MB from github.com, and
Alex's Linux system, about 97 MB from GitHub Container Registry), and that it uses about 1 GB of
disk. Then ask: "OK to download and set this up?"

Only if they say yes:

```sh
bun run setup --yes
```

It takes a few minutes and ends with "Setup is finished". If it says everything is already done,
go on.

## 6. Start Annex

`bun run preview` keeps running for as long as Annex is open (Ctrl-C in its window quits it). Start
it so it keeps running after you reply: in its own Terminal window, or as a background process that
lasts. If you can't keep a process running, ask the person to open Terminal and run
`cd Annex && bun run preview` themselves.

```sh
bun run preview
```

It builds the app, starts it and opens the person's browser already signed in. If the browser
doesn't open, or the person closed it, they can run this in another Terminal window:

```sh
cd Annex
bun run open
```

`bun run open` opens the browser signed in. To get a link instead (to give the person), run
`bun apps/server/src/cli.ts open --print`. The link works once and only on this Mac; don't save it.

## 7. Check it worked

- `bun run preview` printed "Annex is open in your browser" (or the link) and is still running.
- The browser shows Annex's first setup screen, **Meet Alex**.

Then tell the person what's next, in their own words if you like: "Annex is open. Its setup screens
take about 3 minutes: you'll add your OpenRouter key there (I won't see it), set spending limits and
pick a name for Alex. To start Annex again later, open Terminal and run `cd Annex` and
`bun run preview`."

For everyday use, updating and removing Annex, see [USING.md](USING.md).
