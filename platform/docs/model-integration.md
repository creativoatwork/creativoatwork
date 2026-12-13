# Model integration architecture

How an agent invocation reaches DeepSeek, Codex or Claude, what each provider is allowed to do, and
what is deliberately not connected yet. The executor contract is implemented in
`src/agents/command-executor.ts`; this document is the operational half.

**Nothing here is connected.** No provider credential exists, no real agent has run, and the commands
below were not executed. The CLI flags are recorded as *targets to verify* at M3-B, because CLI
surfaces drift and a document that asserts a flag works is a document that will be wrong.

## 1. The wire contract (already implemented)

The platform never parses prose. Every invocation is one process with:

- **stdin:** a JSON object `{role, applicationId, cloudProjectId, taskId, attempt, prompt, context}`.
- **stdout:** exactly one JSON object:

```json
{
  "verdict": "approved",
  "output": "one paragraph",
  "findings": ["…"],
  "changedFiles": ["src/x.ts"],
  "artifactRef": "artifact://…",
  "usage": { "inputTokens": 1234, "outputTokens": 567, "source": "provider-reported" }
}
```

Anything else is a `provider-contract-violation` and is **not retried** — repeating a call that returns
prose spends money to learn the same thing. That rule is tested.

Because the prompt travels on stdin, a prompt containing shell metacharacters is inert. Because the
executor passes a constructed environment rather than the platform's own, a provider cannot read the
control plane's configuration.

## 2. Why a shim per provider, rather than calling the CLI directly

Each provider's CLI has its own output mode, its own idea of "non-interactive", and its own usage
reporting. Rather than teaching the executor three dialects, each provider gets a small shim
(`dam-agent-<provider>`) that:

1. reads the invocation JSON from stdin;
2. runs the provider CLI non-interactively with a timeout;
3. captures `git diff --stat` and `git status --porcelain` before and after, producing `changedFiles`
   as **observed fact** rather than self-report;
4. parses usage if — and only if — the CLI emitted real numbers;
5. writes the contract JSON to stdout.

The shim is part of the worker image, versioned with it, and is the only thing the executor invokes.
That keeps `CommandAgentExecutor` generic and puts provider-specific knowledge where it can change
without touching the orchestrator.

## 3. Providers

### 3.1 OpenCode / DeepSeek — the implementer

| Aspect | Target |
|---|---|
| Auth | `DEEPSEEK_API_KEY` in the application's Secret Manager, injected into the worker's environment per invocation |
| Invocation | `opencode run --model deepseek/<model>` with the prompt on stdin (verify flags at M3-B) |
| Permissions | Read-write workspace. It is the role that edits code. |
| Working directory | The task workspace, branch `dam/<taskId>` |
| Timeout | `min(configured, remaining task duration budget)`; default 30 minutes |
| Usage | DeepSeek's API reports tokens; the shim captures them per call if the CLI exposes them, otherwise `unreported` |
| Termination | SIGTERM to the process group, SIGKILL after 10s |
| Network | The worker's egress allowlist must include the DeepSeek API host |

The implementer is the role most exposed to hostile repository content, and also the one whose abuse
is least useful: it can write in one sandbox and push to one branch.

### 3.2 OpenAI Codex — the adversarial reviewer

| Aspect | Target |
|---|---|
| Auth | `OPENAI_API_KEY` in the application's Secret Manager |
| Invocation | `codex exec` (non-interactive) with the contract on stdin |
| Permissions | **Read-only workspace.** The engine already refuses a write-capable invocation against a read-only workspace, and the worker mounts it read-only for this role. |
| Timeout | 15 minutes; a review that takes longer is not a review |
| Usage | Codex reports token usage in its JSON mode; parse it, otherwise `unreported` |
| Independence | The router refuses a reviewer whose provider equals the implementer's. Codex ≠ DeepSeek, by construction. |
| Output requirement | `artifactRef` must be non-null; an approval with no record is recorded as a failure |

