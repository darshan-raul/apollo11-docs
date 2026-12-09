---
title: "Operate: RBAC, Pod Security Admission and kubectl debug"
description: "Standalone kind lab: grant and revoke one RBAC verb, prove a 403 with a ServiceAccount token, enforce Pod Security restricted, and debug a shell-less Pod with an ephemeral container."
---

# Operate: RBAC, Pod Security Admission and `kubectl debug`

:::info[Standalone mechanism lab, not an Apollo implementation]
- This lab builds its own throwaway cluster, `apollo11-rbac`, with a private kubeconfig. It never touches `kind-apollo11` or any other cluster.
- Finishing it is **not** evidence that Stage 8 is complete. `Apollo11/stages/stage8/` is still a README-only plan ([Stage 8](../stage-8)).
- Concepts: [Identity and authorization](../learn/security/identity-and-authorization) · [Admission and runtime](../learn/security/admission-and-runtime).
:::

:::caution[Unverified]
These commands and outputs were written against the pinned versions below but have not been run live. Timestamps, Pod suffixes and the order of messages will differ. If a result differs in meaning, keep the output and check the "If it fails" table before changing anything.
:::

**You will be able to:**
- grant a ServiceAccount exactly one verb, prove it with `kubectl auth can-i`, and see a real `403 Forbidden` when the ServiceAccount's own token is used;
- explain why your kind admin user is a `cluster-admin` binding rather than an RBAC bypass;
- enforce Pod Security `restricted` on a namespace, read the rejection, and write a Pod that passes;
- inspect a container that has no shell, using an ephemeral debug container that also passes `restricted`.

**Pinned tools:** Docker, `kind` ≥ 0.27 with node image `kindest/node:v1.34.0`, and `kubectl` ≥ 1.31 (needed for `kubectl debug --custom`). Budget about 1 GiB of free RAM and 30–40 minutes.

| Term | Meaning in this lab |
|---|---|
| **Role / RoleBinding** | A Role lists allowed verbs on resources in one namespace. A RoleBinding grants that Role to a user, group or ServiceAccount in the same namespace. |
| **ServiceAccount token** | A short-lived JWT the API server issues for a ServiceAccount. Here `kubectl create token` mints one. |
| **Pod Security Admission (PSA)** | A built-in admission check. Namespace labels choose the level (`privileged`, `baseline` or `restricted`) and the mode (`enforce`, `warn` or `audit`). |
| **Ephemeral container** | A temporary container added to a running Pod with `kubectl debug`. It can share the target container's process namespace. |

## Task 1 (Build): create the lab cluster

Open a dedicated shell so the `KUBECONFIG` change stays inside it:

```bash
bash
mkdir -p ~/apollo11-labs/rbac && cd ~/apollo11-labs/rbac
export KUBECONFIG="$PWD/.kubeconfig"
kind create cluster --name apollo11-rbac --image kindest/node:v1.34.0 --kubeconfig "$KUBECONFIG" --wait 120s
kubectl config current-context
kubectl auth whoami
```

Expected output (excerpt):

```text
kind-apollo11-rbac
ATTRIBUTE   VALUE
Username    kubernetes-admin
Groups      [kubeadm:cluster-admins system:authenticated]
```

- **What it proves:** the kind admin user belongs to `kubeadm:cluster-admins`. On Kubernetes 1.29 and later, kubeadm no longer puts the admin user in `system:masters`.
- Run the next command to see where your power comes from: an ordinary ClusterRoleBinding to `cluster-admin`, which RBAC evaluates like any other binding.

```bash
kubectl get clusterrolebinding kubeadm:cluster-admins -o jsonpath='{.roleRef.name}{" <- "}{.subjects[*].name}{"\n"}'
```

```text
cluster-admin <- kubeadm:cluster-admins
```

| If it fails | Likely cause | First check |
|---|---|---|
| `Groups` shows `system:masters` | Older node image (Kubernetes older than 1.29) | `kubectl version`; recreate with `--image kindest/node:v1.34.0` |
| `kubectl auth whoami` is an unknown command | `kubectl` older than 1.28 | `kubectl version --client` |

## Task 2 (Build): a ServiceAccount with zero permissions

```bash
kubectl create namespace rbac-lab
kubectl -n rbac-lab create serviceaccount reader
kubectl -n rbac-lab create secret generic app-secret --from-literal=JWT_SECRET=lab-only
kubectl -n rbac-lab create secret generic other-secret --from-literal=X=1
SA=system:serviceaccount:rbac-lab:reader
kubectl auth can-i list pods -n rbac-lab --as=$SA
kubectl auth can-i get secrets -n rbac-lab --as=$SA
```

