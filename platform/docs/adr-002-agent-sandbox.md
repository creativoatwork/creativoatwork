# ADR-002 — gVisor as the agent sandbox boundary

**Status:** recommended, pending operator approval. Not installed, not tested.
**Date:** 2026-12-13
**Supersedes:** the assumption in ADR-001 §5 and `docs/m3b-security-acceptance.md` §5 that Unix
permissions are an acceptable boundary for untrusted agent execution.

## 1. The problem

ADR-001 isolates agents with Unix permissions: a separate `dam-agent` uid, a workspace it owns, and
`iptables` blocking the metadata server for that uid. That stops an agent wandering into `/etc` by
accident. It does not stop hostile code.

Unix permissions are not a sandbox because:

- **The kernel is shared.** A local privilege escalation in the host kernel is an escape from every
  control at once, and the agent runs with an unusually large syscall surface (Node, git, browsers).
- **The agent shares the host filesystem namespace.** Anything world-readable is readable. A single
  misconfigured file — a token in `/tmp`, a log with a credential, a world-readable supervisor config —
  is enough.
- **`/proc` is shared.** Process inspection, `/proc/<pid>/environ`, and ptrace attempts are governed by
  permissions rather than by an architecture.
- **The metadata block is one rule.** If it fails to apply, the agent reaches the token endpoint, and
  the only thing left is the operator binding.

The requirement is explicit: the agent must not obtain supervisor credentials, metadata tokens, host
privileges, or access to other applications. That is a claim about a boundary, and a uid is not a
boundary.

## 2. Options compared

| Option | Boundary | Host kernel exposed | Compatibility risk | Operational complexity | Cost |
|---|---|---|---|---|---|
| Unix permissions only (current) | None | Fully | None | None | $0 |
| seccomp + namespaces (nsjail, bubblewrap) | Syscall filter + namespaces | Yes, filtered | Low | Low | $0 |
| Rootless Podman/Docker, no sandbox runtime | Namespaces + cgroups | Yes | None | Low | $0 |
| **gVisor (`runsc`)** | **User-space kernel implementing syscalls** | **No — syscalls are serviced away from the host kernel** | Medium: some syscalls missing, `/proc` synthetic, Chromium needs `--no-sandbox` | Medium | Free; ≈10–20% CPU overhead |
| Kata Containers | VM per container (own kernel) | No | Low | High — needs nested virtualisation | Higher: extra kernel per pod |
| Firecracker microVM | VM per workload (own kernel) | No | Low | Very high on GCE — needs KVM/nested virtualisation on specific machine types | Higher |

**Why not Firecracker or Kata.** Both give a stronger boundary than gVisor — a separate kernel — but
both need hardware virtualisation inside the VM. Compute Engine permits nested virtualisation only on
particular machine families and images, which turns a $0.067/hour VM into a larger, special-cased one
plus KVM tooling to maintain. The marginal security gain over gVisor does not pay for that on a
single-tenant worker whose only untrusted workload is an agent process.

**Why not seccomp alone.** A syscall filter narrows the surface but the host kernel still services the
calls that pass. That is a reasonable defence against bugs, not against an adversary.

## 3. Decision

**Run each agent invocation inside gVisor (`runsc`), one sandbox per invocation.**

```
VM (trusted supervisor uid)
 └── runsc sandbox          ← new boundary
      ├── agent process (node / opencode / codex / claude)
      ├── /workspace  (bind mount, read-write, the only host path)
      └── synthetic /proc, /sys, /tmp
```

Consequences that matter for the requirements:

| Requirement | How gVisor delivers it |
|---|---|
| No supervisor credentials | The supervisor's files are **not mounted at all**, so they are absent rather than unreadable |
| No metadata identity token | Two layers: the host `iptables` block (must also cover `FORWARD`, see §5), and the sandbox's network stack, which does not route link-local unless told to |
| No host privileges | The agent's syscalls are serviced by the sandbox kernel; a "root" inside the sandbox is not root on the host |
| No access to unrelated resources | Only the workspace is mounted; no Docker socket, no `/var/run`, no host `/proc` |
| Process isolation | The sandbox has its own PID namespace; host processes are not visible |
| Resource limits | Container limits (`--memory`, `--cpus`, `--pids-limit`) replace or complement `systemd-run` |

