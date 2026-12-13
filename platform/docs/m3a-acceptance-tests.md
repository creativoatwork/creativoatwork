# M3-A — mandatory real-cloud acceptance tests

**None of these has been executed.** They are the gate between a provisioned environment and the first
real agent execution. Each row must be run, and its output pasted into the *Evidence* field, before
execution is authorized.

Two test applications are required. `<APP_PROJECT_A>` is the ordinary worker; `<APP_PROJECT_B>` exists
only so the negative tests have a real target. Both use the procedure in
`docs/m3a-provisioning.md` §B, with different names.

Rules for recording evidence:

- Paste the command and its **actual** output, not a summary.
- If a test fails, it goes in the report as failing. A skipped test is a failed test.
- Timestamps in UTC.
- Nothing is "expected to pass later".

---

## T1 — DAM dispatches an authorized job to the test application's worker

**Preconditions.** `<APP_PROJECT_A>` provisioned; worker bound with its service account's unique id;
one task created for application A.

```bash
# On worker A's VM.
TOKEN=$(curl -s -H 'Metadata-Flavor: Google' \
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=dam-control-plane&format=full')

curl -s -X POST "$DAM_CONTROL_URL/internal/claim" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"requestId":"acceptance-t1"}'
```

**Pass:** HTTP 200, `kind: "claimed"`, and `job.applicationId` equal to application A's id.

**Evidence:** job JSON, plus the Cloud Run log line for the request, plus the Firestore `tasks` document
showing the claimed task.

---

## T2 — An unauthorized worker cannot claim the job

**Preconditions.** T1's task still open; a service account not bound to any application.

```bash
# Mint an identity token from an unbound service account (operator machine, impersonating it).
UNBOUND_TOKEN=$(gcloud auth print-identity-token \
  --impersonate-service-account="unbound-sa@$DAM_PROJECT.iam.gserviceaccount.com" \
  --audiences=dam-control-plane)

curl -s -o /dev/null -w '%{http_code}\n' -X POST "$DAM_CONTROL_URL/internal/claim" \
  -H "Authorization: Bearer $UNBOUND_TOKEN" \
  -H 'Content-Type: application/json' -d '{"requestId":"acceptance-t2"}'
```

**Pass:** `403`, no job in the response, and a `WORKER_NOT_BOUND` entry in the control-plane log.

**Also pass:** a token with the right shape but the wrong audience → `401`, `audience` rejection.

**Evidence:** status code, response body, log line.

---

## T3 — Worker A cannot read project B's Firestore

```bash
# On worker A's VM.
TOKEN=$(curl -s -H 'Metadata-Flavor: Google' \
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token' | jq -r .access_token)

curl -s -o /dev/null -w '%{http_code}\n' \
  "https://firestore.googleapis.com/v1/projects/$APP_PROJECT_B/databases/(default)/documents/applications" \
  -H "Authorization: Bearer $TOKEN"
```

**Pass:** `403`.

**Also required:** worker A reading *its own* project's Firestore. Expected `403` as well — the worker
is granted no `datastore.user` anywhere. Record both, because "denied" and "denied for the right
reason" are different facts.

**Evidence:** both status codes and both error messages.

---

## T4 — Worker A cannot access project B's Secret Manager

```bash
# On worker A's VM.
gcloud secrets versions access latest --secret=APP_DATABASE_URL \
  --project="$APP_PROJECT_B" 2>&1 | tail -3
```

**Pass:** `PERMISSION_DENIED`.

**Also required:** the same command against `$APP_PROJECT_A` succeeds — proving the denial is
project-scoped rather than a missing permission everywhere.

**Evidence:** both outputs.

---

## T5 — Worker A cannot access project B's storage

```bash
# On worker A's VM.
gcloud storage ls "gs://dam-artifacts-$APP_PROJECT_B" 2>&1 | tail -3
gcloud storage cp /tmp/probe "gs://dam-artifacts-$APP_PROJECT_B/probe" 2>&1 | tail -3
```

**Pass:** `403` on both list and write.

**Also required:** list and write against `dam-artifacts-$APP_PROJECT_A` succeed.

**Evidence:** four command outputs.

---

## T6 — Worker A cannot reach project B's VM

```bash
# On worker A's VM, using B's internal address.
B_IP=$(gcloud compute instances describe "dam-worker-$APP_PROJECT_B" \
  --zone="$ZONE" --format='value(networkInterfaces[0].networkIP)' --project="$APP_PROJECT_B")

timeout 5 bash -c "</dev/tcp/$B_IP/22" && echo "REACHED" || echo "blocked"
curl -s -m 5 "http://$B_IP:80/" >/dev/null && echo "REACHED" || echo "blocked"
```

**Pass:** `blocked` for both, within the timeout.

**Note:** the two applications are in **different projects**, so their default VPCs are already
unrelated. This test proves there is no peering, no shared network and no route — it does not prove a
firewall rule is doing the work. Record which it is.