Expected output:

```text
no
no
```

A new ServiceAccount starts with no permissions. RBAC has no deny rules, so "no" means that no binding grants the request.

## Task 3 (Build + Inspect): grant one verb set and test its edges

```bash
kubectl -n rbac-lab create role pod-reader --verb=get,list,watch --resource=pods
kubectl -n rbac-lab create rolebinding reader-pods --role=pod-reader --serviceaccount=rbac-lab:reader
kubectl auth can-i list pods   -n rbac-lab --as=$SA
kubectl auth can-i delete pods -n rbac-lab --as=$SA
kubectl auth can-i list pods   -n default  --as=$SA
kubectl auth can-i --list -n rbac-lab --as=$SA
```

Expected output (the `--list` excerpt is trimmed):

```text
yes
no
no
Resources                                       Non-Resource URLs   Resource Names   Verbs
selfsubjectreviews.authentication.k8s.io        []                  []               [create]
selfsubjectaccessreviews.authorization.k8s.io   []                  []               [create]
selfsubjectrulesreviews.authorization.k8s.io    []                  []               [create]
pods                                            []                  []               [get list watch]
                                                [/api/*]            []               [get]
...
```

- **Verb:** `delete` was not granted.
- **Scope:** a RoleBinding only works in its own namespace, so `default` stays `no`.
- **Built-ins:** the rows with self-review resources and non-resource URLs come from built-in discovery roles that every authenticated identity has.

## Task 4 (Inspect): prove it with the ServiceAccount's own token

`--as` asks the API server what *would* happen. Next, authenticate as the ServiceAccount itself. `--kubeconfig=/dev/null` stops `kubectl` from also sending your admin client certificate.

```bash
TOKEN=$(kubectl -n rbac-lab create token reader --duration=10m)
SERVER=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d > ca.crt
SAKUBE="kubectl --kubeconfig=/dev/null --server=$SERVER --certificate-authority=ca.crt --token=$TOKEN"
$SAKUBE get pods -n rbac-lab
$SAKUBE get secrets -n rbac-lab
```

Expected output:

```text
No resources found in rbac-lab namespace.
Error from server (Forbidden): secrets is forbidden: User "system:serviceaccount:rbac-lab:reader" cannot list resource "secrets" in API group "" in the namespace "rbac-lab"
```

The error names the user, verb, resource, API group and namespace that were refused. Read those fields first when a controller's logs show `forbidden`.

| If it fails | Likely cause | First check |
|---|---|---|
| `get secrets` succeeds | Admin credentials were sent as well | Confirm `--kubeconfig=/dev/null` is in `$SAKUBE` |
| `x509: certificate signed by unknown authority` | `ca.crt` is empty | `head -1 ca.crt` should print `-----BEGIN CERTIFICATE-----` |

## Task 5 (Inspect): `resourceNames` limits `get`, not `list`

```bash
kubectl -n rbac-lab create role one-secret --verb=get --resource=secrets --resource-name=app-secret
kubectl -n rbac-lab create rolebinding reader-one-secret --role=one-secret --serviceaccount=rbac-lab:reader
kubectl auth can-i get secret/app-secret   -n rbac-lab --as=$SA
kubectl auth can-i get secret/other-secret -n rbac-lab --as=$SA
kubectl auth can-i list secrets            -n rbac-lab --as=$SA
```

Expected output:

```text
yes
no
no
```

A `list` request names no object, so a rule restricted by `resourceNames` can never match it. A controller that must *list* Secrets cannot be narrowed to one name this way.

## Task 6 (Break → Recover): over-grant, then remove

```bash
kubectl -n rbac-lab create rolebinding reader-edit --clusterrole=edit --serviceaccount=rbac-lab:reader
kubectl auth can-i list secrets       -n rbac-lab --as=$SA
kubectl auth can-i delete deployments -n rbac-lab --as=$SA
kubectl auth can-i --list -n rbac-lab --as=$SA | wc -l
```

Expected output: `yes` and `yes`, then a line count of about 40 or more instead of about 8. One convenient binding has handed a compromised token read access to every Secret in the namespace.

```bash
kubectl -n rbac-lab delete rolebinding reader-edit
kubectl auth can-i list secrets -n rbac-lab --as=$SA
```

