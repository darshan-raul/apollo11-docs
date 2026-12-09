---
title: "Secrets and supply chain"
description: "Why base64 Secrets are not enough, Vault + ESO, Stakater Reloader vs checksum annotations, and Trivy + Cosign."
---

# Secrets and supply chain

*Command Module · Planned*

:::warning[Planned module — design reference (standalone lab available)]
Only the CI **Trivy** vulnerability gate runs today in `.github/workflows/main.yml`. **HashiCorp Vault**, **External Secrets Operator (ESO)**, **Stakater Reloader (`v1.4.22`)**, **Cosign**, and **Kyverno** image verification are planned Stage 8 additions.
:::

Stage 7 leaves two security gaps at opposite ends of delivery:

1. **Plaintext credentials in Git:** `POSTGRES_PASSWORD` and `JWT_SECRET` live as Helm defaults and render into base64 Kubernetes `Secret`s (`base64` is encoding, not encryption). Inspect Stage 7's live Secret directly to prove it:

```bash
kubectl --context kind-apollo11 -n apollo-airlines-apps get secret apollo-airlines-secrets \
  -o jsonpath='{.data.JWT_SECRET}' | base64 -d; echo
```

2. **Untrusted runtime provenance:** CI scans images with Trivy before pushing to GHCR, but the cluster itself does not verify cryptographic signatures or block unsigned images at admission.

## Vault + ESO: Keep real secrets out of Git

Stage 8 stores real secrets in **HashiCorp Vault** (access control, audit trail, rotation) and runs **External Secrets Operator (ESO)** inside Kubernetes to sync Vault entries into standard `Secret` objects. Workloads still read standard Kubernetes Secrets without embedding Vault client logic in every app.

## Delivery is not restart

Rotating a secret in Vault and having ESO update the Kubernetes `Secret` does **not** update running applications injected via `env` (`secretKeyRef`). `kubelet` resolves environment variables **once when a container starts**; running processes never see a rotated env var until a new Pod is created.

Apollo separates two update triggers cleanly:

| Trigger source | Mechanism in Stage 8 | Why |
|---|---|---|
| **Git / Helm value change** | Helm `checksum/config` / `checksum/secret` annotations | Git already controls the rollout digest, so `helm upgrade` triggers a clean RollingUpdate automatically. |
| **Out-of-band Vault rotation** | Opt-in **Stakater Reloader `v1.4.22`** (`--auto-reload-all=false`, annotation `secret.reloader.stakater.com/reload`) | Watches only opted-in app Deployments and triggers a rolling restart when ESO updates an external Secret—without putting Git manifests out of sync. |
| **PostgreSQL StatefulSets (`*-db`)** | **Explicitly excluded** from Reloader | Restarting PostgreSQL does not alter `POSTGRES_PASSWORD` inside an initialized PGDATA directory—and restarting a primary DB mid-secret rotation risks auth mismatches unless the database role password is rotated first. |

Also watch out for **`JWT_SECRET` rolling windows**: during a `RollingUpdate`, old Pods sign tokens with the old key while new Pods verify with the new key unless your service supports multiple verification keys or short overlap windows.

## Supply chain: Trivy + immutable digests + Cosign

CI already scans built images with **Trivy** before pushing to GHCR (`trivy` is also pre-installed by `Apollo11/prep.sh` / `mise.toml`), so you can scan your local Stage 7 image right now:

```bash
# Live against your local Stage 7 Docker image
trivy image --severity HIGH,CRITICAL --ignore-unfixed apollo11/booking:latest
```

Expected output (excerpt; counts change as new CVEs are published):

```text
apollo11/booking:latest (alpine 3.24.2)
Total: 0 (HIGH: 0, CRITICAL: 0)
```

A Go binary section follows, listing Go module findings, if any. Add `--exit-code 1` to make the scan fail a script the way CI does.

Stage 8 completes cluster enforcement by signing images with **Cosign**, referencing **immutable `@sha256:...` digests** instead of mutable tags (`:latest`), syncing Vault secrets via ESO, and enforcing a **Kyverno** verification policy (`Audit` first, then `Enforce`) so `kube-apiserver` rejects unsigned or unscanned images:

```bash
# Planned / Illustrative — not yet in Apollo11 (requires Vault/ESO and Cosign-signed registry images)
kubectl get externalsecret -n apollo-airlines-apps
# Keyless verification needs the signer identity and OIDC issuer, not just the image:
cosign verify \
  --certificate-identity-regexp 'https://github.com/darshan-raul/Apollo11/.github/workflows/.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/darshan-raul/apollo11/stage7/booking@sha256:<digest>
# Today this prints "Error: no signatures found": Apollo CI scans with Trivy but does not sign yet.
```

:::tip[Operate it: standalone labs]
- [Operate: Vault, External Secrets and Reloader](../../operate/secrets-vault-eso): sync a Vault secret with ESO, break and recover the sync, prove that `env` does not rotate, and let Reloader roll the Deployment (throwaway `apollo11-secrets` cluster).
- [Operate: Kyverno, Cosign and Trivy](../../operate/kyverno-and-cosign): fail and pass a Trivy gate, run Kyverno in Audit then Enforce, sign a digest with Cosign, and make Kyverno reject unsigned images (throwaway `apollo11-policy` cluster).
:::

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why doesn't rotating a Kubernetes Secret in place update JWT_SECRET inside an already-running booking Pod injected via env secretKeyRef?",
      options: [
        "Kubernetes Secrets are immutable in etcd.",
        "kubelet resolves env variables once at container startup; a Pod rollout/restart is needed to inject new env values.",
        "Envoy strips environment variables."
      ],
      answer: 1,
      explanation: "Volume-mounted Secrets sync eventually, whereas environment variables require restarting the container."
    },
    {
      question: "Why does Stage 8 exclude PostgreSQL StatefulSets from Stakater Reloader auto-restarts?",
      options: [
        "StatefulSets cannot mount Secrets.",
        "Restarting PostgreSQL changes its env var, not the password already stored inside initialized database state—risking lockouts.",
        "Reloader only supports NGINX."
      ],
      answer: 1,
      explanation: "Database role credentials inside PGDATA must be updated explicitly before workload restarts."
    },
    {
      question: "Why pair Trivy CI scans with Cosign signatures and Kyverno admission checks?",
      options: [
        "CI scans alone cannot stop someone from pushing or deploying an unverified image tag manually unless the cluster verifies signatures at admission.",
        "Cosign replaces Kubernetes Secrets.",
        "Kyverno scans source code inside Pod containers."
      ],
      answer: 0,
      explanation: "Signing in CI + signature verification in kube-apiserver closes the gap between build time and deploy time."
    }
  ]}
/>

**Next:** Review the planned deliverables on the [Stage 8 roadmap](../../stage-8).
