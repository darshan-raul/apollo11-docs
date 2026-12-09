---
title: "Operate: Vault, External Secrets and Reloader"
description: "Standalone kind lab: sync a Vault secret into Kubernetes with External Secrets Operator, break and recover the sync, prove env vars do not rotate, then let Stakater Reloader roll the Deployment."
---

# Operate: Vault, External Secrets Operator and Reloader

:::info[Standalone mechanism lab, not an Apollo implementation]
- This lab builds its own throwaway cluster, `apollo11-secrets`, with a private kubeconfig. It never touches `kind-apollo11`.
- Vault runs in **dev mode**: in-memory, unsealed, root token `root`. Never use dev mode outside a lab.
- Passing this lab is **not** Stage 8 evidence ([Stage 8](../stage-8)).
- Concepts: [Secrets and supply chain](../learn/security/secrets-and-supply-chain).
:::

:::caution[Unverified]
Written against the pinned versions but not run live. External Secrets Operator (ESO) has changed its API versions across releases; this page uses `external-secrets.io/v1`. If `kubectl apply` reports `no matches for kind`, run `kubectl api-resources | grep external-secrets` and use the version it lists.
:::

**You will be able to:**
- store a secret in Vault and have ESO sync it into a Kubernetes `Secret`;
- read ESO's status to diagnose a broken sync, then recover it;
- show that a rotated Secret updates a mounted file but **not** an environment variable in a running Pod;
- use Stakater Reloader's opt-in annotation to roll a Deployment on rotation, and prove that removing the annotation stops it.

**Pinned tools:**
- Docker, `kind` (`kindest/node:v1.34.0`), `kubectl`, Helm 3.17 or later;
- Vault Helm chart **0.30.0**;
- External Secrets Helm chart **0.19.2**;
- Stakater Reloader **v1.4.22**.

Budget about 2 GiB of free RAM and 40 minutes.

| Term | Meaning |
|---|---|
| **Vault KV v2** | Vault's versioned key/value engine. Dev mode mounts it at `secret/`. |
| **SecretStore** | ESO object that says how to reach and authenticate to a provider (here, Vault with a token). |
| **ExternalSecret** | ESO object that says which remote keys to copy, into which Kubernetes `Secret`, and how often (`refreshInterval`). |
| **Reloader** | A controller that watches Secrets and ConfigMaps and patches the Pod template of Deployments that opted in, which triggers a normal rolling update. |

## Task 1 (Build): cluster, Vault and ESO

```bash
bash
mkdir -p ~/apollo11-labs/secrets && cd ~/apollo11-labs/secrets
export KUBECONFIG="$PWD/.kubeconfig"
kind create cluster --name apollo11-secrets --image kindest/node:v1.34.0 --kubeconfig "$KUBECONFIG" --wait 120s

helm install vault vault --repo https://helm.releases.hashicorp.com --version 0.30.0 \
  -n vault --create-namespace \
  --set server.dev.enabled=true --set server.dev.devRootToken=root --set injector.enabled=false
kubectl -n vault wait --for=condition=Ready pod/vault-0 --timeout=180s

helm install external-secrets external-secrets --repo https://charts.external-secrets.io --version 0.19.2 \
  -n external-secrets --create-namespace --set installCRDs=true --wait --timeout 5m
kubectl -n external-secrets get deploy
```

Expected output (excerpt):

```text
pod/vault-0 condition met
NAME                                       READY   UP-TO-DATE   AVAILABLE
external-secrets                           1/1     1            1
external-secrets-cert-controller           1/1     1            1
external-secrets-webhook                   1/1     1            1
```

Write the first secret version into Vault:

```bash
vault_cli() { kubectl -n vault exec vault-0 -- env VAULT_TOKEN=root vault "$@"; }
vault_cli kv put secret/apollo JWT_SECRET=v1-lab-only
vault_cli kv get -field=JWT_SECRET secret/apollo
```

Expected output: a metadata table showing `version 1`, then `v1-lab-only`.

| If it fails | Likely cause | First check |
|---|---|---|
| `vault-0` is not Ready | The image pull is slow | `kubectl -n vault describe pod vault-0` (events) |
| `helm install` reports `version not found` | The chart index moved on | `helm search repo` after `helm repo add`; pick the nearest patch and note it |