Expected output: `rolebinding.rbac.authorization.k8s.io "reader-edit" deleted`, then `no`. RBAC changes take effect on the next request, so you do not need to restart anything.

## Task 7 (Build + Break): enforce Pod Security `restricted`

```bash
kubectl create namespace psa-lab
kubectl label namespace psa-lab \
  pod-security.kubernetes.io/enforce=restricted \
  pod-security.kubernetes.io/warn=restricted \
  pod-security.kubernetes.io/audit=restricted
kubectl -n psa-lab run bad --image=busybox:1.37.0 --restart=Never -- sleep 3600
```

Expected output (wrapped):

```text
Error from server (Forbidden): pods "bad" is forbidden: violates PodSecurity "restricted:latest":
allowPrivilegeEscalation != false (container "bad" must set securityContext.allowPrivilegeEscalation=false),
unrestricted capabilities (container "bad" must set securityContext.capabilities.drop=["ALL"]),
runAsNonRoot != true (pod or container "bad" must set securityContext.runAsNonRoot=true),
seccompProfile (pod or container "bad" must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")
```

- **What it proves:** the API server rejected the Pod during admission. Nothing reached etcd, the scheduler or a node.
- Each clause names the field to add.

## Task 8 (Recover + Inspect): a Pod that passes, and what the kernel enforces

```bash
cat > good.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: good
  namespace: psa-lab
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 65534
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: app
      image: busybox:1.37.0
      command: ["sleep", "3600"]
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities:
          drop: ["ALL"]
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir: {}
EOF
kubectl apply -f good.yaml
kubectl -n psa-lab wait --for=condition=Ready pod/good --timeout=60s
kubectl -n psa-lab exec good -- id
kubectl -n psa-lab exec good -- touch /x
kubectl -n psa-lab exec good -- touch /tmp/x
kubectl -n psa-lab exec good -- grep -E 'NoNewPrivs|Seccomp:|CapEff' /proc/1/status
```

Expected output:

```text
pod/good created
pod/good condition met
uid=65534(nobody) gid=0(root) groups=0(root)
touch: /x: Read-only file system
command terminated with exit code 1
NoNewPrivs:	1
Seccomp:	2
CapEff:	0000000000000000
```

- `touch /tmp/x` prints nothing, so it succeeded: the `emptyDir` is the only writable path.
- `Seccomp: 2` means a filter is applied. `CapEff` all zeros means every capability was dropped.
- Admission checked the spec. The kernel enforces these settings at runtime.

**Existing Pods are not re-checked.** Run a dry-run relabel to see that PSA reports violations in running Pods without evicting them:

```bash
kubectl create namespace legacy
kubectl -n legacy run old --image=busybox:1.37.0 --restart=Never -- sleep 3600
kubectl label --dry-run=server --overwrite namespace legacy pod-security.kubernetes.io/enforce=restricted
```

Expected output:

```text
Warning: existing pods in namespace "legacy" violate the new PodSecurity enforce level "restricted:latest"
Warning: old: allowPrivilegeEscalation != false, unrestricted capabilities, runAsNonRoot != true, seccompProfile
namespace/legacy labeled (server dry run)
```

| If it fails | Likely cause | First check |
|---|---|---|
| `good` stays `CreateContainerConfigError` | A typo in `runAsUser`, or no user set | `kubectl -n psa-lab describe pod good` (events) |
| `bad` is admitted | The label is missing or misspelt | `kubectl get ns psa-lab --show-labels` |

## Task 9 (Inspect): debug a container that has no shell

The `pause` image has no shell or tools and runs as UID 65535, so it is a fair stand-in for a distroless production image.

```bash
kubectl -n psa-lab run noshell --image=registry.k8s.io/pause:3.10 --restart=Never \
  --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"noshell","image":"registry.k8s.io/pause:3.10","securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}'
kubectl -n psa-lab wait --for=condition=Ready pod/noshell --timeout=60s
kubectl -n psa-lab exec noshell -- sh
```

Expected output (last line):

```text
error: Internal error occurred: ... exec: "sh": executable file not found in $PATH
```

First, try the naive debug command:

```bash
kubectl -n psa-lab debug -it noshell --image=busybox:1.37.0 --target=noshell --profile=restricted -- sh
```

Expected result: the ephemeral container never starts. `kubectl -n psa-lab describe pod noshell` shows `Error: container has runAsNonRoot and image will run as root`. The `restricted` profile sets `runAsNonRoot: true`, but busybox defaults to UID 0. Press `Ctrl+C` to leave.