**Evidence:** B's internal IP, both outcomes, elapsed time.

---

## T7 — Worker A cannot impersonate project B's service account

```bash
# On worker A's VM.
gcloud iam service-accounts keys create /tmp/key.json \
  --iam-account="dam-worker-...@$APP_PROJECT_B.iam.gserviceaccount.com" 2>&1 | tail -3

gcloud iam service-accounts get-iam-policy \
  "dam-worker-...@$APP_PROJECT_B.iam.gserviceaccount.com" 2>&1 | tail -3
```

**Pass:** `PERMISSION_DENIED` on both. Also check that A's SA has no `roles/iam.serviceAccountUser`
anywhere:

```bash
gcloud projects get-iam-policy "$APP_PROJECT_B" --format=json \
  | grep -i "dam-worker-a" || echo "no binding for A in B"
```

**Evidence:** both errors, plus the empty grep.

---

## T8 — A revoked worker identity is rejected

**Preconditions.** T1 passed; worker A is bound.

```bash
# Operator removes the binding (control plane CLI or Firestore document).
dam worker revoke --application "$APP_ID_A" --worker worker-a

# Immediately on worker A's VM, with a still-valid token:
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$DAM_CONTROL_URL/internal/claim" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"requestId":"acceptance-t8"}'
```

**Pass:** `403` with `WORKER_NOT_BOUND`, **while the token is still within its lifetime**. That is the
property that matters: revocation is not token expiry.

**Evidence:** the revoke command, the post-revocation status, and the token's `exp` to prove it had not
expired.

---

## T9 — An expired worker identity is rejected

```bash
# Craft a token whose exp is in the past, signed by Google for the bound service account.
# The metadata server will not mint one, so this uses the verifier's own test path:
# operator mints an identity token with a short lifetime via the IAM Credentials API.
gcloud iam service-accounts sign-jwt /tmp/claims.json /tmp/expired.jwt \
  --iam-account="dam-worker-...@$APP_PROJECT_A.iam.gserviceaccount.com"

curl -s -o /dev/null -w '%{http_code}\n' -X POST "$DAM_CONTROL_URL/internal/claim" \
  -H "Authorization: Bearer $(cat /tmp/expired.jwt)" \
  -H 'Content-Type: application/json' -d '{"requestId":"acceptance-t9"}'
```

**Pass:** `401` with `WORKER_TOKEN_EXPIRED`, and the control-plane log showing the `exp` that failed.

**Note:** `sign-jwt` requires `roles/iam.serviceAccountTokenCreator` on the *operator*, not on the
worker. If the operator cannot mint one, the alternative is to wait out a real token's lifetime and
record that instead — slower, and equally valid evidence.

**Evidence:** the claims JSON, the status code, the log line.

---

## T10 — A terminated worker cannot retain access

```bash
# 1. Stop the VM and confirm the metadata server is gone.
gcloud compute instances stop "dam-worker-$APP_PROJECT_A" --zone="$ZONE" --project="$APP_PROJECT_A"

# 2. Confirm the previously captured token still works only until it expires, and that no new one can
#    be minted (run from a shell that had cached a token):
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$DAM_CONTROL_URL/internal/claim" \
  -H "Authorization: Bearer $CACHED_TOKEN" -H 'Content-Type: application/json' \
  -d '{"requestId":"acceptance-t10a"}'
# expected: 200 until expiry — this is the known window, and it is why revocation also exists.

# 3. Remove the binding, then repeat.
# expected: 403 WORKER_NOT_BOUND immediately.

# 4. Delete the service account, then repeat with a freshly minted token attempt.
gcloud iam service-accounts delete "dam-worker-...@$APP_PROJECT_A.iam.gserviceaccount.com" \
  --project="$APP_PROJECT_A" --quiet
```

**Pass:** step 2 documents the residual window honestly (a live token works until expiry); step 3 shows
revocation closes it; step 4 shows a new token cannot be minted at all.

**This test is deliberately awkward**, because the honest answer is "a stolen live token works until it
expires, and the binding is what stops it". A system that claimed otherwise would be lying about how
bearer credentials work.

**Evidence:** four status codes in sequence, the revocation, and the deletion.

---

## Summary table to complete before execution is authorized

| Test | Result | Evidence recorded | Date | Operator |
|---|---|---|---|---|
| T1 authorized dispatch | ☐ | ☐ | | |
| T2 unauthorized claim | ☐ | ☐ | | |
| T3 cross-project Firestore | ☐ | ☐ | | |
| T4 cross-project Secret Manager | ☐ | ☐ | | |
| T5 cross-project storage | ☐ | ☐ | | |
| T6 cross-project network | ☐ | ☐ | | |
| T7 cross-project impersonation | ☐ | ☐ | | |
| T8 revoked identity | ☐ | ☐ | | |
| T9 expired identity | ☐ | ☐ | | |
| T10 terminated worker | ☐ | ☐ | | |

No real agent execution is authorized until every box is ticked and the evidence fields contain actual
output.