## Task 2 (Build + Inspect): SecretStore and ExternalSecret

```bash
kubectl create namespace secrets-lab
kubectl -n secrets-lab create secret generic vault-token --from-literal=token=root
cat > eso.yaml <<'EOF'
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata:
  name: vault
  namespace: secrets-lab
spec:
  provider:
    vault:
      server: http://vault.vault.svc:8200
      path: secret
      version: v2
      auth:
        tokenSecretRef:
          name: vault-token
          key: token
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: apollo-secrets
  namespace: secrets-lab
spec:
  refreshInterval: 15s
  secretStoreRef:
    name: vault
    kind: SecretStore
  target:
    name: apollo-secrets          # the Kubernetes Secret ESO creates and owns
  data:
    - secretKey: JWT_SECRET
      remoteRef:
        key: apollo
        property: JWT_SECRET
EOF
kubectl apply -f eso.yaml
sleep 20
kubectl -n secrets-lab get secretstore,externalsecret
kubectl -n secrets-lab get secret apollo-secrets -o jsonpath='{.data.JWT_SECRET}' | base64 -d; echo
```

Expected output:

```text
NAME                                   AGE   STATUS   CAPABILITIES   READY
secretstore.external-secrets.io/vault  20s   Valid    ReadWrite      True
NAME                                                STORE   REFRESH INTERVAL   STATUS         READY
externalsecret.external-secrets.io/apollo-secrets   vault   15s                SecretSynced   True
v1-lab-only
```

- **What it proves:** the source of truth is Vault. The Kubernetes `Secret` is a synced copy that ESO owns.
- The copy is still base64 in etcd and readable by anyone who can `get secrets` in the namespace.

## Task 3 (Break → Recover): a sync failure

```bash
kubectl -n secrets-lab patch externalsecret apollo-secrets --type=json \
  -p='[{"op":"replace","path":"/spec/data/0/remoteRef/property","value":"MISSING"}]'
sleep 20
kubectl -n secrets-lab get externalsecret apollo-secrets
kubectl -n secrets-lab describe externalsecret apollo-secrets | tail -5
kubectl -n secrets-lab get secret apollo-secrets -o jsonpath='{.data.JWT_SECRET}' | base64 -d; echo
```

Expected output (excerpt):

```text
NAME             STORE   REFRESH INTERVAL   STATUS              READY
apollo-secrets   vault   15s                SecretSyncedError   False
Warning  UpdateFailed  ...  error processing spec.data[0] (key: apollo), err: cannot find secret data for key: "MISSING"
v1-lab-only
```

The last line matters: a failed sync **keeps the last good Secret**. Applications keep working on stale data, so alert on `READY False` rather than waiting for an outage.

```bash
kubectl -n secrets-lab patch externalsecret apollo-secrets --type=json \
  -p='[{"op":"replace","path":"/spec/data/0/remoteRef/property","value":"JWT_SECRET"}]'
sleep 20; kubectl -n secrets-lab get externalsecret apollo-secrets
```

Expected output: `SecretSynced   True`.

## Task 4 (Inspect): delivery is not restart

Deploy a consumer that reads the same key two ways, as an environment variable and as a mounted file:

```bash
cat > app.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
  namespace: secrets-lab
spec:
  replicas: 1
  selector: {matchLabels: {app: app}}
  template:
    metadata: {labels: {app: app}}
    spec:
      containers:
        - name: app
          image: busybox:1.37.0
          command: ["sh", "-c", "while true; do echo \"env=$JWT_SECRET file=$(cat /etc/apollo/JWT_SECRET)\"; sleep 5; done"]
          env:
            - name: JWT_SECRET
              valueFrom: {secretKeyRef: {name: apollo-secrets, key: JWT_SECRET}}
          volumeMounts:
            - {name: secrets, mountPath: /etc/apollo, readOnly: true}
      volumes:
        - name: secrets
          secret: {secretName: apollo-secrets}
EOF
kubectl apply -f app.yaml
kubectl -n secrets-lab rollout status deploy/app
kubectl -n secrets-lab logs deploy/app --tail=1
```

Expected output: `env=v1-lab-only file=v1-lab-only`.

Rotate in Vault, then wait for the ESO refresh (15 s) plus the kubelet's Secret-volume sync (up to about 90 s):