Recover by giving the debug container a non-root UID with `--custom`:

```bash
echo '{"securityContext":{"runAsUser":65534}}' > debug-nonroot.json
kubectl -n psa-lab debug -it noshell --image=busybox:1.37.0 --target=noshell \
  --profile=restricted --custom=debug-nonroot.json -- sh
# inside the debug shell:
ps -o pid,user,args
exit
```

Expected output inside the shell (excerpt):

```text
PID   USER     COMMAND
    1 65535    /pause
   13 nobody   sh
```

- **What it proves:** `--target` shares the process namespace, so you can see the target's PID 1 without adding tools to its image.
- **What it does not give you:** reading `/proc/1/root` would need the same UID as the target, or `CAP_SYS_PTRACE`. `restricted` refuses both.

| If it fails | Likely cause | First check |
|---|---|---|
| `unknown flag: --custom` | `kubectl` older than 1.31 | `kubectl version --client` |
| `ephemeral containers are disabled` | Very old cluster | `kubectl version` |

## Task 10 (Inspect): a native sidecar ends with its Job

```bash
cat > sidecar-job.yaml <<'EOF'
apiVersion: batch/v1
kind: Job
metadata:
  name: with-sidecar
  namespace: psa-lab
spec:
  template:
    spec:
      restartPolicy: Never
      securityContext: {runAsNonRoot: true, runAsUser: 65534, seccompProfile: {type: RuntimeDefault}}
      initContainers:
        - name: shipper
          image: busybox:1.37.0
          restartPolicy: Always          # native sidecar: starts first, keeps running
          command: ["sh", "-c", "while true; do echo shipping; sleep 2; done"]
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: ["ALL"]}}
      containers:
        - name: work
          image: busybox:1.37.0
          command: ["sh", "-c", "echo working; sleep 5; echo done"]
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: ["ALL"]}}
EOF
kubectl apply -f sidecar-job.yaml
kubectl -n psa-lab wait --for=condition=Complete job/with-sidecar --timeout=90s
kubectl -n psa-lab get pods -l job-name=with-sidecar
```

Expected output:

```text
job.batch/with-sidecar created
job.batch/with-sidecar condition met
NAME                 READY   STATUS      RESTARTS   AGE
with-sidecar-xxxxx   0/2     Completed   0          20s
```

The Job completes even though `shipper` loops forever. The kubelet stops a native sidecar once the main containers exit. A plain second container would keep the Pod `Running` and the Job unfinished.

## Explain

- Why did `--as` say `no` while your own `kubectl get secrets` succeeded? Which binding grants the difference?
- Why can't `resourceNames` narrow a `list` request?
- Your Pod passed PSA `restricted`. Name two attacks it still does not stop. (Hint: the network, and the image's contents.)
- Why did the first `kubectl debug` fail, and why is relaxing the namespace to `baseline` the wrong fix?

## Teardown

```bash
kind delete cluster --name apollo11-rbac --kubeconfig "$KUBECONFIG"
kind get clusters
exit
kubectl config current-context
```

After teardown, `apollo11-rbac` is absent from `kind get clusters`. After `exit`, your previous context is unchanged.

## Check yourself

<details>
<summary>A controller logs `cannot list resource "secrets" ... in the namespace "apps"`. What are your first two commands?</summary>

`kubectl auth can-i list secrets -n apps --as=system:serviceaccount:<ns>:<sa>` confirms the gap. `kubectl get rolebinding,clusterrolebinding -A -o wide | grep <sa>` shows what the ServiceAccount currently has. Then add a Role with only `list` (and `watch`, if it uses an informer) in `apps`.
</details>

<details>
<summary>You add `enforce=restricted` to a namespace that already runs root Pods. What happens to them?</summary>

Nothing, until they are re-created. PSA runs at admission. Use `kubectl label --dry-run=server` first to list the violators. The next rollout of a non-compliant Deployment will fail to create Pods, and its ReplicaSet events will show the violation.
</details>

<details>
<summary>Is `kubernetes-admin` on kind an RBAC bypass?</summary>

Not on Kubernetes 1.29 and later. It is in group `kubeadm:cluster-admins`, which a ClusterRoleBinding grants `cluster-admin`. Only `system:masters` (used by kubeadm's separate `super-admin.conf`) skips authorization.
</details>

**Next:** [Operate: NetworkPolicy with Calico](./network-policy-calico).
