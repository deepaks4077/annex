# Using Annex

## Every day

- **Start:** open Terminal, then run `cd Annex` and `bun run preview`. Your browser opens Annex.
- **Open it again** (if you closed the browser tab while it's running): in another Terminal window,
  run `cd Annex` and `bun run open`.
- **Quit:** press **Ctrl-C** in the Terminal window where it runs.

## Updating

When there's a new version, quit Annex, then:

```sh
cd Annex
git pull
bun install
bun run setup
bun run preview
```

Your conversations, settings, Alex's computers and your keys are kept. The account menu (bottom
left) shows which version you have, for example "Annex Preview 0.1.0 (a1b2c3d)".

## Your keys

Annex needs a key from an AI service (OpenRouter) to work. A TinyFish key for web search is
optional. You pay those services for what you use, and Annex's setup lets you set spending limits.

You add keys inside Annex (during setup, or **Change key…** in the account menu). They're saved in
your Mac's **Keychain**, under the names `AlexAgent – OpenRouter` and `AlexAgent – TinyFish`. Annex
shows only their last 4 characters, never writes them anywhere else, and sends each one only to its
own service. macOS may ask once whether Annex (shown as `bun`) may use the Keychain; choose
**Always Allow**.

## Privacy

- Everything stays on your Mac: your conversations, settings and Alex's computers.
- Annex sends nothing to its makers: no usage data, no crash reports, no update checks.
- What you send in a conversation goes to the AI service you set up (OpenRouter). Web searches go to
  TinyFish, if you turn search on. Their own privacy terms apply.
- The full privacy notice is in the account menu.

## Where things are on your Mac

- Conversations and settings: `~/Library/Application Support/AlexAgent`
- Alex's computers: `~/Library/Caches/aart`
- Copies of folders you share: `~/Library/Application Support/AlexAgent Staging`
- What setup downloaded (the program that runs Alex's computer, and its Linux system):
  `~/Library/Caches/AlexAgent`. If macOS or a cleaning app empties it, Annex says so; run
  `bun run setup` again and it puts back only what's missing.

## Removing Annex

In Annex, choose **Settings → About → Remove all Annex data**. It deletes your conversations,
Alex's computers, the folder copies and the keys Annex saved, then stops. Then delete the `Annex`
folder you cloned, and `~/Library/Caches/AlexAgent`.

## Help

Something wrong, or a question? Open an issue at https://github.com/deepaks4077/annex/issues. Say
which macOS version you have and which Annex version (from the account menu), and paste
**Copy details** if a setup screen offers it. Replies may be slow.

If you find a safety problem, please don't post it in an issue. Report it privately to the person
who gave you access to this repository.
