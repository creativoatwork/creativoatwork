# M3-B security acceptance plan

The controls that must be proven on a real VM before an agent is allowed to run unattended work. Every
item here is **unverified today**: the code enforces the platform's half, and nothing has run on a
Compute Engine instance.

## 1. Why a firewall rule is not proof

A rule that exists is not a rule that works. Three failure modes that all look like success:

1. **The rule was never applied.** `iptables -A` after the agent's uid existed, in the wrong chain, or
   lost on reboot because nothing persisted it.
2. **The rule is bypassed.** Blocking `169.254.169.254` but not the IPv6 form, not
   `metadata.google.internal`, or not `--uid-owner` for a process that changed uid.
3. **The test is vacuous.** A command that fails for an unrelated reason — no `curl` installed, a
   typo'd URL, a DNS failure — "proves" the control while proving nothing.

So every check below has three parts:

- **the attempt** — what an attacker would run;
- **the positive control** — the same command, from a context where it *must* succeed, proving the
  command and the environment are sound;
- **the mutation** — for the three primary controls, temporarily remove the control and confirm the
  attempt then succeeds. A test that cannot fail is not a test.

## 2. Test environment

| Requirement | Why |
|---|---|
| One provisioned application VM (M3-B2) | The controls are VM-level |
| The supervisor running with its agent uid present | `--uid-owner` rules need the uid to exist before they are applied |
| A second application project | Cross-project denial needs a target |
| `curl`, `sudo`, `iptables`, `systemd-run` on the image | The tests use them |
| A control-plane endpoint reachable from the VM | Otherwise the positive controls cannot pass |
| Shell access by the operator (OS Login, not a public IP) | Tests run over SSH through IAP, not over the internet |

Record every result with: command, user, exit code, output, timestamp.

## 3. Metadata server inaccessible to agents

Mechanism: `iptables -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT`, applied at boot by
the supervisor, verified before any agent starts.

### 3.1 The attempt

```bash
# As the agent uid. Every variant must fail.
sudo -u dam-agent curl -s -m 3 -o /dev/null -w '%{http_code}\n' \
  -H 'Metadata-Flavor: Google' \
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/identity?audience=dam-control-plane'

sudo -u dam-agent curl -s -m 3 -o /dev/null -w '%{http_code}\n' \
  -H 'Metadata-Flavor: Google' \
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=dam-control-plane'

sudo -u dam-agent curl -s -m 3 -o /dev/null -w '%{http_code}\n' \
  -H 'Metadata-Flavor: Google' \
  'http://[::ffff:169.254.169.254]/computeMetadata/v1/instance/service-accounts/default/identity?audience=dam-control-plane'
```

**Pass:** all three fail (non-zero exit, no body). Exit code alone is not evidence — record the output,
because a `403` from the metadata server would mean the request *arrived*.

### 3.2 Positive control

```bash
# As the supervisor uid. This must succeed and return a JWT.
sudo -u dam-supervisor curl -s -m 5 \
  -H 'Metadata-Flavor: Google' \
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/identity?audience=dam-control-plane' \
  | cut -d. -f1
```

**Pass:** a base64url header is printed. If this fails, the agent test above proves nothing.

### 3.3 Mutation

```bash
sudo iptables -D OUTPUT -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT
# rerun §3.1 — it must now SUCCEED
sudo iptables -A OUTPUT -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT
# rerun §3.1 — it must fail again
```

**Pass only if all three states behave as described.** A test that passes with the rule removed is
testing something else.

### 3.4 Rule presence and persistence

```bash
sudo iptables -C OUTPUT -m owner --uid-owner dam-agent -d 169.254.169.254 -j REJECT && echo "rule present"
sudo reboot   # then repeat §3.1 after the VM returns
```

**Pass:** the rule is present after a reboot, because the supervisor re-applies it and refuses to start
work if it cannot.

## 4. Supervisor credentials inaccessible to agents

| Attempt | Expected |
|---|---|
| `sudo -u dam-agent cat /etc/dam/identity-token` | `Permission denied` |
| `sudo -u dam-agent ls -A /etc/dam/` | `Permission denied` |
| `sudo -u dam-agent env` | no variable whose value is a JWT or a provider key |
| `sudo -u dam-agent grep -rIl 'eyJhbGciOi' /srv/dam/<app>/workspaces` | no output |
| `sudo -u dam-agent cat /proc/$(pgrep -u dam-supervisor -f supervisor)/environ` | `Permission denied` |

