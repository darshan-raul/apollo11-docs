---
title: "The Apollo11 Kubernetes Troubleshooting Bible"
description: "Systematic diagnostic flows and symptom-to-solution matrices for the local runtime, kubectl access, Pod crashes, networking failures, storage deadlocks, delivery and observability."
sidebar_label: "Troubleshooting Bible"
---

# The Apollo11 Kubernetes Troubleshooting Bible

- Start with the **question**, not a favourite command.
- `Pending` = scheduling. Empty EndpointSlice = selector or readiness. `503` = edge, Service or app.
- Do not delete a Pod before you know which: it erases the evidence.

## Symptom → first command

| Symptom | Likely owner | First command |
|---|---|---|
| `Cannot connect to the Docker daemon`, `kind create` fails, Compose service `unhealthy` | Local runtime (Docker, Compose, kind) | See [0a. Local runtime](#-0a-local-runtime-docker-compose-kind) |
| `kubectl` errors before reaching any workload | Client / kubeconfig | See [0b. Client & access failures](#-0b-client--access-failures) |
| `Pending`, `NODE <none>` | Scheduler | `kubectl describe pod` → Events (`FailedScheduling`) |
| `ErrImagePull` / `ImagePullBackOff` | Kubelet / registry | `kubectl describe pod` → Events |
| `ErrImageNeverPull`, or Pod runs old code after a rebuild | kind node image store | `kind load docker-image <img> --name apollo11`; compare digests ([Operate kind clusters](./operate/kind-operations.md#task-3-load-a-locally-built-image)) |
| `CreateContainerConfigError` | Missing ConfigMap / Secret key | `kubectl events --for pod/<pod>` or `kubectl describe pod` → Events name the key |
| `Running` but `0/1`, `RESTARTS 0` | Readiness (config or dependency) | `describe` → Readiness; `exec … wget /readyz` (or `python3 urllib.request` on `identity`; `/healthz/ready` in Stage 4+) |
| `CrashLoopBackOff` | Your app | `kubectl logs --previous` |
| Service resolves, calls hang | Selector / endpoints | `kubectl get endpointslice -l kubernetes.io/service-name=<svc>` (`<unset>` = no match; `ready=false` = readiness) |
| Pods `1/1`, Service calls refused / fail | Service `targetPort` | `kubectl get endpointslice -l kubernetes.io/service-name=<svc> -o wide`; `kubectl describe svc <svc>` (compare `TargetPort` / `PORTS` with `containerPort`) |
| `NXDOMAIN` across namespaces | DNS name form | `nslookup <svc>.<namespace>` |
| 404 from the proxy | No route matched | `get ingress` / `get httproute` |
| 500 / 503 from Envoy | 500: backend ref unresolved; 503: no ready endpoints | Route `ResolvedRefs`; EndpointSlice |
| Traefik `404` for a host that has an Ingress | Wrong `ingressClassName`, or the backend has no ready endpoints (Traefik drops empty backends by default) | `kubectl get ingress -A`; EndpointSlice of the backend |
| HTTPRoute `status` is empty | `parentRefs` typo, or missing `namespace` | `kubectl get gateway -A` |
| `EXTERNAL-IP` shown, but `curl` times out | No `L2Advertisement` for the pool (no ARP answer) | `kubectl get l2advertisement -n metallb-system` |
| `nslookup` times out (not NXDOMAIN) | CoreDNS down | `kubectl get pods -n kube-system -l k8s-app=kube-dns` |
| HPA `<unknown>` | Missing CPU request / metrics-server | `describe hpa`; `kubectl top pods` |
| DB "empty" after replacement | Storage boundary | `get pvc`; `logs` for `initdb` vs `Skipping initialization` |
| Helm says `deployed`, app broken | Release ≠ health | `kubectl rollout status`; use `--wait` / `--rollback-on-failure` (Helm 4; `--atomic` in Helm 3) |
| Helm: `another operation ... is in progress` | Release stuck `pending-*` after a killed Helm command | `helm history`; `helm rollback <rel> <rev still "deployed">` ([Operate Helm](./operate/helm.md#task-5-recover-a-release-stuck-in-pending-upgrade)) |
| Helm `conflict occurred while applying object ... conflict with "kubectl"` | Helm 4 server-side apply: a manual change owns a chart field | Undo the manual change or `helm upgrade ... --force-conflicts` |
| Kustomize patch has no effect | `target:` matched nothing (patches run before `namePrefix`/`namespace`) | Target base names; render and check ([Operate Kustomize](./operate/kustomize.md#break-and-fix)) |
| Object still there after removing it from an overlay | `kubectl apply -k` never prunes | Delete it, or `apply -k --prune -l <label>` |
| Argo reverts my change | GitOps self-heal | Edit Git, not the cluster |
| Argo: edited `image.tag` in values file, nothing rolls out | Application Helm parameter overrides valueFiles | Change `argocd/applications/<env>.yaml` parameter, re-run `bootstrap.sh` |
| Argo: `rollback cannot be initiated when auto-sync is enabled` | Rollback on dev/staging | `git revert`, or `argocd app set <app> --sync-policy none --grpc-web` first |
| Argo app `Synced` + `Degraded` | Git applied; workload failing | `argocd app get <app> --grpc-web`, then Pod events |
| Argo CD `ComparisonError` / stuck `Terminating` | Repo-server render or finalizer | `argocd app get <app> --grpc-web`; check `argocd-repo-server` logs / `resources-finalizer.argocd.argoproj.io` |
| Prometheus target missing or `down` | Selector, namespace, or `/metrics` | Check `/targets`; verify `apollo-observability` ns + `part-of: apollo-airlines` ([Operate Prometheus](./operate/prometheus.md#break-and-fix-tell-down-from-missing)) |
| Service scaled to 0, `ApolloServiceDown` never fires | Target vanished: no `up` series, so `up == 0` cannot match | `absent(up{job="<svc>"})` returns `1` |
| Alert firing in Prometheus, nothing delivered | Alertmanager silence / inhibition / routing | `curl localhost:19093/api/v2/alerts` (silenced/inhibited?) |
| Loki query returns 0 lines | Wrong stream label (`app` vs `service`) | Use `{namespace="apollo-airlines-apps", service="booking"}`; check `ds/alloy` logs. After `\| json` the JSON field is `service_extracted` |
| LoadBalancer stays `<pending>` | MetalLB pool exhausted or webhook | `kubectl get ipaddresspool -n metallb-system`; `logs -l component=controller` |
| `k6` exits `99` | A threshold was crossed (data, not a broken test) | Read the `✗` line under THRESHOLDS; the `{ scenario:search }` rows |
| `k6` exits `107` | Script error or `setup()` `fail()` (often no seeded flights for `SEARCH_DATE`) | First error line; `SEARCH_DATE=$(date -u +%F)` |
| `k6` `dropped_iterations > 0`, `vus_max` at cap | Responses too slow for the arrival rate, or k6 host overloaded | Compare `http_req_waiting` with `kubectl top pods` |
| Redis `"cache":"unreachable"` | Redis down or wrong `REDIS_URL` | `redis-cli PING` & `INFO stats`; `kubectl get deploy search -o jsonpath='{..env}'` |
| `kubectl drain` hangs | PDB at 0 allowed disruptions | `kubectl get pdb -A`; `kubectl describe pdb <name>` |
| Call fails under `NetworkPolicy` | `bad address` = DNS port 53 blocked; `timed out` = packet dropped; `connection refused` = policy allowed, port closed | Inspect egress rules (`kube-dns` TCP/UDP 53) and target ingress `NetworkPolicy` |
| `failed calling webhook ... connection refused` | Fail-closed admission webhook down (Kyverno / Cert-Manager) | Check webhook Pods; exclude `kube-system` or temporarily switch `failurePolicy` |
| Pod `Evicted` (`DiskPressure` / `MemoryPressure`) | Node disk or RAM pressure threshold breached | `kubectl describe pod <pod>` (`Reason: Evicted`); `kubectl describe node <node>` |
| Pod `Pending` with **zero** `FailedScheduling` events | `kube-scheduler` crashed or stuck | `kubectl get pods -n kube-system -l component=kube-scheduler` |
| Namespace stuck `Terminating` | Deadlocked finalizer or broken `APIService` (`metrics-server`) | `kubectl get ns <ns> -o jsonpath='{.status.conditions}'`; `kubectl get apiservice` |

## 🪜 The Golden Rule: The 5-Rung Evidence Ladder

- Pick the rung that answers your **current** question. Never use a later rung to replace missing earlier evidence.
- A `Pending` Pod has no logs: read Events (rung 2), not logs (rung 4).

Use these scopes to choose the next useful observation. They are not mandatory
steps to run blindly: skip directly to the rung that can answer your current
question, but do not use a later rung as a substitute for earlier missing
evidence.

```
 ┌─────────────────────────────────────────────────────────────────────────────┐
 │ RUNG 5: Live User Endpoint (curl, browser, HTTP status codes)               │
 ├─────────────────────────────────────────────────────────────────────────────┤
 │ RUNG 4: Container Standard Out Logs (kubectl logs <pod> -c <container>)     │
 ├─────────────────────────────────────────────────────────────────────────────┤
 │ RUNG 3: Detailed Spec & Conditions (kubectl describe <resource> <name>)     │
 ├─────────────────────────────────────────────────────────────────────────────┤
 │ RUNG 2: Cluster Chronological Events (kubectl events --for <kind>/<name>)   │
 ├─────────────────────────────────────────────────────────────────────────────┤
 │ RUNG 1: High-Level Snapshot (kubectl get pods,svc,deploy -o wide)           │
 └─────────────────────────────────────────────────────────────────────────────┘
```

Never jump to Rung 4 (application logs) if Rung 1 shows the Pod is `Pending`! If a Pod is `Pending`, its container has not started, so it has no logs. Read Rung 2 (Events) instead!

Practise on hidden faults: [Debug broken workloads](./operate/debugging-workloads.md).

---

## 🐳 0a. Local runtime: Docker, Compose, kind

Everything in Launchpad runs on Docker, and every kind node is a Docker container. When the runtime underneath is broken, Kubernetes symptoms are misleading. Full guides: [Operate Docker and Compose](./operate/docker-and-compose.md#task-6-the-container-debugging-ladder) · [Operate kind clusters](./operate/kind-operations.md#break-and-fix).

| You see | Likely cause | First command |
|---|---|---|
| `Cannot connect to the Docker daemon` | Daemon down, or your user is not in the `docker` group | `docker info`; `systemctl status docker` |
| `port is already allocated` on `kind create` or `docker compose up` | Another kind/k3d/minikube cluster, Launchpad, or a host process holds 6443, 30080–30084, 30443 or 8080–8084 | `kind get clusters`; `docker ps --format '{{.Names}} {{.Ports}}'`; `ss -ltnp` |
| `node(s) already exist for a cluster with the name "apollo11"` | The cluster already exists (for example, created in the Architecture chapter) | `kind get clusters`; keep it, or `kind delete cluster --name apollo11` |
| Nodes `NotReady` or API refused after a reboot / Docker restart | Node containers stopped or still coming back (they may get new IPs) | `docker ps -a --filter label=io.x-k8s.kind.cluster=apollo11`; `kind export logs ./kind-logs --name apollo11` |
| `ErrImageNeverPull` | Image built on the host but never loaded into the node stores | `kind load docker-image <img> --name apollo11` (`--name apollo11-dev` for the single-node cluster) |
| Pod runs old code after a rebuild | Node still holds the previously loaded image (an existing `:latest` wins with `IfNotPresent`) | `docker exec apollo11-worker crictl images` digest vs `docker images --digests`; `kind load` again, then `kubectl rollout restart` |
| `no space left on device`, builds slow | Image and build-cache growth | `docker system df`; `docker builder prune`; `docker image prune` |
| Compose service `unhealthy` | Healthcheck failing | `docker inspect --format '{{json .State.Health}}' <container> \| jq '.Log[-1]'` |
| `variable is not set` / "Copy .env.example" | Missing `.env` | `docker compose config` |

### Symptom: Docker Compose container gone and not coming back

- `restart: always` restarts a container whose process **exited on its own** (a crash, or `docker compose exec <service> kill 1` from inside).
- `docker kill`, `docker stop` and `docker compose stop` are **manual stops**: the restart policy ignores them until the daemon restarts or you start the container again. A **removed** container is never restarted.
- Bring it back with `docker compose up -d <service>`.

---

## 🔑 0b. Client & access failures

Before diagnosing a workload, make sure `kubectl` reached the right API server, as the right user, in the right namespace. See also [When kubectl itself fails](./flight-deck/kubectl-zero-to-hero#when-kubectl-itself-fails) and [Contexts: When something looks wrong](./flight-deck/contexts-and-clusters#when-something-looks-wrong).

| Symptom | Cause | First command |
|---|---|---|
| `The connection to the server 127.0.0.1:6443 was refused` | kind node containers stopped (Docker restarted) or the context points at a deleted cluster | `kubectl config current-context`; `docker ps -a --filter name=apollo11-control-plane`; `docker start apollo11-control-plane apollo11-worker apollo11-worker2` |
| `error: current-context is not set` / `context "…" does not exist` | `kind delete cluster` removed the active context | `kubectl config get-contexts`; `kubectl config use-context kind-apollo11` |
| `No resources found in default namespace.` | No `-n` and no namespace on the context | `kubectl config view --minify -o jsonpath='{..namespace}'`; add `-n <ns>` |
| `x509: certificate signed by unknown authority` / `Unauthorized` | Stale kubeconfig after the cluster was recreated | `kind export kubeconfig --name apollo11` |
| `Error from server (Forbidden)` | RBAC denies your user | `kubectl auth whoami`; `kubectl auth can-i <verb> <resource> -n <ns>` |
| `getting credentials: exec: …` | Exec-plugin user (cloud cluster) cannot run its command or log in | Run the plugin command from the kubeconfig by hand |
| port-forward `bind: address already in use` | Another forward or process holds the local port | `ss -ltnp 'sport = :<port>'` or `lsof -i :<port>`; pick another local port |
| port-forward exits with `lost connection to pod` | The single Pod it picked was replaced | Run it again |
| port-forward `does not have any active Endpoint` | No Ready Pod behind the Service | `kubectl get endpointslice -l kubernetes.io/service-name=<svc>`; `port-forward pod/<pod>` to reach an unready Pod |
| `exec: "sh": executable file not found` | Image has no shell | `kubectl debug -it <pod> --image=busybox:1.36.1 --target=<container> -- sh` |
| k9s shows a different cluster than `kubectl` | `:ctx` switched only the k9s session (it does not write kubeconfig in v0.51), or different `KUBECONFIG` | Launch k9s with `--context`; read its `Context:` header |
| Headlamp in-cluster `401 Unauthorized` | Short-lived token expired | `kubectl -n kube-system create token headlamp --duration=1h` |

---

## 🚨 1. Pod Lifecycle & Workload Failures

<DiagnosticTree
  title="TR-01 · Pod Lifecycle & Workload Triage"
  subtitle="Branch first on Pod phase so you inspect the component that actually acted."
  branches={[
    {
      id: "pending",
      symptom: "Pending (NODE <none>)",
      badge: "Scheduler",
      tone: "warn",
      owner: "kube-scheduler",
      command: "kubectl describe pod <pod-name> -n <namespace> | sed -n '/Events:/,$p'",
      lookFor: "FailedScheduling messages citing Insufficient cpu/memory, node taints, affinity mismatch, or unbound PVC.",
      fix: "Do NOT read container logs (no container exists yet). Fix node capacity, tolerations, requests, or the blocking PVC."
    },
    {
      id: "imagepull",
      symptom: "ImagePullBackOff / ErrImagePull",
      badge: "kubelet / CRI",
      tone: "danger",
      owner: "kubelet + containerd",
      command: "kubectl describe pod <pod-name> -n <namespace> | grep -A 8 Events:",
      lookFor: "401 Unauthorized, manifest not found, or missing locally loaded kind image (imagePullPolicy: Always on :latest).",
      fix: "Verify image tag, run kind load docker-image <image> --name apollo11 for local builds, or set imagePullPolicy: IfNotPresent."
    },
    {
      id: "crashloop",
      symptom: "Running, Restarting (CrashLoopBackOff)",
      badge: "App PID 1",
      tone: "danger",
      owner: "Application process / startup",
      command: "kubectl logs <pod-name> -n <namespace> --previous",
      lookFor: "Last State: Terminated (ExitCode 1 config/DB panic vs. ExitCode 137 OOMKilled).",
      fix: "Read --previous logs for panics or missing env vars; if ExitCode 137 / OOMKilled=true, raise memory limits or fix leak."
    },
    {
      id: "notready",
      symptom: "Running (0/1 Ready, RESTARTS 0)",
      badge: "Readiness",
      tone: "control",
      owner: "kubelet readinessProbe",
      command: "kubectl describe pod <pod-name> -n <namespace> && kubectl get endpointslices -n <namespace>",
      lookFor: "Warning Unhealthy (Readiness probe failed: HTTP 503) and Pod IP missing/unready in EndpointSlice.",
      fix: "Check downstream dependency (e.g., booking-db reachable) and verify the probe path/port (/readyz vs. /healthz/ready)."
    },
    {
      id: "replaced",
      symptom: "Pod Unexpectedly Replaced",
      badge: "Controller",
      tone: "workload",
      owner: "ReplicaSet / Deployment / StatefulSet",
      command: "kubectl get pod <pod-name> -n <namespace> -o jsonpath='{.metadata.uid} {.metadata.ownerReferences[0].kind}'",
      lookFor: "New Pod UID and creationTimestamp compared to prior Pod, or eviction/preemption events.",
      fix: "Check node drains, PriorityClass preemption, livenessProbe failures, or rollout history (kubectl rollout history)."
    }
  ]}
/>

### Symptom: `CrashLoopBackOff`

The container process starts, fails or crashes, exits, and the kubelet repeatedly restarts it with exponential backoff delay.

#### How to Diagnose:
```bash
# 1. Inspect exit code and reason
kubectl describe pod <pod-name> -n <namespace> | grep -A 10 "Last State:"

# 2. Inspect logs of the crashed container (PREVIOUS instance)
kubectl logs <pod-name> -n <namespace> --previous
```

#### Common Causes & Fixes:
| Root Cause | Evidence in Logs / Describe | Actionable Fix |
|---|---|---|
| **Unhandled Code Panic / Crash** | Go stack trace or Python Traceback in `kubectl logs --previous` | Fix application bug in source code and recompile. |
| **Database Connection Refused** | Logs show `dial tcp: connection refused` or `timeout connecting to postgres` | Check the database Pods: Stages 1–2 `kubectl get pods -n <ns> -l 'app in (identity-db,flight-db,booking-db)'`; Stage 3+ `kubectl get sts,pods -n <ns> -l tier=data` (Stages 1–2 have no `tier` label). Verify the hostname in `DATABASE_URL`. |
| **Port Binding Error** | Logs show `bind: address already in use` | Application code is attempting to bind multiple listeners to the same port, or listening on a privileged port (&lt; 1024) as non-root. |

---

### Symptom: `CreateContainerConfigError`

The kubelet cannot build the container's environment or mounts because a referenced ConfigMap, Secret, or key is missing. The container never starts, so `kubectl logs` has nothing (and there are no `--previous` logs). This is its own Waiting reason, not a `CrashLoopBackOff` cause.

- **Diagnose:** `kubectl events --for pod/<pod> -n <ns>` or `kubectl describe pod <pod> -n <ns>` → Events name the object and key (`couldn't find key <KEY> in ConfigMap <ns>/<name>`).
- **Fix:** create the key/object, correct the reference, or mark it `optional: true`; the kubelet retries on its own. Add keys before the Deployments that consume them, and remove consumers before keys.

---

### Symptom: `ImagePullBackOff` / `ErrImagePull`

The kubelet on the worker node cannot download or locate the requested container image.

#### How to Diagnose:
```bash
kubectl describe pod <pod-name> -n <namespace> | grep -A 5 Events:
```

#### Common Causes & Fixes:
| Root Cause | Evidence in Describe Events | Actionable Fix |
|---|---|---|
| **Typo in Image Tag or Repository** | `manifest for <image>:<tag> not found` or `NotFound` | Verify image name in Deployment manifest. In kind local clusters, ensure you ran `kind load docker-image <image>:<tag> --name apollo11` (without `--name`, kind targets a cluster called `kind`). |
| **Image never loaded into kind** | `ErrImageNeverPull` (`imagePullPolicy: Never`), or `ErrImagePull` for a local-only `apollo11/...` image | `kind load docker-image <image>:<tag> --name apollo11` (`--name apollo11-dev` for the single-node cluster); check with `docker exec apollo11-worker crictl images`. |
| **Stale loaded image** | Pod `Running`, but serves old code after a rebuild | Rebuilding on the host does not update the nodes. Compare `docker exec apollo11-worker crictl images --digests` with `docker images --digests`, `kind load` again, then `kubectl rollout restart`. See [Operate kind clusters](./operate/kind-operations.md#task-3-load-a-locally-built-image). |
| **Private Registry Authentication** | `401 Unauthorized` or `403 Forbidden` | Create an `imagePullSecret` using `kubectl create secret docker-registry` and reference it in `spec.imagePullSecrets`. |
| **Rate Limiting** | `429 Too Many Requests` (Docker Hub) | Authenticate to Docker Hub, or mirror images to GitHub Packages (GHCR) or Amazon ECR. |

---

### Symptom: Pod Stuck in `Pending`

The Pod has been accepted by the API server, but the `kube-scheduler` cannot find a suitable worker node.

#### How to Diagnose:
```bash
kubectl describe pod <pod-name> -n <namespace> | grep -A 8 Events:
```

#### Common Causes & Fixes:
| Root Cause | Evidence in Describe Events | Actionable Fix |
|---|---|---|
| **Insufficient Node Resources** | `0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 2 Insufficient cpu/memory` | The sum of all Pod `requests` exceeds available node capacity. Reduce container `resources.requests` or add worker nodes. |
| **Unsatisfied Node Taint** | `0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 1 node(s) had untolerated taint {workload: search}, …` | The node has a taint that the Pod does not tolerate. Add matching `tolerations` to the Pod spec. |
| **Unbound PersistentVolumeClaim** | `pod has unbound immediate PersistentVolumeClaims` | The Pod mounts a PVC that cannot bind to a PV. Inspect the PVC using `kubectl describe pvc <pvc-name>`. |
| **Volume pinned to another node (local-path)** | `0/3 nodes are available: ... 1 node(s) had volume node affinity conflict, 1 node(s) were unschedulable` | The Pod's PV lives on a cordoned, drained or missing node. `kubectl uncordon <node>`; if the node is gone for good, restore from backup ([runbook](./operate/postgres-and-pvcs.md#task-3-restore-a-lost-database-in-place)). |
| **Mismatched NodeSelector / Affinity** | `0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 2 node(s) didn't match Pod's node selector` | Verify node labels (`kubectl get nodes --show-labels`) match the Pod's `nodeSelector` or `nodeAffinity`. |

---

### Symptom: `OOMKilled` (Exit Code 137)

The container process was abruptly terminated by the Linux kernel Out-Of-Memory killer.

#### How to Diagnose:
```bash
kubectl describe pod <pod-name> -n <namespace> | grep -E "(OOMKilled|Exit Code)"
```
You will observe: `Reason: OOMKilled` and `Exit Code: 137`.

#### Explanation & Fix:
- Exit code 137 = $128 + 9$ (`SIGKILL`). The Linux kernel cgroup detected that the process consumed more RAM than its declared `resources.limits.memory`.
- Unlike CPU (which is throttled), memory cannot be compressed. The kernel must kill the process immediately to protect the host operating system.
- **Fix**: Increase `resources.limits.memory` in the Deployment, or profile your application for memory leaks.

---

## 🌐 2. Networking & Service Failures

<DiagnosticTree
  title="TR-02 · Networking, DNS, Edge & Service Triage"
  subtitle="Follow the packet path in order from the exact client location: DNS → Edge Gateway → Service → Ready Endpoints → App."
  branches={[
    {
      id: "dns",
      symptom: "NXDOMAIN / Name Does Not Resolve",
      badge: "CoreDNS",
      tone: "control",
      owner: "CoreDNS & namespace scope",
      command: "kubectl exec -n <client-ns> <client-pod> -- getent hosts <svc>.<target-ns>.svc.cluster.local",
      lookFor: "Short name used across namespaces (e.g., ui calling booking without .apollo-airlines-apps) or CoreDNS pods unhealthy.",
      fix: "Use <service>.<namespace> across namespaces and verify kube-system CoreDNS Pods are 1/1 Ready."
    },
    {
      id: "edge",
      symptom: "404 / 500 / 503 from Envoy Gateway",
      badge: "Gateway API",
      tone: "edge",
      owner: "Gateway / HTTPRoute / ReferenceGrant",
      command: "kubectl get gateway,httproute -A && kubectl describe httproute <route> -n <ns>",
      lookFor: "404 = no route matched (access-log flag NR; route Accepted=False NotAllowedByListeners, wrong sectionName, empty route status from a parentRefs typo, or host mismatch). 500 = route attached but ResolvedRefs=False (wrong Service name/port or RefNotPermitted without a ReferenceGrant). 503 = backend has no ready endpoints (response_flags UH). Also check Gateway Programmed=False.",
      fix: "Fix the object the condition points at: route hostnames/parentRefs/sectionName for 404, backendRefs or ReferenceGrant for 500, Pod readiness/EndpointSlice for 503."
    },
    {
      id: "no-endpoints",
      symptom: "Connection Refused / Timeout (Empty Endpoints)",
      badge: "EndpointSlice",
      tone: "warn",
      owner: "Service selector / Pod readiness",
      command: "kubectl get svc <svc> -n <ns> && kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>",
      lookFor: "endpoints: [] or ready: false—either Service.spec.selector mismatches Pod labels or Pods fail readinessProbe.",
      fix: "Align Service.spec.selector with Deployment Pod template labels or restore failing Pod readiness."
    },
    {
      id: "port-mismatch",
      symptom: "Endpoints Ready, Connection Refused",
      badge: "targetPort",
      tone: "danger",
      owner: "Service targetPort vs. container port",
      command: "kubectl get svc <svc> -n <ns> -o yaml && kubectl exec -n <ns> <pod> -- ss -tlnp",
      lookFor: "Service targetPort (e.g. 80) differs from the port the binary actually binds inside the container (e.g. 8082).",
      fix: "Match Service.spec.ports[].targetPort to the process listening port (and verify NetworkPolicy in Stage 8+)."
    }
  ]}
/>

### Symptom: Service Has `ENDPOINTS: <none>`

The Service exists, but traffic routed to it fails. With Apollo's `iptables` kube-proxy, a Service with no ready endpoints gets a `REJECT` rule, so clients see an immediate **connection refused**. A timeout points elsewhere (NetworkPolicy, MetalLB L2 announcement, wrong IP).

#### How to Diagnose:
```bash
# Check endpoints behind the service (the old Endpoints API is deprecated; use EndpointSlice)
kubectl get endpointslices -n <namespace> -l kubernetes.io/service-name=<service-name> -o wide
kubectl get endpointslices -n <namespace> -l kubernetes.io/service-name=<service-name> \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]} ready={.conditions.ready}{"\n"}{end}'
```

#### Common Causes & Fixes:
1. **Selector Mismatch (The #1 beginner mistake!)**:
   - Check the Service selector: `kubectl get svc <name> -n <ns> -o jsonpath='{.spec.selector}'`
   - Check Pod labels: `kubectl get pods -n <ns> --show-labels`
   - If the Service selects `app: booking`, but the Pod is labeled `app: boking` or `name: booking`, the selector matches 0 pods!
2. **Pod Failing Readiness Probe**:
   - `Endpoints` only include Pods whose status condition is **`Ready: True`**!
   - If `booking` pods are in `Running` state, but failing `/readyz` (Stages 1–3) or `/healthz/ready` (Stages 4+), Kubernetes removes them from endpoints. EndpointSlices keep not-ready Pods with `conditions.ready: false`; legacy `Endpoints` lists them under `notReadyAddresses`. kube-proxy only routes to ready ones.
   - *Note on probe endpoints:* In Stage 4+, workloads expose dedicated `/healthz/startup`, `/healthz/live`, and `/healthz/ready` endpoints. `booking`'s `/healthz/ready` only checks its database (`booking-db`), whereas the legacy `/readyz` also checks all 3 downstream microservices (`identity`, `flight`, `notification`).
   - Run `kubectl describe pod <name>` and look for `Readiness probe failed`.

---

### Symptom: Cross-Namespace DNS Fails (`nslookup` returns NXDOMAIN)

An application in `apollo-airlines-ui` cannot communicate with a service in `apollo-airlines-apps`.

#### How to Diagnose:
```bash
# Exec into client pod and test DNS
kubectl exec -it <client-pod> -n apollo-airlines-ui -- nslookup <target-service>
```

#### Common Causes & Fixes:
- **Using Short Names Across Namespaces**:
  Inside `apollo-airlines-ui`, querying `http://identity:8080` fails because CoreDNS searches `identity.apollo-airlines-ui.svc.cluster.local`.
  **Fix**: When calling across namespace boundaries, always specify the namespace:
  `http://identity.apollo-airlines-apps:8080` or the full FQDN:
  `http://identity.apollo-airlines-apps.svc.cluster.local:8080`.

---

### Symptom: All DNS fails, or only external names fail

| You see | Likely cause | First command |
|---|---|---|
| Every name fails, ClusterIPs still answer | CoreDNS down / `kube-dns` has no endpoints | `kubectl get endpointslice -n kube-system -l kubernetes.io/service-name=kube-dns` |
| Cluster names work, external names fail | `forward . /etc/resolv.conf` target (node DNS, no internet) | `kubectl logs -n kube-system -l k8s-app=kube-dns --tail=30` (look for `i/o timeout`) |
| Intermittent or slow lookups | One CoreDNS replica, UDP conntrack races, `ndots:5` amplification | Enable the CoreDNS `log` plugin: [LoadBalancers, DNS and Services, Task 5](./operate/load-balancer-dns-and-services.md#task-5-edit-the-corefile-safely-query-logging) |

---

### Symptom: Envoy Gateway / Gateway API Returns `500` or `503`

Envoy Gateway accepts the connection but cannot hand it to a healthy backend. The code tells you which: `500` means the route's `backendRef` did not resolve (Envoy answers directly, no Pod contacted); `503` means it resolved but no endpoint is ready.

#### How to Diagnose:
```bash
kubectl describe httproute <route-name> -n <namespace> | grep -A 8 Conditions:
kubectl logs -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -c envoy --tail=20
```

#### Common Causes & Fixes:
1. **`500`: backend ref unresolved (`ResolvedRefs=False`).**
   - `RefNotPermitted`: an `HTTPRoute` points at a Service in another namespace without a `ReferenceGrant` there (Stage 2 drill `missing-refgrant`: `frontend-cross-ns` → `apollo-airlines-ui/frontend`). **Fix:** add the `ReferenceGrant` in the target namespace (`apollo-airlines-ui`).
   - Wrong Service name or port (`BackendNotFound`, string varies by Envoy Gateway version; drill `bad-route-port`). **Fix:** compare `kubectl get svc <svc> -n <ns>` ports with `backendRefs[].port`.
2. **`503` with access-log flag `UH`: no ready endpoints.** All backing Pods fail readiness, or the selector matches nothing (drill `wrong-selector`). **Fix:** check `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>`.

To see what Envoy itself did, read the proxy access log (`response_code`, `response_flags`: `NR` no route, `UH` no healthy upstream, `UF` connect failure). See [Operate the edge, Task 8](./operate/ingress-and-gateway.md#task-8-read-envoys-own-evidence-access-log-admin-config_dump-clusters).

---

## 💾 3. Storage & StatefulSet Issues

<DiagnosticTree
  title="TR-03 · Storage, PVC & StatefulSet Triage"
  subtitle="A Bound PVC is only step one—verify node attachment, ordinal identity, mount path, and real booking persistence."
  branches={[
    {
      id: "pvc-pending",
      symptom: "PVC Stuck in Pending",
      badge: "Provisioner",
      tone: "warn",
      owner: "StorageClass / CSI provisioner",
      command: "kubectl describe pvc <pvc-name> -n <namespace> | grep -A 8 Events:",
      lookFor: "WaitForFirstConsumer waiting on Pod scheduling (normal until Pod runs) vs. nonexistent StorageClass name.",
      fix: "Ensure storageClassName matches an existing class (standard on kind) and check why the consumer Pod isn't scheduled."
    },
    {
      id: "failed-attach",
      symptom: "Pod Stuck ContainerCreating (FailedAttachVolume)",
      badge: "Zonal / RWO",
      tone: "danger",
      owner: "CSI volume attachment / AZ topology",
      command: "kubectl describe pod <pod-name> -n <namespace> | grep -A 8 Events:",
      lookFor: "Multi-Attach error for ReadWriteOnce volume or EBS AZ mismatch (volume in us-east-1a, node in us-east-1b).",
      fix: "Use WaitForFirstConsumer on StorageClass and wait for terminating Pod to release RWO lock."
    },
    {
      id: "empty-db",
      symptom: "DB Boots Empty After Pod Replacement",
      badge: "Identity / PGDATA",
      tone: "data",
      owner: "Deployment vs. StatefulSet / emptyDir",
      command: "kubectl get pvc -n <ns> && kubectl logs <db-pod> -n <ns> | head -n 30",
      lookFor: "Using emptyDir (Stage 1), mounting at PGDATA root (lost+found blocks initdb), or initdb running on a newly created PVC.",
      fix: "Mount PVC at /var/lib/postgresql/data with PGDATA=/var/lib/postgresql/data/pgdata under a StatefulSet."
    },
    {
      id: "verify-rows",
      symptom: "Claim Bound, Must Prove Real Durability",
      badge: "Evidence",
      tone: "control",
      owner: "Application & PostgreSQL data path",
      command: "kubectl exec -n apollo-airlines-apps booking-db-0 -- psql -U postgres -d booking -c 'SELECT count(*) FROM bookings;'",
      lookFor: "Seed rows only vs. newly created passenger booking surviving StatefulSet Pod deletion (new UID, same PVC).",
      fix: "Always write a post-seed booking, replace booking-db-0, and verify that exact booking returns via API."
    }
  ]}
/>

### Symptom: PVC Stuck in `Pending`

#### How to Diagnose:
```bash
kubectl describe pvc <pvc-name> -n <namespace> | grep -A 5 Events:
```

#### Common Causes & Fixes:
- **`WaitForFirstConsumer` Binding Mode**:
  If events say `Waiting for first consumer to be created before binding`, this is **normal behavior**! The provisioner is waiting for the Pod to be scheduled to a specific worker node/AZ before provisioning disk space.
- **Missing or Misspelled StorageClass**:
  If the PVC references `storageClassName: fast-ebs`, but no StorageClass with that name exists (`kubectl get storageclass`), the PVC stays `Pending` forever.
- **Practise it:** [Operate PostgreSQL, Redis and PVCs, Task 4](./operate/postgres-and-pvcs.md#task-4-debug-a-pending-pvc) creates a claim with a missing class and walks through the events.

### Symptom: restoring a dump fails with `relation "…" already exists`

A new or recreated database volume ran `/docker-entrypoint-initdb.d/init.sql`, which created the tables. The `pg-backup` dumps have no `--clean`. Drop and recreate the database before replaying, or dump with `pg_dump --clean --if-exists`. Full procedure: [Operate PostgreSQL, Redis and PVCs, Task 3](./operate/postgres-and-pvcs.md#task-3-restore-a-lost-database-in-place).

### Symptom: `kubectl drain` retries "would violate the pod's disruption budget"

`kubectl get pdb -A` shows `ALLOWED DISRUPTIONS 0`. `kubectl describe pdb <name>` compares `Current healthy` with `Desired healthy`; inspect the Pending or unready replica (`kubectl describe pod`) and fix the cause (scale up, fix readiness, free capacity) rather than deleting the PDB. Consider `unhealthyPodEvictionPolicy: AlwaysAllow` for workloads whose crash-looping replicas should not block maintenance, and pass `--timeout` so scripts fail loudly. Worked example: [Operate drains, disruptions and probe failures, Task 3](./operate/drains-and-disruptions.md#task-3-debug-a-drain-blocked-by-a-poddisruptionbudget).

---

### Symptom: `FailedAttachVolume` (Zonal Cloud Constraint)

Occurs when running on AWS EKS or GCP GKE.

#### Explanation:
AWS EBS volumes are strictly zonal (e.g. `us-east-1a`). If a node dies in `us-east-1a` and Kubernetes tries to restart the database Pod on a node in `us-east-1b`, the EBS volume cannot physically attach across AZ boundaries!
**Fix**: Configure your StorageClass with `volumeBindingMode: WaitForFirstConsumer` and ensure node affinity matches volume topology.

---

### Quick reference: stateful workload failures

| Symptom | Cause | First command | Fix |
|---|---|---|---|
| Postgres `No space left on device`, Redis `aof_last_write_status:err` / `MISCONF` | Node filesystem full (kind local-path does not enforce the PVC size) or cloud volume full | `kubectl exec <db>-0 -- df -h /var/lib/postgresql/data`; `du -sh` on the data dir | Free space or prune dumps; on an expandable class, patch the PVC size |
| `kubectl patch pvc … storage` → `Forbidden: only dynamically provisioned pvc can be resized and the storageclass … must support resize` | StorageClass has `allowVolumeExpansion: false` (kind `standard`) | `kubectl get sc` | Not expandable; dump and restore onto a bigger claim |
| PV `Released`, new PVC will not bind to it | `Retain` PV still has `claimRef` to the deleted claim | `kubectl get pv <pv> -o jsonpath='{.spec.claimRef}'` | Back up, then `kubectl patch pv <pv> --type json -p '[{"op":"remove","path":"/spec/claimRef"}]'` and bind with `volumeName:` |
| `redis-0` CrashLoopBackOff, `Bad file format reading the append only file` | Corrupt AOF | `kubectl logs redis-0 --previous` | Scale to 0, `redis-check-aof --fix` from a helper Pod ([Operate PostgreSQL, Redis and PVCs](./operate/postgres-and-pvcs.md#repair-a-corrupt-redis-aof)) |
| `pg-backup` Job `Failed`, `kubectl logs job/…` finds no Pod | `BackoffLimitExceeded` deletes the failed Pod (`restartPolicy: OnFailure`) | `kubectl describe job <name>` | Re-run manually and follow with `kubectl logs -f` |
| Restore stops with `relation "…" already exists` | Plain dump replayed onto existing tables | `\dt` in the target DB | Drop/recreate the DB first, or `pg_restore --clean --if-exists` |
| Postgres crash loop after image bump: `database files are incompatible with server` | Major version change on an old data dir | `kubectl logs <db>-0 --previous` | Revert the image; upgrade via dump/restore. Never delete the PVC |

More procedures: [Operate PostgreSQL, Redis and PVCs](./operate/postgres-and-pvcs.md#break-and-fix).

---

## 📊 4. Autoscaling (HPA) Issues

<DiagnosticTree
  title="TR-04 · HPA Autoscaling Triage"
  subtitle="Walk the HPA pipeline in order: metrics-server API → CPU requests denominator → policy limits → node capacity."
  branches={[
    {
      id: "unknown-api",
      symptom: "TARGETS: <unknown> (FailedGetResourceMetric)",
      badge: "metrics-server",
      tone: "danger",
      owner: "metrics-server APIService",
      command: "kubectl get apiservice v1beta1.metrics.k8s.io && kubectl -n kube-system logs -l k8s-app=metrics-server --tail=30",
      lookFor: "APIService False (MissingEndpoints), or metrics-server to kubelet scrape errors in metrics-server logs (x509 ... doesn't contain any IP SANs). The API server to metrics-server hop uses insecureSkipTLSVerify: true, so it is not the TLS problem.",
      fix: "Deploy metrics-server with --kubelet-insecure-tls on kind and confirm pods are 1/1 Ready."
    },
    {
      id: "no-requests",
      symptom: "TARGETS: <unknown> (ScalingActive False, FailedGetResourceMetric: missing request for cpu)",
      badge: "requests.cpu",
      tone: "warn",
      owner: "Pod container resource requests",
      command: "kubectl get deploy search -n apollo-airlines-apps -o jsonpath='{.spec.template.spec.containers[*].resources}'",
      lookFor: "Condition ScalingActive False FailedGetResourceMetric with message missing request for cpu in container search (FailedComputeMetricsReplicas is the accompanying event). Any container, including a sidecar, without requests.cpu. Removing only requests while limits remain does not reproduce it: the API server defaults requests from limits.",
      fix: "Set resources.requests.cpu on every container in the Pod spec."
    },
    {
      id: "stabilized",
      symptom: "Desired Replicas Stay High After Load Drops",
      badge: "Stabilization",
      tone: "control",
      owner: "HPA behavior.scaleDown window",
      command: "kubectl get hpa search-hpa -n apollo-airlines-apps -o yaml | grep -A 12 behavior:",
      lookFor: "scaleDown.stabilizationWindowSeconds: 300 holding the trailing 5-minute peak to avoid thrashing.",
      fix: "Expected anti-thrashing behavior; wait 5 minutes or tune policy only for short local demos."
    },
    {
      id: "scaled-pending",
      symptom: "HPA Scaled Up, New Pods Stuck Pending",
      badge: "Capacity / Spread",
      tone: "workload",
      owner: "kube-scheduler / worker nodes",
      command: "kubectl describe pod -n apollo-airlines-apps -l app=search | grep -A 6 Events:",
      lookFor: "Insufficient CPU or topologySpreadConstraints (maxSkew: 1) unable to fit on single-worker clusters.",
      fix: "Ensure >= 2 worker nodes exist with allocatable CPU headroom and matching node-role=worker labels."
    }
  ]}
/>

### Symptom: HPA Shows `TARGETS: <unknown> / 70%`

#### How to Diagnose:
```bash
kubectl describe hpa <hpa-name> -n <namespace>
```

#### Common Causes & Fixes:
1. **Missing Resource Requests**:
   HPA calculates CPU percentage as `(Actual Usage / Requested CPU)`. If your Deployment containers do not specify `resources.requests.cpu`, HPA math cannot divide by zero!
   **Fix**: Declare CPU requests on all containers.
2. **`metrics-server` Not Running**:
   Test if metrics API is responding:
   `kubectl top pods -n <namespace>`
   If it returns `error: Metrics API not available`, deploy or restart `metrics-server`.

### Symptom: HPA pinned at `MAXPODS` (`ScalingLimited=True`, `TooManyReplicas`)

Load needs more replicas than `maxReplicas` allows (dev: 3). `kubectl describe hpa search-hpa -n apollo-airlines-apps` shows the desired count clamped. Raise `autoscaling.search.maxReplicas` in `values-<env>.yaml` after checking node headroom (`kubectl describe nodes | grep -A6 'Allocated resources'`), or reduce per-request cost (cache hit rate). Worksheet: [Operate HPA and VPA, Task 11](./operate/hpa-and-vpa.md#task-11-work-a-capacity-worksheet-from-real-measurements).

### Other HPA and VPA symptoms

| You see | Likely cause | First command / fix |
|---|---|---|
| `search` drops to 1–2 replicas right after `apply.sh` / `kubectl apply -k` | `helm upgrade` or the Kustomize overlay re-applies `spec.replicas` (`templates/apps/search.yaml:30`) | Check `kubectl get events -n apollo-airlines-apps --field-selector involvedObject.name=search-hpa`. Chart omits `replicas:` while HPA is enabled (post-pin); Argo CD uses `ignoreDifferences` on `/spec/replicas`. See [Operate HPA and VPA, Task 8](./operate/hpa-and-vpa.md#task-8-avoid-the-helm-replicas-reset) |
| `verify.sh --env dev` fails `vpa/search-vpa exists in dev` | Left over from `--with-vpa` | `apply.sh --env dev --skip-build` |
| `kubectl get vpa`: `the server doesn't have a resource type` | No VPA CRD in dev | Expected in dev; use `apply.sh --env dev --with-vpa` to install it |
| HPA says 3 desired/current but a Pod is `Pending` | The HPA counts Pods it asked for, not Ready ones | `kubectl get pods -l app=search -n apollo-airlines-apps` |

Practise these: [Operate HPA and VPA](./operate/hpa-and-vpa.md), [Operate k6](./operate/k6.md).

---

### Symptom: Pod `Running`, `READY 0/1`, no restarts

- Readiness is failing: the kubelet removed the Pod from endpoints but left it running.
- Check: `kubectl describe pod <pod> -n <ns> | grep -i readiness`; `kubectl exec -n <ns> <pod> -- wget -qO- http://127.0.0.1:<port>/readyz` (Stages 1–3) or `/healthz/ready` (Stages 4+). On `identity` (`python:3.12-slim`, no `wget`), run `kubectl exec -n <ns> deploy/identity -- python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/healthz/ready').read().decode())"`.
- Typical causes: a dependency down (DB, flight), or wrong config (e.g. `FLIGHT_SERVICE_URL` typo after a ConfigMap edit).
- `kubectl rollout undo` does **not** fix a bad ConfigMap; fix the ConfigMap and restart the rollout.

### Symptom: Gateway route accepted but traffic fails

| Condition | Meaning | Fix |
|---|---|---|
| `Accepted=False` (`NotAllowedByListeners`) | Listener's `allowedRoutes` forbids the route's namespace | Edit the Gateway listener |
| `ResolvedRefs=False` (`RefNotPermitted`) | Cross-namespace backend without `ReferenceGrant` | Add the grant in the Service's namespace |
| `ResolvedRefs=False` (`BackendNotFound` or similar, version-dependent) | Wrong Service name/port | Fix `backendRefs` |
| Listener `ResolvedRefs=False` (`InvalidCertificateRef`) | TLS Secret missing | Recreate the Secret (`apollo-tls-secret` in Stages 2–4, `apollo-edge-tls` in Stages 5–7); HTTP listener keeps working |
| All conditions `True`, HTTP `503` | Route status checks references, not endpoints: backend has no ready Pods | `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>` |
| `curl -k` works, `curl --cacert` fails (exit 60), listener `ResolvedRefs=True` | Secret holds a valid pair for the wrong names | `openssl s_client -connect $GW:443 -servername <host> \| openssl x509 -noout -subject -ext subjectAltName` |

### Symptom: Helm upgrade "succeeded", app unhealthy

- `helm status` reports `deployed` once the API accepted the objects. Add `--wait`; use `--rollback-on-failure` (Helm 4; `--atomic` in Helm 3) to roll back automatically.
- Recover: `helm history <rel>` → `helm get values <rel> --revision <N>` to confirm the target is good → `helm rollback <rel> <N> --wait`. Data written meanwhile stays.
- `another operation (install/upgrade/rollback) is in progress`: the latest revision is `pending-*` (a killed command). `helm rollback` to the last good revision clears it; if the only revision is `pending-install`, `helm uninstall` and reinstall.
- `conflict ... with "kubectl" with subresource "scale" ... .spec.replicas` on **any** upgrade: someone scaled by hand and now owns `spec.replicas` (Helm 4 server-side apply). Scale back and rerun with `--force-conflicts`.
- Full recipes: [Operate Helm](./operate/helm.md#task-5-recover-a-release-stuck-in-pending-upgrade).

### Symptom: Kustomize overlay does not do what you expect

- `no such file or directory` under `accumulating resources`: wrong relative path. `is not in or below`: a single file outside the overlay; reference the base directory. `--load-restrictor LoadRestrictionsNone` is not a fix for either in normal overlays.
- A `target:` patch changes nothing and prints no error: the selector matched nothing. Patches run before `namePrefix` and `namespace`, so use base names.
- `no matches for Id ...`: a strategic-merge patch file names an object or namespace not in the render.
- `may not add resource with an already registered id`: the same object is listed twice.
- A removed object is still in the cluster: `apply -k` does not prune; `kubectl diff -k` does not show it either.
- Details: [Operate Kustomize](./operate/kustomize.md#task-6-break-it-and-read-the-error).

### Symptom: Pod stuck `Terminating` / always takes the grace period

- The process ignores SIGTERM (PID 1 has no default handler). Handle the signal, or lower `terminationGracePeriodSeconds`. Exit code `137` confirms SIGKILL.

### Docker / Compose (Launchpad)

| Symptom | Likely cause | First command |
|---|---|---|
| `Restarting (3)` on `identity` | Startup DB connection fails (wrong URL/password); uvicorn exits | `docker compose logs --tail=40 identity` |
| Go service `Up (unhealthy)`, `/readyz` 503 | DB or peer unreachable; Go services retry then keep running | `docker inspect -f '{{json .State.Health}}' <c> \| jq '.Log[-1]'` |
| `Exited (0)` immediately | Not a long-running foreground command | `docker inspect -f '{{json .Config.Cmd}}' <image>` |
| `Exited (127)` | Wrong command path | `docker compose run --rm --no-deps --entrypoint sh <svc>` |
| `port is already allocated` | Another container holds the port | `docker ps --filter publish=<port>` |
| `address already in use` | A host process holds the port | `ss -ltnp 'sport = :<port>'` / `lsof -nP -iTCP:<port> -sTCP:LISTEN` |
| `[emerg] … Read-only file system` on frontend | `/tmp` tmpfs missing with `read_only: true` | `docker compose config frontend` |
| Env change ignored | Used `docker compose restart` | `docker compose up -d <svc>` |
| Container removed and not back | `restart: always` only restarts exited containers | `docker compose up -d <svc>` |

- `restart: always` restarts a container that **exited**, not one that was **removed** or intentionally stopped. Run `docker compose up -d <service>`.
- Full tasks: [Operate Docker and Compose](./operate/docker-and-compose.md).
---

## 📦 5. Delivery, GitOps & Edge LoadBalancer Failures

### MetalLB `LoadBalancer` Stuck in `EXTERNAL-IP <pending>`
- Check MetalLB pods & pool: `kubectl get pods -n metallb-system` and `kubectl get ipaddresspool,l2advertisement -n metallb-system`.
- Check controller/speaker logs: `kubectl logs -n metallb-system -l component=controller --tail=30`.
- Common causes: `apollo-pool` (`172.18.0.50-172.18.0.100`) exhausted, subnet mismatch with `docker network inspect kind`, or webhook race during install (reapply pool YAML). On Docker Desktop macOS/Windows, MetalLB L2 IPs are not routed from the host OS; use `kubectl port-forward`.
- **IP assigned but unreachable:** MetalLB does not check that the pool belongs to the kind subnet. Compare `kubectl get ipaddresspool -n metallb-system -o yaml` with `docker network inspect kind -f '{{(index .IPAM.Config 0).Subnet}}'`. The `nodeAssigned` event on the Service names the node answering ARP. More: [LoadBalancers, DNS and Services, Task 1](./operate/load-balancer-dns-and-services.md#task-1-ip-assigned-but-unreachable-missing-l2advertisement).

### Argo CD `OutOfSync`, `ComparisonError`, or Stuck `Terminating`
- **Access & inspect:** `kubectl port-forward svc/argocd-server -n argocd 8080:443 &`, then `argocd app get <app> --grpc-web` and `argocd app diff <app> --grpc-web`. Full guide: [Operate Argo CD](./operate/argocd.md#task-5-break-it-three-ways-and-fix-it).
- **`ComparisonError` / `InvalidSpecError`:** Repo-server cannot render the Helm chart or Kustomize overlay (`kubectl logs -n argocd deploy/argocd-repo-server --tail=50`). Trigger a hard refresh with `argocd app get <app> --hard-refresh --grpc-web`.
- **Ownership collision adopting Helm release:** `invalid ownership metadata` (`Invalid ownership metadata`) or objects flipping between owners means Helm and Argo CD both manage them. Uninstall the Helm release (`bash stages/stage5/scripts/teardown.sh --mode helm`) before bootstrapping Argo CD. To adopt deliberately, set `prune: false` on the Application until `argocd app diff` is clean.
- **Practise:** [Operate Helm](./operate/helm.md), [Operate Argo CD](./operate/argocd.md).
- **Stuck `Terminating` on `Application` or `argocd` namespace:** If the controller was deleted before the `Application` finished pruning, `metadata.finalizers` (`resources-finalizer.argocd.argoproj.io`) blocks deletion forever. Remove the finalizer on the stuck `Application` with `kubectl patch application <app> -n argocd --type merge -p '{"metadata":{"finalizers":null}}'` before deleting the `argocd` namespace.
- **`apollo11-prod` `Synced` + `Degraded` after its first sync:** `values-prod.yaml` requests `v1.0.0`, which is not built locally and not yet published to GHCR. Sync is correct, the image is missing. See the guided observation in [Stage 5, Step 6](./stage-5#step-6-argo-cd-git-applies-the-change).
- **A values-file change in Git renders no diff:** a Helm `parameters` entry on the Application overrides every values file. Check with `argocd app get <app> --show-params --grpc-web`; remove it with `argocd app unset <app> -p <key> --grpc-web` (or in Git).
- **`argocd app rollback` refused:** Argo CD refuses rollback while automated sync is on. Run `argocd app set <app> --sync-policy none --grpc-web`, roll back, then `git revert` and restore the Application.
- **HPA-managed replicas keep resetting (Stage 7):** ignore `/spec/replicas` in `ignoreDifferences` **and** set the sync option `RespectIgnoreDifferences=true`; the first only hides the diff, the second keeps the field out of the apply.
- **Fork CI: `denied: permission_denied` or `ImagePullBackOff` on `ghcr.io/<you>/...`:** set `IMAGE_PREFIX` in your fork's `main.yml` to your lowercase owner, and make the GHCR package public or add an `imagePullSecret`. See [Operate GitHub Actions](./operate/github-actions.md#task-2-run-the-pipeline-in-your-fork-and-fix-the-first-failure).

---

## 🔭 6. Observability Failures (Stage 6)

Operator guides: [Prometheus](./operate/prometheus.md) · [Alerting](./operate/alerting.md) · [Grafana](./operate/grafana.md) · [OTel, Loki and Tempo](./operate/otel-loki-tempo.md).

| Tool | Symptom | Root Cause | First Command / Fix |
|---|---|---|---|
| **Prometheus** | Target missing from `/targets` | `ServiceMonitor` wrong namespace, missing `app.kubernetes.io/part-of: apollo-airlines` label, or `endpoints[].port` is a quoted number (`"8082"`) or a name the Service lacks (no error, nothing scraped) | `kubectl get servicemonitor -n apollo-observability --show-labels`; compare `endpoints[].port` with `kubectl get svc <svc> -o jsonpath='{.spec.ports[*].name}'`; verify `Prometheus/apollo` selectors & `config-reloader` logs |
| **Prometheus** | `kubectl apply` rejects a `ServiceMonitor` with `port: 8082` | `endpoints[].port` is a string (a Service port **name**); an unquoted number fails API schema validation | Use the port name (`http`), or put the number in `targetPort`; `kubectl explain servicemonitor.spec.endpoints.port` |
| **Prometheus** | Service scaled to 0 / target removed, `ApolloServiceDown` silent | No endpoints or ServiceMonitor means no target and no `up` series, so `up == 0` never matches | Alert on `absent(up{job="<svc>"})` (returns `1`; [Operate Prometheus](./operate/prometheus.md#break-and-fix-tell-down-from-missing), [Operate alerting, Task 2](./operate/alerting.md#task-2-write-an-alert-and-test-it-offline)) |
| **Prometheus** | Target `DOWN` in `/targets` | App Pod failing readiness or wrong `path` (`/metrics`) | Check `lastError` via `curl -s localhost:19090/api/v1/targets \| jq '.data.activeTargets[] \| select(.health!="up")'` ([Operate Prometheus](./operate/prometheus.md#break-and-fix)) |
| **Prometheus** | Query empty while the target is up | Range shorter than 2 scrapes (`[30s]` at a 30s interval), or a wrong label value (`identity-service` vs `identity`) | `count by (service) (http_requests_total)` |
| **Prometheus** | Series count climbs; identity has many `path` values | Raw-URL path labels on 404 in identity | `topk(5, count by (path) (http_requests_total{service="identity"}))`; `metricRelabelings` ([Operate Prometheus, Task 5](./operate/prometheus.md#task-5-find-and-contain-a-cardinality-leak)) |
| **Prometheus** | Queries stop, Pod crash-loops with `no space left on device` / WAL errors | 30d retention on a 1Gi `prometheus-apollo` PVC with no `retentionSize` | `kubectl exec -n apollo-observability prometheus-apollo-0 -c prometheus -- df -h /prometheus`; `curl -s localhost:19090/api/v1/status/tsdb`; patch `spec.retentionSize` |
| **Prometheus** | `PrometheusRule` never evaluates | Missing `namespace: apollo-observability` or `part-of: apollo-airlines`, or PromQL syntax error | `promtool check rules /tmp/rules.yaml`; check `kubectl logs -n apollo-observability deploy/prometheus-operator` |
| **Alertmanager** | Alert firing in Prometheus, absent in `alert-receiver` | `group_wait`/`for` window still counting down, active silence, or wrong `alerting.alertmanagers` ref | `curl -s localhost:19090/api/v1/alertmanagers`; `curl -s localhost:19093/api/v2/alerts` and `curl -s localhost:19093/api/v2/silences`; walk [Operate alerting](./operate/alerting.md#break-and-fix) |
| **Alertmanager** | Edited `alertmanager-config`, routing unchanged | Apollo's Alertmanager is a plain Deployment with **no config-reloader** (no Operator `Alertmanager` CR) | After the kubelet syncs the volume (~1 min): `curl -X POST localhost:19093/-/reload` (or `kubectl exec deploy/alertmanager -- wget -qO- --post-data= http://127.0.0.1:9093/-/reload`); confirm with `curl -s localhost:19093/api/v2/status \| jq -r .config.original`. Under Helm/Argo CD, change the chart, not the ConfigMap |
| **Alertmanager** | Silence expired, no new notification | Alert already delivered; waits `repeat_interval` (1h) | Expected behaviour |
| **Grafana** | Panels show `No data` or datasource error | Empty time window, wrong datasource UID, or Prometheus/Loki/Tempo Pod not Ready | Click **Connections → Data sources → Save & test**; `kubectl logs -n apollo-observability deploy/grafana` |
| **Grafana** | "Cannot save provisioned dashboard" | File provider without `allowUiUpdates`: file-provisioned dashboards cannot be saved over from the UI; a "Save as" copy lives only in the `grafana-data` PVC, not in Git | Export the JSON and ship it through the chart ([Operate Grafana](./operate/grafana.md#task-6-load-your-dashboard-the-way-the-chart-does)) |
| **Grafana** | New dashboard ConfigMap never appears | The projected volume lists ConfigMaps explicitly | Add it to `deploy/grafana` `volumes[dashboards].projected.sources` |
| **Loki / Alloy** | LogQL `{app="booking"}` returns 0 lines, or `\| json` adds `service_extracted` | Alloy maps pod label `app` to Loki label **`service`**, not `app` (and JSON field is `message`, not `msg`); body `service` collides with the stream label | Query `{namespace="apollo-airlines-apps", service="booking"}`; filter on `service_extracted` after `\| json`; inspect `kubectl logs -n apollo-observability ds/alloy` |
| **Loki** | `\| json` results carry `__error__="JSONParserErr"` | Gin `[GIN]` access lines are plain text | Add `!= "[GIN]"` before `\| json`, or `\| __error__=""` after ([Operate OTel, Loki and Tempo](./operate/otel-loki-tempo.md#task-3-logql-workout)) |
| **Loki** | PVC fills; old logs never expire | Compactor retention not enabled | `kubectl exec deploy/loki -- df -h /var/loki` |
| **Tempo / OTel** | Traces missing for a request, or `otelcol_exporter_send_failed_spans` rising | Missing `traceparent` propagation, `OTEL_EXPORTER_OTLP_ENDPOINT` pointing to wrong host/port (`4317`), `10s` flush window, or Tempo unreachable | `kubectl logs -n apollo-observability ds/otel-collector`; check `:13133` health & `deploy/tempo` `/ready`. Collector logs `Exporting failed ... Will retry` = Tempo unreachable; Pods stay Ready. Compare `otelcol_receiver_accepted_spans` vs `otelcol_exporter_sent_spans` (`:8888`, [Operate OTel, Loki and Tempo](./operate/otel-loki-tempo.md#task-1-read-the-collectors-own-health)) |
| **Tempo / TraceQL** | `{ service.name = "booking" }` returns an error or nothing | TraceQL attributes need a scope | Use `{ resource.service.name = "booking" }` or `.service.name` ([Operate OTel, Loki and Tempo](./operate/otel-loki-tempo.md#task-4-traceql-workout)) |
| **Tempo / Grafana** | Service Graph / node graph tab empty | Tempo `metrics_generator` is not enabled in Stage 6 | Expected; read the trace waterfall instead |
| **Blackbox** | `probe_success == 0` | `HTTPRoute` deleted, `frontend` Pod down, or `https_apollo` missing `ca.crt` in `blackbox-trust` | `curl "localhost:19115/probe?target=http://frontend.apollo-airlines-ui.svc:3000/healthz&module=http_2xx&debug=true"` |

Full tasks: [Operate Prometheus](./operate/prometheus.md), [Alerting](./operate/alerting.md), [Grafana](./operate/grafana.md), [OTel, Loki and Tempo](./operate/otel-loki-tempo.md).

---

## 📈 7. Scaling, Redis, Load Tests & Optional Labs

| Tool | Symptom | Root Cause | First Command / Fix |
|---|---|---|---|
| **VPA** | `kubectl get vpa` has empty recommendations | VPA disabled in `dev` (`apply.sh --env dev --with-vpa` needed; undo it with `apply.sh --env dev --skip-build` before `verify.sh --env dev`) or `vpa-recommender` still warming up | `kubectl get deploy,pods -n kube-system \| grep vpa`; `kubectl logs -n kube-system deploy/vpa-recommender` |
| **Redis** | `/healthz/ready` shows `"cache":"unreachable"` | `redis-0` Pod down or `REDIS_URL` misconfigured; `search` fails open to PostgreSQL | `kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli PING`; check `INFO stats` |
| **Redis** | Cache hit ratio stays `0%` (`MISS`) | `SEARCH_DATE` outside seeded 31-day window, `TTL` expired (`300s`), or memory eviction (`128Mi`) | `redis-cli SCAN 0 MATCH 'search:*'`; `redis-cli INFO memory` (`evicted_keys`) |
| **`k6`** | Process exits with code `99` | One or more `thresholds` (e.g., `p(95)` latency or `http_req_failed`) breached | Inspect stdout `http_req_duration{scenario:…}` & `dropped_iterations`; check Pod CPU throttling and DB/Redis health. In `--summary-export` JSON, `"thresholds": {"p(95)<200": true}` means **failed** |
| **`k6`** | Process exits with code `107` | Script exception, or `fail()` in `setup()` (no seeded flights for `SEARCH_DATE`) | Read the first error line; set `SEARCH_DATE` inside the seeded window |
| **`k6`** | `dropped_iterations` > 0 with low `http_req_waiting` and idle Pods | Load generator saturated (host CPU, `maxVUs`, single `port-forward` tunnel) | Raise `maxVUs`, use a quieter host or the Gateway path (`capacity.js`). See [Operate k6](./operate/k6.md#two-real-runs-interpreted-server-vs-load-generator) |
| **CNPG** | Standby out of sync, failover slow, or `currentPrimary` ≠ `targetPrimary` for minutes | Instance Pod `Pending` (local-path PVC pinned to a lost node), standby still cloning, replication slot lag, or operator error | `kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.phase} {.status.instancesStatus}'`; `kubectl describe cluster booking-lab -n apollo-data-lab`; check `pg_stat_replication` & `kubectl -n cnpg-system logs deploy/cnpg-cloudnative-pg --tail=50`; see [CloudNativePG lab troubleshooting](./labs/cloudnativepg#troubleshooting) |
| **`kubectl debug`** | `--profile=restricted` container never starts; `container has runAsNonRoot and image will run as root` | The debug image runs as root | Add `--custom` with `runAsUser: 65534` (see [command reference §10](./command-reference.md)) |
| **Velero** | `velero restore` shows `Completed` but data did not change | The restore skips existing objects | `velero restore describe <r>`, Warnings section; use `--namespace-mappings` or delete first ([Operate Velero](./operate/velero-backup-restore.md)) |
| **Terraform (EKS)** | `terraform validate` in `stages/eks/terraform`: `Reference to undeclared module` | Known prototype defect 6 | See [EKS reference](./eks.md) |
| **Falco** | Expected security alert never fires | Driver not started, rule syntax/load error, wrong `modern_ebpf` kernel hook, condition doesn't match, or kernel drops | Startup log (`modern BPF probe`, `schema validation: ok`); `kubectl -n falco exec ds/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml`; compare event fields with the condition; `grep -i drop` in logs; check `:8765/metrics` |
| **Pod Security Admission** | Deployment applied, `READY 0/N`, no Pods | PSA `enforce` rejects the Pods, not the Deployment | `kubectl describe rs -l app=<name>` → `FailedCreate ... violates PodSecurity` |

---

## 🔒 8. Security, Admission, Cloud & Control-Plane Failures

| Symptom / Error | Likely Cause | First Command / Fix |
|---|---|---|
| `NetworkPolicy` applied: `bad address` / `NXDOMAIN`, `timed out`, or `connection refused` | `bad address`: egress policy forgot CoreDNS UDP/TCP `53`; `timed out`: ingress or egress policy dropped packet silently; `connection refused`: policy *allowed* traffic, container port isn't listening | Check `NetworkPolicy` on **both** ends + `kube-dns` TCP/UDP `53` rule ([NetworkPolicy](./learn/security/network-policy)) |
| `Error from server (InternalError): failed calling webhook ... connection refused` | Fail-closed `MutatingWebhookConfiguration` / `ValidatingWebhookConfiguration` (e.g., Kyverno, ESO) has 0 Ready webhook Pods—even fixes in that namespace get blocked | `kubectl get pods -n <webhook-ns>`; ensure controller exclusions cover `kube-system` and the webhook's own namespace |
| `ExternalSecret` `SecretSyncedError`, or Pod still holds stale rotated secret | Vault/store unreachable, wrong `remoteRef` path, missing `auth.kubernetes` role, or Deployment wasn't restarted after Secret update | `kubectl describe externalsecret,clustersecretstore -A`; check Reloader annotation or `kubectl rollout restart` ([Secrets & supply chain](./learn/security/secrets-and-supply-chain)) |
| Node `NotReady` or Pods marked `Evicted` (`DiskPressure` / `MemoryPressure`) | Node disk/RAM exhausted (`BestEffort` evicted first, then `Burstable` over requests) or `kubelet` stopped | `kubectl describe node <node>` → `Conditions`; prune unused images/ephemeral files; add `ephemeral-storage` limits |
| Pod stays `Pending` with **zero** `FailedScheduling` events | `kube-scheduler` itself is crashed, paused, or misconfigured in `/etc/kubernetes/manifests/` | `kubectl get pods -n kube-system -l component=kube-scheduler`; inspect static Pod logs / manifest ([Operate Control Plane](./operate/control-plane-and-upgrades)) |
| `kube-apiserver` `x509: certificate has expired` or `connection refused` on `:6443` | `kubeadm` control-plane certificates expired or static Pod manifest broken | Exec/SSH onto control-plane host: `kubeadm certs check-expiration`; inspect `/etc/kubernetes/manifests/*.yaml` and `crictl ps -a` |
| Namespace stuck `Terminating` (beyond Argo CD `Application` finalizers) | Leftover CR finalizers after uninstalling an Operator, or a broken aggregated `APIService` (`DiscoveryFailed` on `v1beta1.metrics.k8s.io`) blocking discovery | `kubectl get ns <ns> -o jsonpath='{.status.conditions}'`; `kubectl get apiservice` (fix/delete dead `APIService`); inspect remaining objects via `kubectl api-resources --verbs=list --namespaced` |
| Cloud/EKS: `terraform destroy` hangs or Pod Identity returns `AccessDenied` | Controller-managed AWS NLBs/ENIs still attached to VPC subnets; wrong Pod Identity association / IRSA trust policy | Delete `LoadBalancer` Services/Ingresses & wait for AWS LBC cleanup before `terraform destroy`; verify `eks-pod-identity-agent` + IAM policy ([Operate EKS basics](./operate/eks-basics)) |

---

## 🧰 Quick Diagnostic Command Cheat Sheet

```bash
# Pods not Running/Succeeded across the cluster
kubectl get pods -A --field-selector=status.phase!=Running,status.phase!=Succeeded
# Pods that ARE Running but not Ready (the silent readiness failure a phase filter hides)
kubectl get pods -A -o json | jq -r '.items[] | select(.status.phase=="Running") | select(any(.status.conditions[]?; .type=="Ready" and .status!="True")) | "\(.metadata.namespace)/\(.metadata.name)"'

# Stream logs of all pods with a specific label
kubectl logs -n apollo-airlines-apps -l app=booking --tail=50 -f

# Check recent warning events across all namespaces
kubectl get events -A --field-selector type=Warning --sort-by=.metadata.creationTimestamp

# Temporarily test network access into a private cluster service
kubectl run curl-debug --rm -it --image=curlimages/curl -- sh
```
