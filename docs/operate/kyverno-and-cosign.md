---
title: "Operate: Kyverno, Cosign and Trivy"
description: "Standalone kind lab: gate an image on Trivy findings, run a Kyverno policy in Audit then Enforce, mutate a default, sign an image with Cosign and make Kyverno admit only signed images."
---

# Operate: Kyverno, Cosign and Trivy

:::info[Standalone mechanism lab, not an Apollo implementation]
- This lab builds its own throwaway cluster, `apollo11-policy`, with a private kubeconfig. It never touches `kind-apollo11`.
- The Cosign part pushes a copy of `busybox` to [ttl.sh](https://ttl.sh), an anonymous public registry that deletes images after the tag's lifetime (`:1h`). Do not push anything private there.
- Apollo's CI runs Trivy today but does **not** sign images, so `cosign verify` against Apollo's GHCR images currently finds no signatures.
- Passing this lab is **not** Stage 8 evidence ([Stage 8](../stage-8)).
- Concepts: [Admission and runtime](../learn/security/admission-and-runtime) · [Secrets and supply chain](../learn/security/secrets-and-supply-chain).
:::

:::caution[Unverified]
Written against the pinned versions but not run live. Kyverno moved `validationFailureAction` to a per-rule `failureAction` in 1.13. Cosign v3 changed signature storage defaults; this page pins **Cosign v2.5.0**. CVE counts change daily, so Trivy numbers are examples.
:::

**You will be able to:**
- fail and then pass a Trivy CVE gate by changing the base image;
- run a Kyverno validate policy in `Audit`, read its PolicyReport, switch it to `Enforce`, and read the denial;
- use a Kyverno mutate rule to inject a default security setting;
- sign an image digest with Cosign, verify it, and make Kyverno reject an unsigned image at admission.

**Pinned tools:**
- Docker, `kind` (`kindest/node:v1.34.0`), `kubectl`, Helm 3.17 or later;
- Kyverno Helm chart **3.4.4** (Kyverno 1.14);
- Trivy **v0.75.0** (the version Apollo's CI pins);
- Cosign **v2.5.0**.

Budget about 2 GiB of free RAM and 45 minutes. The Cosign tasks need outbound HTTPS.

| Term | Meaning |
|---|---|
| **Admission webhook** | An HTTPS callback the API server makes before storing an object. Kyverno registers validating and mutating webhooks. |
| **PolicyReport** | A Kyverno-written object listing which resources pass or fail each policy, including resources admitted in `Audit` mode. |
| **Digest** | The `sha256:` content hash of an image manifest. Signatures attach to digests, not tags, because tags can be moved. |

## Task 1 (Break → Recover): a Trivy gate

```bash
trivy --version
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 alpine:3.18.0; echo "exit=$?"
```

Expected output (excerpt; counts vary):

```text
Version: 0.75.0
alpine:3.18.0 (alpine 3.18.0)
Total: 6 (HIGH: 5, CRITICAL: 1)
┌────────────┬────────────────┬──────────┬────────┬───────────────────┬───────────────┐
│  Library   │ Vulnerability  │ Severity │ Status │ Installed Version │ Fixed Version │
├────────────┼────────────────┼──────────┼────────┼───────────────────┼───────────────┤
│ libcrypto3 │ CVE-2023-xxxxx │ HIGH     │ fixed  │ 3.1.0-r4          │ 3.1.x-rN      │
...
exit=1
```

An old base image fails the gate, and `--exit-code 1` makes CI stop. Recover by moving to the base that Apollo's Stage 7 Dockerfiles use:

```bash
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 alpine:3.24.2; echo "exit=$?"
```

Expected output: `Total: 0 (HIGH: 0, CRITICAL: 0)` and `exit=0`. If a new CVE has been published since, you will see a non-zero total; that is the gate doing its job, not a lab fault.

Trivy also scans manifests. Point it at a Pod spec that has no `securityContext`:

```bash
mkdir -p ~/apollo11-labs/policy && cd ~/apollo11-labs/policy
kubectl run plain --image=busybox:1.37.0 --dry-run=client -o yaml -- sleep 1 > plain-pod.yaml
trivy config --severity HIGH,MEDIUM plain-pod.yaml | grep -E 'KSV|Failures'
```

Expected output (excerpt): lines such as `KSV001 ... allowPrivilegeEscalation`, `KSV012 ... runAsNonRoot` and `KSV014 ... readOnlyRootFilesystem`. These are the same fields Pod Security `restricted` checks in [Operate: RBAC and PSA](./rbac-and-psa).

## Task 2 (Build): cluster and Kyverno

```bash
bash
cd ~/apollo11-labs/policy
export KUBECONFIG="$PWD/.kubeconfig"
kind create cluster --name apollo11-policy --image kindest/node:v1.34.0 --kubeconfig "$KUBECONFIG" --wait 120s
helm install kyverno kyverno --repo https://kyverno.github.io/kyverno/ --version 3.4.4 \
  -n kyverno --create-namespace --wait --timeout 5m
kubectl -n kyverno get deploy
kubectl get validatingwebhookconfigurations,mutatingwebhookconfigurations | grep kyverno
kubectl create namespace policy-lab
```

Expected output (excerpt):

```text
kyverno-admission-controller    1/1   1   1
kyverno-background-controller   1/1   1   1
kyverno-cleanup-controller      1/1   1   1
kyverno-reports-controller      1/1   1   1
kyverno-resource-validating-webhook-cfg   ...
kyverno-resource-mutating-webhook-cfg     ...
```

The webhook configurations are how Kyverno joins the API server's admission chain.

## Task 3 (Build + Inspect): a validate policy in `Audit`

```bash
cat > disallow-latest.yaml <<'EOF'
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: disallow-latest-tag
spec:
  background: true
  rules:
    - name: require-pinned-tag
      match:
        any:
          - resources:
              kinds: ["Pod"]
              namespaces: ["policy-lab"]
      validate:
        failureAction: Audit
        message: "Pin an image tag or digest; ':latest' is not allowed."
        pattern:
          spec:
            containers:
              - image: "!*:latest"
EOF
kubectl apply -f disallow-latest.yaml
kubectl wait --for=condition=Ready clusterpolicy/disallow-latest-tag --timeout=60s
kubectl -n policy-lab run audited --image=nginx:latest
sleep 15
kubectl -n policy-lab get policyreport -o wide
```

Expected output (excerpt):

```text
pod/audited created
NAME                                   KIND   NAME      PASS   FAIL   WARN   ERROR   SKIP
<uid>                                  Pod    audited   0      1      0      0       0
```

`Audit` admits the Pod and records the failure. Run a policy in Audit first to discover what it *would* break.

## Task 4 (Break → Recover): switch to `Enforce`

```bash
kubectl patch clusterpolicy disallow-latest-tag --type=json \
  -p='[{"op":"replace","path":"/spec/rules/0/validate/failureAction","value":"Enforce"}]'
kubectl -n policy-lab run blocked --image=nginx:latest
```

Expected output:

```text
Error from server: admission webhook "validate.kyverno.svc-fail" denied the request:

resource Pod/policy-lab/blocked was blocked due to the following policies

disallow-latest-tag:
  require-pinned-tag: 'validation error: Pin an image tag or digest; '':latest'' is not
    allowed. rule require-pinned-tag failed at path /spec/containers/0/image/'
```

```bash
kubectl -n policy-lab get pod audited
kubectl -n policy-lab run pinned --image=nginx:1.29.1
```

Expected output: `audited` is still `Running`, because admission policies are not retroactive. `pod/pinned created`.

## Task 5 (Inspect): a mutate rule adds a default

```bash
cat > add-seccomp.yaml <<'EOF'
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: add-default-seccomp
spec:
  rules:
    - name: runtime-default
      match:
        any:
          - resources:
              kinds: ["Pod"]
              namespaces: ["policy-lab"]
      mutate:
        patchStrategicMerge:
          spec:
            securityContext:
              +(seccompProfile):
                type: RuntimeDefault
EOF
kubectl apply -f add-seccomp.yaml
kubectl wait --for=condition=Ready clusterpolicy/add-default-seccomp --timeout=60s
kubectl -n policy-lab run mutated --image=busybox:1.37.0 -- sleep 3600
kubectl -n policy-lab get pod mutated -o jsonpath='{.spec.securityContext.seccompProfile.type}'; echo
```

Expected output: `RuntimeDefault`. `+(...)` means "add only if absent". Mutation runs **before** validation, so a validate rule sees the mutated spec.

## Task 6 (Build): sign a digest with Cosign

```bash
cosign version | grep GitVersion
REPO=ttl.sh/apollo11-lab-$(date +%s)$RANDOM
docker pull busybox:1.37.0
docker tag busybox:1.37.0 $REPO/signed:1h && docker push $REPO/signed:1h
docker pull alpine:3.24.2
docker tag alpine:3.24.2 $REPO/unsigned:1h && docker push $REPO/unsigned:1h
SIGNED=$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' $REPO/signed:1h | grep "^$REPO/signed@")
UNSIGNED=$(docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' $REPO/unsigned:1h | grep "^$REPO/unsigned@")
echo "$SIGNED"; echo "$UNSIGNED"

export COSIGN_PASSWORD=lab-only
cosign generate-key-pair
cosign sign --yes --key cosign.key --tlog-upload=false "$SIGNED"
cosign verify --key cosign.pub --insecure-ignore-tlog=true "$SIGNED" | head -c 300; echo
cosign verify --key cosign.pub --insecure-ignore-tlog=true "$UNSIGNED"
```

Expected output (excerpt):

```text
GitVersion:    v2.5.0
ttl.sh/apollo11-lab-.../signed@sha256:...
Private key written to cosign.key
Public key written to cosign.pub
Verification for ttl.sh/apollo11-lab-.../signed@sha256:... --
The following checks were performed on each of these signatures:
  - The cosign claims were validated
  - The signatures were verified against the specified public key
[{"critical":{"identity":{"docker-reference":"ttl.sh/apollo11-lab-.../signed"},...
Error: no signatures found
```

- `--tlog-upload=false` and `--insecure-ignore-tlog` keep this lab off the public Rekor transparency log.
- Production keyless signing in CI uses an OIDC identity and the log. Verification then needs `--certificate-identity-regexp` and `--certificate-oidc-issuer`, not `--key`.

## Task 7 (Break → Recover): Kyverno admits only signed images

```bash
PUB=$(sed 's/^/                  /' cosign.pub)
cat > verify-images.yaml <<EOF
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: verify-lab-signature
spec:
  webhookTimeoutSeconds: 30
  rules:
    - name: require-cosign-signature
      match:
        any:
          - resources:
              kinds: ["Pod"]
              namespaces: ["policy-lab"]
      verifyImages:
        - imageReferences: ["ttl.sh/apollo11-lab-*"]
          failureAction: Enforce
          mutateDigest: true
          attestors:
            - entries:
                - keys:
                    publicKeys: |-
$PUB
                    rekor:
                      ignoreTlog: true
                    ctlog:
                      ignoreSCT: true
EOF
kubectl apply -f verify-images.yaml
kubectl wait --for=condition=Ready clusterpolicy/verify-lab-signature --timeout=60s
kubectl -n policy-lab run unsigned --image="$UNSIGNED" -- sleep 3600
kubectl -n policy-lab run signed   --image="$SIGNED"   -- sleep 3600
kubectl -n policy-lab get pod signed -o jsonpath='{.spec.containers[0].image}'; echo
```

Expected output (excerpt):

```text
Error from server: admission webhook "mutate.kyverno.svc-fail" denied the request:
resource Pod/policy-lab/unsigned was blocked due to the following policies
verify-lab-signature:
  require-cosign-signature: 'failed to verify image ttl.sh/apollo11-lab-.../unsigned@sha256:...: ... no signatures found'
pod/signed created
ttl.sh/apollo11-lab-.../signed@sha256:...
```

**What it proves:** an unsigned image is rejected and a signed one is admitted. This is the [Stage 8](../stage-8) evidence row, shown here as a standalone mechanism. `verifyImages` runs in the *mutating* webhook because it can also rewrite tags to digests (`mutateDigest`).

| If it fails | Likely cause | First check |
|---|---|---|
| Both Pods are denied with a timeout | The Kyverno Pod cannot reach ttl.sh | `kubectl -n kyverno logs deploy/kyverno-admission-controller --tail=30` |
| `unsigned` is admitted | `imageReferences` did not match | Compare the glob with `echo $UNSIGNED` |
| `cosign sign` asks for a password or fails | `COSIGN_PASSWORD` is not exported in this shell | `echo $COSIGN_PASSWORD` |

## Explain

- Why does Trivy in CI not stop someone from running `kubectl run` with an unscanned image? Which control in this lab does?
- Why do signatures bind to digests rather than tags?
- `Audit` admitted `audited`, and `Enforce` did not delete it. What does that mean for rolling out a new policy on a busy cluster?
- Kyverno's webhook is down and `failurePolicy` is `Fail`. What happens to your next deploy, including Kyverno's own upgrade?

## Teardown

```bash
kind delete cluster --name apollo11-policy --kubeconfig "$KUBECONFIG"
kind get clusters
rm -f cosign.key cosign.pub          # lab-only keys
exit
```

The ttl.sh images expire on their own after one hour.

## Check yourself

<details>
<summary>A Kyverno policy is `Ready` but nothing is blocked. What do you check?</summary>

The rule's `failureAction` (`Audit` only reports), the `match` block (namespace and kinds), and `kubectl get policyreport -A` to see whether it is evaluating at all.
</details>

<details>
<summary>What does Cosign verification prove, and what doesn't it?</summary>

It proves the digest was signed by the holder of a given key or identity. It does not prove the image is free of vulnerabilities; that is Trivy's job, and the two are complementary.
</details>

**Next:** [Operate: Terraform on a local cluster](./terraform-local).
