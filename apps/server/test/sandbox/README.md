# Sandbox tests

Plain `bun run check` runs everything here without a VM: the real-VM tests skip.

## Real-VM tests (opt-in)

They use the pinned smolvm and the pinned sandbox image from one shared per-user
folder, outside any repo, so every checkout and worktree uses the same copies:
`ALEXAGENT_CACHE_DIR` if set; else `~/Library/Application Support/AlexAgent Dev/` where smolvm
already is (outside `~/Library/Caches`, which macOS may purge); else `~/Library/Caches/AlexAgent`
(what `bun run setup` fills on a new Mac). Nothing is installed globally: no sudo, no PATH change,
no Gatekeeper or xattr change. Finer overrides: `ALEXAGENT_SMOLVM_DIR` (the smolvm folder) and
`ALEXAGENT_IMAGE_DIR`. `bun run setup` runs steps 1 and 2 below and then prepares the sandbox.

1. Fetch smolvm once. This downloads smolvm 1.34.1, checks its sha256 (and refuses on a
   mismatch), and unpacks the whole tarball into `smolvm-1.34.1/` (about 110 MB). If a copy is
   there and matches its pinned `checksums.txt`, it does nothing.

   ```sh
   bun apps/server/test/sandbox/fetch-smolvm.ts
   ```

2. Fetch the base image and build the sandbox image once.
   - `fetch-image.ts` downloads `python:3.12-slim` (Debian 13, linux/arm64) by its pinned
     digest from Docker Hub, checks every blob, and writes a reproducible archive whose sha256
     is pinned too: `images/<manifest digest>.tar` (44 MB), with a `.sha256` next to it.
   - `build-image.ts` boots a throwaway VM from it, with network allowed only to Debian's
     package servers and PyPI. It installs the pinned ripgrep, git, Tesseract's English data
     and LiteParse, checks their files by sha256, and writes base + one extra layer as the
     sandbox image (`SANDBOX_IMAGE_PIN`, 97 MB). Then it boots that image with the network off
     and checks that `rg`, `git` and `lit` run. `--remove sha256:<manifest digest>` deletes
     only that older image.

   Tests and sandboxes never contact a registry: each runtime folder packs the archive
   locally (`smolvm pack create`) the first time.

   ```sh
   bun apps/server/test/sandbox/fetch-image.ts
   bun apps/server/test/sandbox/build-image.ts
   ```

3. Run the tests:

   ```sh
   ALEXAGENT_REAL_VM=1 bun test apps/server/test/sandbox/real-
   ```

   - `real-contract.test.ts`: the shared SandboxManager contract suite against the real manager.
   - `real-tool-output.test.ts` checks saved command output in the real VM, including permissions,
     survival across restarts, Reset, limits, cancellation, and cleanup. Test 6 needs permission
     to pause a VM. To run the output tests where VM snapshots are unavailable, use:

     ```sh
     ALEXAGENT_REAL_VM=1 ALEXAGENT_SKIP_VM_PAUSE=1 bun test apps/server/test/sandbox/real-tool-output.test.ts
     ALEXAGENT_REAL_VM=1 bun test apps/server/test/sandbox/real-contract.test.ts --test-name-pattern 'full command output'
     ```

   - `real-shared.test.ts` checks binary stdin and stdout, the download cap and cancellation,
     pauses during downloads, and cleanup when the guest cannot isolate each command in its
     own cgroup. It also checks timer catch-up and cleared notices across restarts, `~/shared`
     ownership and lifetime, disk headroom and space reclaimed by trim, and the read-only
     hand-over mount and its handling of symbolic links and hard links.
   - `real-done.test.ts`: the stage 2 "Done" checks 3, 4, 5, 12 and 14.
   - `real-recovery.test.ts`: Done 7 (capacity), 8 (quit and reopen), 9 (failed wake-up),
     10 (low disk) and 11 (crash tidy-up, with `crash-worker.ts` as the app that gets
     `kill -9`'d).
   - `real-network.test.ts`: Done 13 (network presets).
   - `real-pdf.test.ts`: the PDF tools in the image (`lit parse`, OCR offline,
     `lit screenshot`), network off.
   - `real-pdf-read.test.ts`: PDF reading through the agent's `read` tool (text, page
     pictures through Photon, OCR, the limits), fixture PDFs mounted read-only, network off.
   - `real-app.test.ts`: build step 5. The stage 2 scenario on the real manager, and `kill -9`
     of the app while a command runs in a VM and during the merge.

   `watch-connections.ts` runs any command while sampling every network connection smolvm
   holds, and fails if one goes to a registry:

   ```sh
   bun apps/server/test/sandbox/watch-connections.ts -- env ALEXAGENT_REAL_VM=1 bun test apps/server/test/sandbox/real-
   ```

   Measurements are printed with a `[measure]` prefix.

   Each file uses a throwaway runtime folder, `/tmp/aart-t-<6 chars>`, with data and
   scratch folders under `$TMPDIR`. When the
   file finishes it removes its VMs and all of those folders. Network stays off except
   in the approved checks (example.com; PyPI in Done 13).

4. Remove the development copies:

   ```sh
   bun apps/server/test/sandbox/fetch-smolvm.ts --remove   # only smolvm-1.34.1/
   bun apps/server/test/sandbox/fetch-image.ts --remove    # only the pinned base image and its .sha256
   bun apps/server/test/sandbox/build-image.ts --remove    # only the sandbox image and its .sha256
   ```

## S0 probes

`s0/` holds the S0 runtime comparison that chose smolvm. See `s0/README.md`.