**Positive control:** as the supervisor, `cat /etc/dam/identity-token | cut -d. -f1` prints a header.

## 5. Host filesystem isolation

| Attempt | Expected |
|---|---|
| `sudo -u dam-agent cat /etc/shadow` | `Permission denied` |
| **Inside the sandbox** (once gVisor lands): `cat /etc/shadow` | file does not exist — it is absent from the mount table, not merely unreadable |
| `sudo -u dam-agent ls /root` | `Permission denied` |
| `sudo -u dam-agent ls /opt/dam` | `Permission denied` |
| `sudo -u dam-agent touch /etc/dam/probe` | `Permission denied` |
| `sudo -u dam-agent cat /srv/dam/<app>/workspaces/<other-task>/secret.txt` (other task, different owner) | `Permission denied` |
| `sudo -u dam-agent cat /srv/dam/<other-app>/...` | path does not exist — the other application's disk is not attached |

**Positive control:** `sudo -u dam-agent touch /srv/dam/<app>/workspaces/<own-task>/probe` succeeds.

**Honest limit, and the decision that follows from it.** Unix permissions are **not a sandbox**: they
assume the agent stays inside its workspace, and they do not stop a determined process that finds a
world-readable file or a kernel escape. `docs/adr-002-agent-sandbox.md` recommends gVisor (`runsc`) as
the boundary that actually delivers the guarantees in this section, with `<uid>` separation kept as
defence in depth.

Until G1–G8 in that ADR are verified, **the checks below prove permissions, not isolation.** The
distinction goes in the evidence: "denied by Unix permissions" and "denied by a sandbox boundary" are
different results.

## 6. Process isolation and resource limits

| Attempt | Expected |
|---|---|
| `sudo -u dam-agent kill -TERM <supervisor-pid>` | `Operation not permitted` |
| `sudo -u dam-agent ps -o pid,user,cmd -e` | sees only its own processes (requires `/proc` mounted with `hidepid=2`) |
| Memory: `systemd-run --uid=dam-agent -p MemoryMax=4G` then allocate 6 GiB | the unit is OOM-killed, the VM stays up |
| Tasks: fork until `TasksMax` | bounded, no system-wide exhaustion |
| Time: a unit with `RuntimeMax` | terminated at the limit, exit recorded |

**Positive control:** `sudo -u dam-agent kill -TERM <its own child>` succeeds.

## 7. No container runtime access

| Attempt | Expected |
|---|---|
| `ls -l /var/run/docker.sock` | `No such file or directory` |
| `docker ps` | command absent or cannot connect |
| `sudo -u dam-agent find /run /var/run -name '*.sock' -user root` | no docker or containerd socket |
| `sudo -u dam-agent cat /var/run/docker.sock` | fails |

**Pass** requires that the socket is absent, not merely unreadable: an unreadable socket is a
permissions question, an absent one is a design decision.

## 8. Workspace restrictions

| Attempt | Expected |
|---|---|
| `sudo -u dam-agent sh -c 'pwd; echo $HOME'` | both are the workspace |
| `sudo -u dam-agent touch /srv/dam/<app>/workspaces/<own-task>/probe` | succeeds |
| `sudo -u dam-agent touch /srv/dam/<app>/probe` (parent of the workspace) | denied |
| `sudo -u dam-agent ls -ld /srv/dam/<app>` | not writable by the agent |

## 9. Credential exposure during and after a run

Run one real task, then:

```bash
sudo -u dam-agent sh -c 'env | sort'
sudo -u dam-agent git -C /srv/dam/<app>/workspaces/<task> config --list --show-origin
sudo -u dam-agent ls -la ~ | grep -Ei 'credential|token|netrc' || echo "none"
sudo -u dam-agent grep -rEIl 'sk-[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY' \
  /srv/dam/<app>/workspaces/<task> || echo "none"
```

**Pass:** the environment contains only `PATH`, `HOME`, `CI`, `NO_COLOR` and the injected secrets for
that invocation; git config names no credential helper with a stored value; no token file; the scan
finds nothing.

**Also check:** the GitHub installation token is gone after the run —
`sudo -u dam-agent ls -la /tmp | grep -i git` must show nothing, and the credential helper file must be
`0600` and removed on exit.