```bash
vault_cli kv put secret/apollo JWT_SECRET=v2-lab-only
sleep 90
kubectl -n secrets-lab logs deploy/app --tail=1
kubectl -n secrets-lab get rs -l app=app
```

Expected output:

```text
env=v1-lab-only file=v2-lab-only
NAME             DESIRED   CURRENT   READY   AGE
app-6c9f...      1         1         1       3m
```

The mounted file updated in place. The environment variable did not: the kubelet resolves `secretKeyRef` once, when the container starts. There is still only one ReplicaSet, so nothing restarted.

## Task 5 (Recover): opt in to Reloader

```bash
kubectl apply -f https://raw.githubusercontent.com/stakater/Reloader/v1.4.22/deployments/kubernetes/reloader.yaml
kubectl rollout status deploy/reloader-reloader -n default --timeout=120s
kubectl get deploy reloader-reloader -n default -o jsonpath='{.spec.template.spec.containers[0].args}'; echo
kubectl -n secrets-lab annotate deploy/app secret.reloader.stakater.com/reload=apollo-secrets
vault_cli kv put secret/apollo JWT_SECRET=v3-lab-only
sleep 40
kubectl -n secrets-lab get rs -l app=app
kubectl -n secrets-lab logs deploy/app --tail=1
kubectl -n secrets-lab get deploy app -o yaml | grep -A1 STAKATER
```

Expected output (excerpt):

```text
deployment "reloader-reloader" successfully rolled out
NAME             DESIRED   CURRENT   READY   AGE
app-6c9f...      0         0         0       5m
app-7d4b...      1         1         1       20s
env=v3-lab-only file=v3-lab-only
        - name: STAKATER_APOLLO_SECRETS_SECRET
          value: 4f1c...
```

- The empty `args` (or no `--auto-reload-all` flag) means Reloader's default applies: **only annotated workloads** are reloaded.
- Reloader hashes the Secret's data and writes the hash into a Pod-template env var. Changing the template is what makes the Deployment controller roll out a new ReplicaSet.
- The rollout is paced by the Deployment's `maxSurge`/`maxUnavailable` and readiness, not by a PodDisruptionBudget.

## Task 6 (Break): remove the opt-in

```bash
kubectl -n secrets-lab annotate deploy/app secret.reloader.stakater.com/reload-
vault_cli kv put secret/apollo JWT_SECRET=v4-lab-only
sleep 40
kubectl -n secrets-lab get rs -l app=app
kubectl -n secrets-lab logs deploy/app --tail=1
```

Expected output: still two ReplicaSets, no new one. The log shows `env=v3-lab-only`, and the file changes to `v4-lab-only` once the kubelet sync catches up. Removing the annotation silently brings back stale environment variables. This is the evidence row [Stage 8](../stage-8) asks for.

| If it fails | Likely cause | First check |
|---|---|---|
| No new ReplicaSet after Task 5 | Reloader is not running, or the annotation is misspelt | `kubectl logs deploy/reloader-reloader -n default --tail=20` |
| The Secret never changes | ESO sync broken | `kubectl -n secrets-lab get externalsecret` (`READY`) |

## Explain

- Why would you exclude a PostgreSQL StatefulSet from Reloader even if it reads the same Secret? (`POSTGRES_PASSWORD` only applies at `initdb`.)
- During Task 5's rollout, what happens to JWTs signed by the old Pod and verified by the new one?
- Which object would you alert on to catch Task 3 before users notice?

## Teardown

```bash
kind delete cluster --name apollo11-secrets --kubeconfig "$KUBECONFIG"
kind get clusters
exit
```

## Check yourself

<details>
<summary>ESO shows `SecretSynced True`, but the app still uses the old password. Why?</summary>

ESO updated the `Secret` object. The app reads it through `env`, which is fixed at container start. Either opt the Deployment in to Reloader, or mount the Secret as a file and have the app re-read it.
</details>

<details>
<summary>Git-driven config changes: Reloader or a `checksum/*` annotation?</summary>

`checksum/*`. Helm renders a new hash into the Pod template, so the commit itself causes the rollout. Reloader is for changes that originate outside Git, such as a Vault rotation synced by ESO.
</details>

**Next:** [Operate: Kyverno, Cosign and Trivy](./kyverno-and-cosign).
