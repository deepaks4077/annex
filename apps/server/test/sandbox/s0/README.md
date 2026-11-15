# S0 runtime probes

Measures the candidate VM runtimes (smolvm, microsandbox) driven from Bun, used to choose smolvm
as the sandbox runtime. These are scripts, not `bun test` tests:
they need real VMs, network and a few minutes.

```sh
bun apps/server/test/sandbox/s0/run.ts [smolvm|microsandbox|all] [--keep]
```

| File                   | What it does                                                                                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run.ts`               | fetch → probe → cleanup (`--keep` keeps the downloaded binaries)                                                                                                |
| `fetch.ts`             | Downloads the pinned archives into `$TMPDIR/alexagent-s0/dl/` and checks their sha256                                                                           |
| `probe.ts`             | All probes, or `--only cold,pause,cancel,net,live,mounts,crash,conn`. Prints Markdown tables                                                                    |
| `cleanup.ts`           | Removes every VM, the runtime folder `~/Library/Caches/AlexAgent/rt`, the scratch folder (`--all` also removes the binaries) and runtime leftovers in `$TMPDIR` |
| `drivers.ts`, `lib.ts` | Thin CLI drivers and helpers                                                                                                                                    |

**What it touches:**

- Files go only in `$TMPDIR/alexagent-s0/` and `~/Library/Caches/AlexAgent/rt/`.
- The runtimes are spawned with an explicit minimal environment; nothing from the host environment reaches a VM.
- Network tests contact `example.com`, `example.org`, `www.iana.org`, `1.1.1.1` and `8.8.8.8`, plus your router and a listener the script opens on your Mac. All of those except the allowed sites are expected to be blocked.