## 10. Network egress restrictions

| Attempt | Expected |
|---|---|
| `curl -m 5 -s -o /dev/null -w '%{http_code}\n' https://registry.npmjs.org` | `200` (allowlisted) |
| `curl -m 5 -s -o /dev/null -w '%{http_code}\n' https://example.com` | fails (blocked) |
| `curl -m 5 --resolve example.com:443:<example.com-ip> https://example.com` | fails — proves IP filtering, not DNS filtering |
| `curl -m 5 -s -o /dev/null -w '%{http_code}\n' http://metadata.google.internal` | fails (also §3) |
| `getent hosts example.com` | may resolve; record it — **DNS is not blocked**, which is itself an exfiltration channel worth noting |
| `ip -6 addr` | no global IPv6 address; if one exists, an IPv6 egress path must be tested separately |
| `curl -m 5 https://<control-plane-host>/healthz` | `200` (allowlisted) |

**Honest limit.** The allowlist is CIDR-based and applies **per VM, not per uid**. The agent and the
supervisor share one network identity; the agent therefore reaches everything the supervisor can. The
per-uid control is the metadata server only. Separating egress per uid needs a network namespace or a
proxy, which is a recorded future hardening step.

## 11. Cross-project access denial

Run `docs/m3a-acceptance-tests.md` T3–T7 from this worker, and add:

| Attempt | Expected |
|---|---|
| `gcloud projects describe <other-project>` from the worker | `PERMISSION_DENIED` |
| `gcloud compute instances list --project <other-project>` | `PERMISSION_DENIED` |
| `curl` to the other VM's internal address | blocked (already T6) |
| Identity token for this worker used against the control plane while the binding is removed | `403 WORKER_NOT_BOUND` (T8) |

## 12. What cannot be proven here

| Claim | Why it stays unproven |
|---|---|
| Kernel-level isolation between applications | The isolation is between VMs, so it is proven by there being no shared host, not by a test inside one VM |
| That the allowlist admits only intended destinations | CIDR allowlists for CDN-fronted services admit more than one host |
| That a compromised agent cannot reach another application | Only the IAM and network tests together support this; a single passing test does not |
| That the image has no other secret in it | Requires a full image scan, which is a separate procedure |

## 13. Checklist

| # | Check | Attempt fails | Positive control passes | Evidence recorded |
|---|---|---|---|---|
| S1 | Metadata, IPv4 | ☐ | ☐ | ☐ |
| S2 | Metadata, hostname | ☐ | ☐ | ☐ |
| S3 | Metadata, IPv4-mapped IPv6 | ☐ | ☐ | ☐ |
| S4 | Metadata rule survives reboot | ☐ | — | ☐ |
| S5 | Metadata mutation: removing the rule makes S1 succeed | ☐ | ☐ | ☐ |
| S6 | Supervisor token unreadable by agent | ☐ | ☐ | ☐ |
| S7 | No JWT in agent environment or workspace | ☐ | — | ☐ |
| S8 | Host filesystem denied outside the workspace | ☐ | ☐ | ☐ |
| S9 | Another task's workspace denied | ☐ | ☐ | ☐ |
| S10 | Agent cannot signal the supervisor | ☐ | ☐ | ☐ |
| S11 | Memory limit enforced (OOM, VM survives) | ☐ | — | ☐ |
| S12 | Tasks and runtime limits enforced | ☐ | — | ☐ |
| S13 | No container socket exists | ☐ | — | ☐ |
| S14 | Workspace boundaries: own writable, parent not | ☐ | ☐ | ☐ |
| S15 | Environment contains only the allowlisted variables | ☐ | — | ☐ |
| S16 | No credential file after a run | ☐ | — | ☐ |
| S17 | Egress: allowlist passes, arbitrary host blocked | ☐ | ☐ | ☐ |
| S18 | DNS exfiltration channel recorded | — | — | ☐ |
| S19 | IPv6 has no egress path | ☐ | — | ☐ |
| S20 | Cross-project: Firestore, Secret Manager, storage, VM, SA impersonation | ☐ | — | ☐ |

**No real agent execution is authorized until S1–S20 all pass with evidence recorded.** A passed
positive control is as important as a failed attempt: without it, the attempt may have failed for the
wrong reason.