## 4. Compatibility

The risk is concrete and must be gated, not assumed. Before any agent runs under gVisor, the worker
image must demonstrate, inside the sandbox:

| Tool | Expected | Risk |
|---|---|---|
| `node` + `npm install` | Works | Low. Well-trodden path. |
| `tsc`, `vitest` | Works | Low |
| `git` (clone, commit, fetch) | Works | Low; needs egress to the allowlist |
| `opencode` / `codex` / `claude` | Works — Node CLIs | Low to medium: they spawn subprocesses and may probe `/proc` |
| `playwright` / Chromium | Works with `--no-sandbox` | **Medium.** Chromium's own sandbox needs user namespaces gVisor does not fully emulate, so its sandbox is disabled. |
| Docker-in-agent | **Not supported, by design** | No socket is mounted |

**The Chromium trade, stated plainly.** Running Playwright under gVisor means disabling Chromium's own
sandbox, which normally protects against malicious web content. The gVisor boundary replaces it at a
coarser level: the browser is still confined to the sandbox, so a browser exploit reaches the sandbox
kernel rather than the host. That is a real reduction in one layer and a real increase in another, and
an application that tests untrusted web content should be treated as higher risk accordingly.

If a tool proves incompatible, the answer is **not** to fall back to Unix permissions silently. The
options are: keep that application on a separate worker with an explicit operator acknowledgement
recorded in its registration, or wait for compatibility. A silent downgrade would make the security
documentation false.

## 5. The subtlety that will bite: metadata from inside a container

A process inside a container with bridge networking reaches `169.254.169.254` by a **forwarded** packet.
The host's `iptables -m owner --uid-owner dam-agent` rule matches `OUTPUT` only, so it does **not**
cover container traffic. Without an additional rule the agent can fetch its own worker's identity token
from inside the sandbox, and every other control here would still pass.

Required, in addition:

```
iptables -I FORWARD -d 169.254.169.254 -j REJECT
iptables -I DOCKER-USER -d 169.254.169.254 -j REJECT   # if Docker's chains exist
```

and a test *from inside the sandbox*, not from the host — `docs/m3b-security-acceptance.md` S3 must be
re-run with the sandbox as the source, and the mutation test must remove the `FORWARD` rule, not the
owner rule, to prove which one is doing the work.

This is exactly the class of mistake the review asked about: a rule that exists, looks right, and
guards nothing.

## 6. Cost

| Item | Effect |
|---|---|
| gVisor licence | $0 |
| CPU overhead | ≈10–20% on syscall-heavy work. At moderate usage (120 h/month) that is roughly **$0.80–1.60/month** per application, because runtime is what is billed |
| Memory overhead | ≈100–200 MiB per sandbox, inside the same VM — no new instance needed |
| Operational | Installing `runsc`, pinning its version, and a compatibility gate in the image build |

Cheaper than the next VM size up, and it does not change the instance count.

## 7. What this does not solve

- **A compromised worker VM is still a compromised worker.** gVisor protects the host from the agent,
  and the host from other agents; it does not protect one application from another — that is the
  project/VM boundary.
- **The egress allowlist is still per VM.** Inside the sandbox the agent reaches what the VM reaches. A
  per-sandbox egress policy needs a proxy, which is a later step.
- **Nothing here is verified yet.** This document is a recommendation, and every claim in §3 is a design
  intent until `docs/m3b-security-acceptance.md` runs with the sandbox in place.

## 8. Acceptance for this decision

| # | Check | Status |
|---|---|---|
| G1 | `runsc` installed and pinned in the image | Not done |
| G2 | Agent runs as a sandbox process; host uid separation remains as defence in depth | Not done |
| G3 | Metadata unreachable **from inside the sandbox** (all three variants) | Not done |
| G4 | Mutation: removing the `FORWARD` rule makes G3 succeed; restoring it makes G3 fail | Not done |
| G5 | Supervisor files are absent from the sandbox mount table, not merely unreadable | Not done |
| G6 | Toolchain compatibility: node, npm, tsc, vitest, git, and all three CLIs | Not done |
| G7 | Playwright with `--no-sandbox`, recorded as a known trade | Not done |
| G8 | Memory and PID limits enforced inside the sandbox | Not done |
