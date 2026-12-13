# Worker identity: HMAC today, workload identity in M3

M2 authenticates workers with an HMAC-signed token plus an operator binding. That is adequate for a
single platform controlling its own workers and inadequate for a multi-project cloud, because the
signing key is a bearer credential: whoever holds it can mint a token for any worker. This document
reviews that design, specifies its replacement, and states what changes and what does not.

## 1. What the M2 design gets right

| Property | Why it holds |
|---|---|
| The application never comes from the request | `claim`, `run`, `heartbeat`, `reportGate`, `release` take an `AuthenticatedWorker` and no project id |
| A token alone is insufficient | The operator binding must agree with the signed claim, so a minted token naming another application is refused |
| The binding survives a leaked key | The registry is data an agent never touches |
| Revocation is immediate | Delete the binding; the next request fails |
| Claims are constant-time verified | `timingSafeEqual`, and a length mismatch returns early |

## 2. What it gets wrong

1. **The key is shared and long-lived.** One secret protects every worker. Its compromise is total,
   and rotation requires touching every worker at once.
2. **The worker asserts its own identity.** A token carries `workerId`; the platform trusts it once
   the signature checks out. A worker that can read its own token from disk can replay it from
   anywhere — the token is not bound to the machine.
3. **No workload attestation.** Nothing proves the request came from the VM the operator provisioned
   rather than a laptop holding a copied token.
4. **Rotation is manual.** There is no second key, no overlap window, no schedule.

These are acceptable for a local platform and not acceptable once real applications with real
repositories are attached.

## 3. The replacement: Google-signed identity tokens

A GCE instance with an attached service account can obtain a short-lived identity token from the
metadata server:

```bash
curl -H 'Metadata-Flavor: Google' \
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=dam-control-plane&format=full'
```

That returns a JWT signed by Google. Its `sub` is the service account's **unique numeric id** (stable
across key rotation), `email` is the service account address, `aud` is the audience the worker asked
for, and `exp` is about an hour away.

The control plane verifies it and does not ask the worker for anything else.

### 3.1 What the control plane verifies, in order

Implemented in `src/worker/gcp-identity.ts`, exercised in `tests/workload-identity.test.ts` against a
locally generated RSA key.

| # | Check | Rejection | Why this order |
|---|---|---|---|
| 1 | `alg === 'RS256'` | `WORKER_TOKEN_INVALID` | `none` and HS256 are the two classic JWT bypasses; refuse by name before touching a key |
| 2 | Signature against the key named by `kid` | `WORKER_TOKEN_INVALID` | Unknown `kid` is a rotation gap, not a crash |
| 3 | `iss` is a Google issuer | `WORKER_TOKEN_INVALID` | A token signed by Google for another product is not an identity for this platform |
| 4 | `aud === 'dam-control-plane'` | `WORKER_TOKEN_INVALID` | A token minted for another service cannot be replayed here |
| 5 | `exp`, `iat`, and a maximum lifetime | `WORKER_TOKEN_EXPIRED` / `WORKER_TOKEN_INVALID` | Bounds the replay window even while a token is still valid |
| 6 | `sub` appears in the operator binding registry | `WORKER_NOT_BOUND` | **The only source of the application** |

**The application is read from the binding, never from the token.** There is no application claim to
spoof, and a test asserts that a token carrying `applicationId: "beta"` still resolves to whatever the
operator bound it to.

### 3.2 Why `sub` and not `email`

`email` is readable and, in a misconfigured project, another service account can be created with a
similar name. `sub` is a unique numeric id that Google never reuses for a different service account.
The binding is keyed on it:

```ts
await registry.authorize({
  workerId: workerId('worker-alpha'),
  identityKey: '112233445566778899',   // the service account's unique id
  applicationId: projectId('alpha'),
  cloudProjectId: cloudProjectId('alpha-app-prod'),
  authorizedBy: operator,
  authorizedAt: now,
});
```

`identityKey` is optional so the HMAC authenticator keeps working unchanged during migration.

### 3.3 What a worker cannot do, after this change

- **Choose its application.** There is no field to set.
- **Present a token issued for another service.** The audience is specific to this control plane.
- **Replay an old token indefinitely.** Lifetime is capped and checked, not merely `exp`.
- **Reuse a token after revocation.** Revocation is the `sub` leaving the registry. Nothing about the
  token changes, so the next request fails.
- **Survive its own deletion.** A deleted VM has no metadata server; a decommissioned service account
  cannot mint a new token; the registry entry is removed.

### 3.4 What it does not solve, stated plainly

- **A live, compromised VM can still act** for its own application until it is stopped or its binding
  is removed. That is inherent: the threat to defend against is *lateral* movement, not the integrity
  of one worker.
- **The control plane trusts Google's JWKS.** Compromise of Google's signing infrastructure is out of
  scope for any consumer of OIDC.
- **The metadata server is reachable from inside the sandbox.** An agent that can make HTTP requests
  could fetch an identity token for its own worker. Mitigations: the token is only useful against the
  control plane, the application is fixed by the binding, and the agent has no route to another
  project. A future hardening step is to run agents in a nested sandbox that cannot reach
  `169.254.169.254`; recorded in `ROADMAP.md`.

## 4. Migration plan (no flag day)

1. **Dual acceptance.** The control plane tries the GCP verifier when the token has three segments and
   `alg: RS256`; falls back to HMAC only for workers whose binding has no `identityKey`. Both paths
   produce the same `AuthenticatedWorker`, so dispatch is unaware.
2. **Bind the first worker** with its `sub`, provision its VM, confirm it authenticates.
3. **Bind the rest**, one at a time, and watch for `WORKER_NOT_BOUND`.
4. **Remove the HMAC path and the signing key.** Delete the secret; delete the code after a release
   with no fallback log lines.
5. **Rotate the JWKS cache** behaviour: fetch Google's JWKS at startup and on an unknown `kid`, with
   a bounded cache. Never fall back to "accept if the key is unknown".

## 5. Revocation and termination procedures

| Action | Effect | Time to take effect |
|---|---|---|
| Remove the binding | The next request fails `WORKER_NOT_BOUND` | Immediately, no token to revoke |
| Stop the VM | The metadata server is gone; no new tokens | Within the token's remaining lifetime for anything cached |
| Delete the service account | Cannot mint a token | Immediately for new requests |
| Delete the VM | Disk and workspace destroyed | — |
| Rotate the JWKS (Google-side) | Handled by `kid` | Automatic |

A terminated worker cannot retain access because access depends on a token it can no longer obtain and
a binding an operator removes. Both must happen; a token alone is not access once the binding is gone,
and a binding alone is not access without a token.

## 6. What this changes in the code

| File | Change |
|---|---|
| `src/worker/gcp-identity.ts` | New: RS256 verification, claims checks, `GcpWorkerIdentity` |
| `src/worker/identity.ts` | `WorkerBinding.identityKey`, `bindingByIdentityKey` |
| `tests/workload-identity.test.ts` | 17 tests, real key pair, real signatures |
| M3 HTTP handler | Chooses the verifier by token shape; no worker-supplied project in any route |