### 3.3 Claude Code — architecture and independent verification

| Aspect | Target |
|---|---|
| Auth | `ANTHROPIC_API_KEY` in the application's Secret Manager |
| Invocation | `claude -p` with `--output-format json` (verify at M3-B) |
| Permissions | Read-only for `verifier`; read-only too for `architect`, which produces artifacts not code |
| Timeout | 20 minutes |
| Usage | Claude reports usage in JSON; used when present |
| Tools | Explicitly restricted to read-only tools. Escape hatches such as
`--dangerously-skip-permissions` are **forbidden** in this image: they convert a read-only reviewer
into a shell in the sandbox. |

### 3.4 QA tooling — no model

`provider: 'none'`. It runs project commands (`npm test`, `playwright test`) and produces exit codes.
Routing a test run through a language model would add a way to be wrong and no way to be more right.

### 3.5 Security — Codex, with a deterministic floor

The security agent reviews diffs and dependency manifests through Codex, but the `security` gate is
also fed by deterministic scanners (dependency audit, secret scan). A model's opinion is a finding; an
executed scanner is evidence. Only the latter can satisfy the gate.

## 4. Environment isolation

Every invocation receives exactly:

```
PATH, HOME=<workspace>, NO_COLOR=1, CI=1
+ the secret names that invocation was authorized for, injected by the runtime
```

Never the platform's environment, never `process.env`, never another application's secrets. There is a
test that sets a variable in the parent and asserts the child cannot see it.

Secrets arrive as environment variables rather than files because a file survives a snapshot; a
variable dies with the process. The one exception is the git credential helper, which is a short-lived
token written to a `0600` file and removed when the invocation ends.

## 5. Usage accounting — the honest version

| Provider | Reports tokens? | Consequence |
|---|---|---|
| DeepSeek API | Usually, via the shim's JSON parse | Cost can be computed if prices are configured |
| Codex | In JSON mode | Same |
| Claude Code | In JSON mode | Same |
| Any CLI that does not | No | Recorded as `source: 'unreported'`, cost `null` |

`unreported` is **not zero**. `budget/guard.ts` refuses to enforce a configured cost ceiling while any
row is unpriced, because a ceiling that silently does not bind is worse than no ceiling. The practical
controls for unreported usage are the duration ceiling and the attempt limit, both of which are exact.

Per-application model keys mean a leaked key spends money for one application. It does not reach another
application's data, because the key is a model credential and the data boundary is the sandbox.

## 6. Termination

| Trigger | Action |
|---|---|
| Timeout | SIGTERM to the process group, SIGKILL after 10s, recorded as `provider-timeout` (retryable) |
| Caller abort | SIGKILL to the process group |
| Budget exhaustion after a call | Task suspended; no new invocation |
| Task suspended by an operator | The in-flight invocation is aborted at the next check; the lease is released |
| Worker stopped | VM termination kills the group with it |

**Process groups, not child pids.** An agent CLI that shells out leaves grandchildren; killing only the
direct child leaves them running, and an orphaned build watcher outlives the task invisibly. The
executor spawns `detached` and signals the negative pid, and a test spawns a grandchild that outlives
its parent unless the group is killed.

## 7. Non-interactive safety

An agent CLI in interactive mode will wait for input in a sandbox with no terminal. All invocations are
non-interactive, with a stdin that is closed after the prompt. If a CLI blocks anyway, the timeout ends
it — which is the correct outcome for a provider that cannot run unattended.

## 8. What is explicitly not done

- No production credentials are configured anywhere.
- No provider CLI is installed in the platform image yet; M3-B adds them, pinned by version and digest.
- The shims do not exist. `CommandAgentExecutor` is proven against shell scripts that honour the same
  contract, which is what makes the contract testable before the CLIs arrive.
- No cost ceiling is configured, because no prices are. That is deliberate: an operator supplies both
  together, with a source.
