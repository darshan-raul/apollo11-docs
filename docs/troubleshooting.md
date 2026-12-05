---
title: "The Apollo11 Kubernetes Troubleshooting Bible"
description: "Systematic diagnostic flows and symptom-to-solution matrices for Pod crashes, networking failures, storage deadlocks, and Helm errors."
sidebar_label: "Troubleshooting Bible"
---

# The Apollo11 Kubernetes Troubleshooting Bible

- Start with the **question**, not a favourite command.
- `Pending` = scheduling. Empty EndpointSlice = selector or readiness. `503` = edge, Service or app.
- Do not delete a Pod before you know which: it erases the evidence.

## Symptom → first command

| Symptom | Likely owner | First command |
|---|---|---|
| `Pending`, `NODE <none>` | Scheduler | `kubectl describe pod` → Events (`FailedScheduling`) |
| `ErrImagePull` / `ImagePullBackOff` | Kubelet / registry | `kubectl describe pod` → Events |
| `Running` but `0/1`, `RESTARTS 0` | Readiness (config or dependency) | `describe` → Readiness; `exec … wget /readyz` (or `python3 urllib.request` on `identity`; `/healthz/ready` in Stage 4+) |
| `CrashLoopBackOff` | Your app | `kubectl logs --previous` |
| Service resolves, calls hang | Selector / endpoints | `kubectl get endpoints <svc>` (`<none>` = no match) |
| `NXDOMAIN` across namespaces | DNS name form | `nslookup <svc>.<namespace>` |
| 404 from the proxy | No route matched | `get ingress` / `get httproute` |
| 5xx from the proxy | Route OK, backend not | Route `ResolvedRefs`; endpoints ready? |
| HPA `<unknown>` | Missing CPU request / metrics-server | `describe hpa`; `kubectl top pods` |
| DB "empty" after replacement | Storage boundary | `get pvc`; `logs` for `initdb` vs `Skipping initialization` |
| Helm says `deployed`, app broken | Release ≠ health | `kubectl rollout status`; use `--atomic` |
| Argo reverts my change | GitOps self-heal | Edit Git, not the cluster |
| Argo CD `ComparisonError` / stuck `Terminating` | Repo-server render or finalizer | `argocd app get <app>`; check `argocd-repo-server` logs / `resources-finalizer.argocd.argoproj.io` |
| Prometheus target missing or `down` | Selector, namespace, or `/metrics` | Check `/targets`; verify `apollo-observability` ns + `part-of: apollo-airlines` |
| Loki query returns 0 lines | Wrong stream label (`app` vs `service`) | Use `{namespace="apollo-airlines-apps", service="booking"}`; check `ds/alloy` logs |
| LoadBalancer stays `<pending>` | MetalLB pool exhausted or webhook | `kubectl get ipaddresspool -n metallb-system`; `logs -l component=controller` |
| `k6` exits `99` or Redis `"cache":"unreachable"` | Threshold breach or Redis down | Check `k6` `p(95)`/`checks`; `redis-cli PING` & `INFO stats` |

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
 │ RUNG 2: Cluster Chronological Events (kubectl get events --sort-by=...)     │
 ├─────────────────────────────────────────────────────────────────────────────┤
 │ RUNG 1: High-Level Snapshot (kubectl get pods,svc,deploy -o wide)           │
 └─────────────────────────────────────────────────────────────────────────────┘
```

Never jump to Rung 4 (application logs) if Rung 1 shows the Pod is `Pending`! If a Pod is `Pending`, its container has not started, so it has no logs. Read Rung 2 (Events) instead!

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
| **Missing ConfigMap / Secret Key** | Describe shows `CreateContainerConfigError` or `RunContainerError` | Check `kubectl get configmap,secret -n <namespace>`. Verify that the exact key referenced in `valueFrom` exists. |
| **Database Connection Refused** | Logs show `dial tcp: connection refused` or `timeout connecting to postgres` | Check if database pod is running (`kubectl get pods -l tier=data`). Verify database hostname in `DATABASE_URL`. |
| **Port Binding Error** | Logs show `bind: address already in use` | Application code is attempting to bind multiple listeners to the same port, or listening on a privileged port (&lt; 1024) as non-root. |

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
| **Typo in Image Tag or Repository** | `manifest for <image>:<tag> not found` or `NotFound` | Verify image name in Deployment manifest. In kind local clusters, ensure you ran `kind load docker-image <image>:<tag>`. |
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
| **Insufficient Node Resources** | `0/2 nodes are available: 2 Insufficient cpu/memory` | The sum of all Pod `requests` exceeds available node capacity. Reduce container `resources.requests` or add worker nodes. |
| **Unsatisfied Node Taint** | `0/2 nodes are available: 1 node had untolerated taint {workload: search}` | The node has a taint that the Pod does not tolerate. Add matching `tolerations` to the Pod spec. |
| **Unbound PersistentVolumeClaim** | `pod has unbound immediate PersistentVolumeClaims` | The Pod mounts a PVC that cannot bind to a PV. Inspect the PVC using `kubectl describe pvc <pvc-name>`. |
| **Mismatched NodeSelector / Affinity** | `0/2 nodes are available: 2 node(s) didn't match Pod's node selector` | Verify node labels (`kubectl get nodes --show-labels`) match the Pod's `nodeSelector` or `nodeAffinity`. |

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
      symptom: "404 / 502 from Envoy Gateway",
      badge: "Gateway API",
      tone: "edge",
      owner: "Gateway / HTTPRoute / ReferenceGrant",
      command: "kubectl get gateway,httproute -A && kubectl describe httproute <route> -n <ns>",
      lookFor: "Gateway Programmed=False, HTTPRoute Accepted=False, or ResolvedRefs=False (missing ReferenceGrant across namespaces).",
      fix: "Verify Host header matches HTTPRoute hostnames, target backend port matches Service port, and ReferenceGrant permits cross-ns refs."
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

The Service exists, but traffic routed to it fails with connection timeout or connection refused.

#### How to Diagnose:
```bash
# Check endpoints behind the service
kubectl get endpoints <service-name> -n <namespace>
kubectl get endpointslices -n <namespace> -l kubernetes.io/service-name=<service-name>
```

#### Common Causes & Fixes:
1. **Selector Mismatch (The #1 beginner mistake!)**:
   - Check the Service selector: `kubectl get svc <name> -n <ns> -o jsonpath='{.spec.selector}'`
   - Check Pod labels: `kubectl get pods -n <ns> --show-labels`
   - If the Service selects `app: booking`, but the Pod is labeled `app: boking` or `name: booking`, the selector matches 0 pods!
2. **Pod Failing Readiness Probe**:
   - `Endpoints` only include Pods whose status condition is **`Ready: True`**!
   - If `booking` pods are in `Running` state, but failing `/readyz` (Stages 1–3) or `/healthz/ready` (Stages 4+), Kubernetes removes them from endpoints.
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

### Symptom: Gateway API Returns `503 Service Unavailable`

Envoy Gateway accepts the connection, but fails to reach the backend microservice.

#### How to Diagnose:
```bash
# Inspect the HTTPRoute status
kubectl describe httproute <route-name> -n <namespace> | grep -A 8 Conditions:
```

#### Common Causes & Fixes:
1. **Missing `ReferenceGrant` (Cross-Namespace Access)**:
   If an `HTTPRoute` references a Service in a different namespace (e.g. a route in `apollo-airlines-apps` targeting `frontend` in `apollo-airlines-ui`), conditions will report:
   `ResolvedRefs: False` with `RefNotPermitted`.
   **Fix**: Apply a `ReferenceGrant` in the target namespace (`apollo-airlines-ui`) granting permission to `HTTPRoute` objects from the source namespace (`apollo-airlines-apps`).
2. **Backend Service Has No Ready Endpoints**:
   Envoy Gateway cannot forward traffic if all backing pods are failing readiness probes.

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

---

### Symptom: `FailedAttachVolume` (Zonal Cloud Constraint)

Occurs when running on AWS EKS or GCP GKE.

#### Explanation:
AWS EBS volumes are strictly zonal (e.g. `us-east-1a`). If a node dies in `us-east-1a` and Kubernetes tries to restart the database Pod on a node in `us-east-1b`, the EBS volume cannot physically attach across AZ boundaries!
**Fix**: Configure your StorageClass with `volumeBindingMode: WaitForFirstConsumer` and ensure node affinity matches volume topology.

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
      lookFor: "APIService False (MissingEndpoints) or TLS errors against kind kubelets.",
      fix: "Deploy metrics-server with --kubelet-insecure-tls on kind and confirm pods are 1/1 Ready."
    },
    {
      id: "no-requests",
      symptom: "TARGETS: <unknown> (FailedComputeMetricsReplicas)",
      badge: "requests.cpu",
      tone: "warn",
      owner: "Pod container resource requests",
      command: "kubectl get deploy search -n apollo-airlines-apps -o jsonpath='{.spec.template.spec.containers[*].resources}'",
      lookFor: "Any container (including a sidecar) missing resources.requests.cpu, leaving utilization with zero denominator.",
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
| `ResolvedRefs=False` (`BackendNotFound`) | Wrong Service name/port | Fix `backendRefs` |
| Listener `ResolvedRefs=False` (`InvalidCertificateRef`) | TLS Secret missing | Recreate the Secret (`apollo-tls-secret` in Stages 2–4, `apollo-edge-tls` in Stages 5–7); HTTP listener keeps working |

### Symptom: Helm upgrade "succeeded", app unhealthy

- `helm status` reports `deployed` after the API accepted the objects. Add `--wait`; use `--atomic` to roll back automatically.
- Recover: `helm history <rel>` → `helm rollback <rel> <last-good>`. Data written meanwhile stays.

### Symptom: Pod stuck `Terminating` / always takes the grace period

- The process ignores SIGTERM (PID 1 has no default handler). Handle the signal, or lower `terminationGracePeriodSeconds`. Exit code `137` confirms SIGKILL.

### Symptom: Docker Compose container gone and not coming back

- `restart: always` restarts a container that **exited**, not one that was **removed** or intentionally stopped. Run `docker compose up -d <service>`.

---

## 📦 5. Delivery, GitOps & Edge LoadBalancer Failures

### MetalLB `LoadBalancer` Stuck in `EXTERNAL-IP <pending>`
- Check MetalLB pods & pool: `kubectl get pods -n metallb-system` and `kubectl get ipaddresspool,l2advertisement -n metallb-system`.
- Check controller/speaker logs: `kubectl logs -n metallb-system -l component=controller --tail=30`.
- Common causes: `apollo-pool` (`172.18.0.50-172.18.0.100`) exhausted, subnet mismatch with `docker network inspect kind`, or webhook race during install (reapply pool YAML). On Docker Desktop macOS/Windows, MetalLB L2 IPs are not routed from the host OS; use `kubectl port-forward`.

### Argo CD `OutOfSync`, `ComparisonError`, or Stuck `Terminating`
- **Access & inspect:** `kubectl port-forward svc/argocd-server -n argocd 8080:443 &`, then `argocd app get <app>` and `argocd app diff <app>`.
- **`ComparisonError` / `InvalidSpecError`:** Repo-server cannot render the Helm chart or Kustomize overlay (`kubectl logs -n argocd deploy/argocd-repo-server --tail=50`). Trigger a hard refresh with `argocd app get <app> --hard-refresh --grpc-web`.
- **Ownership collision adopting Helm release:** `Invalid ownership metadata` occurs when Helm objects already exist without `--replace` or prior teardown. Uninstall the Helm release before bootstrapping Argo CD.
- **Stuck `Terminating` on `Application` or `argocd` namespace:** If the controller was deleted before the `Application` finished pruning, `metadata.finalizers` (`resources-finalizer.argocd.argoproj.io`) blocks deletion forever. Remove the finalizer on the stuck `Application` with `kubectl patch application <app> -n argocd --type merge -p '{"metadata":{"finalizers":null}}'` before deleting the `argocd` namespace.

---

## 🔭 6. Observability Failures (Stage 6)

| Tool | Symptom | Root Cause | First Command / Fix |
|---|---|---|---|
| **Prometheus** | Target missing from `/targets` | `ServiceMonitor` wrong namespace, missing `app.kubernetes.io/part-of: apollo-airlines` label, or port uses numeric `8082` instead of named `http` | `kubectl get servicemonitor -n apollo-observability --show-labels`; verify `Prometheus/apollo` selectors & `config-reloader` logs |
| **Prometheus** | Target `DOWN` in `/targets` | App Pod failing readiness or wrong `path` (`/metrics`) | Check `lastError` via `curl -s localhost:19090/api/v1/targets \| jq '.data.activeTargets[] \| select(.health!="up")'` |
| **Prometheus** | `PrometheusRule` never evaluates | Missing `namespace: apollo-observability` or `part-of: apollo-airlines`, or PromQL syntax error | `promtool check rules /tmp/rules.yaml`; check `kubectl logs -n apollo-observability deploy/prometheus-operator` |
| **Alertmanager** | Alert firing in Prometheus, absent in `alert-receiver` | `group_wait`/`for` window still counting down, active silence, or wrong `alerting.alertmanagers` ref | `curl -s localhost:19090/api/v1/alertmanagers`; `curl -s localhost:19093/api/v2/alerts` and `curl -s localhost:19093/api/v2/silences` |
| **Grafana** | Panels show `No data` or datasource error | Empty time window, wrong datasource UID, or Prometheus/Loki/Tempo Pod not Ready | Click **Connections → Data sources → Save & test**; `kubectl logs -n apollo-observability deploy/grafana` |
| **Loki / Alloy** | LogQL `{app="booking"}` returns 0 lines | Alloy maps pod label `app` to Loki label **`service`**, not `app` (and JSON field is `message`, not `msg`) | Query `{namespace="apollo-airlines-apps", service="booking"}`; inspect `kubectl logs -n apollo-observability ds/alloy` |
| **Tempo / OTel** | Traces missing for a request | Missing `traceparent` propagation, `OTEL_EXPORTER_OTLP_ENDPOINT` pointing to wrong host/port (`4317`), or `10s` flush window | `kubectl logs -n apollo-observability ds/otel-collector`; check `:13133` health & `deploy/tempo` `/ready` |
| **Blackbox** | `probe_success == 0` | `HTTPRoute` deleted, `frontend` Pod down, or `https_apollo` missing `ca.crt` in `blackbox-trust` | `curl "localhost:19115/probe?target=http://frontend.apollo-airlines-ui.svc:3000/healthz&module=http_2xx&debug=true"` |

---

## 📈 7. Scaling, Redis, Load Tests & Optional Labs

| Tool | Symptom | Root Cause | First Command / Fix |
|---|---|---|---|
| **VPA** | `kubectl get vpa` has empty recommendations | VPA disabled in `dev` (`apply.sh --env dev --with-vpa` needed) or `vpa-recommender` still warming up | `kubectl get deploy,pods -n kube-system \| grep vpa`; `kubectl logs -n kube-system deploy/vpa-recommender` |
| **Redis** | `/healthz/ready` shows `"cache":"unreachable"` | `redis-0` Pod down or `REDIS_URL` misconfigured; `search` fails open to PostgreSQL | `kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli PING`; check `INFO stats` |
| **Redis** | Cache hit ratio stays `0%` (`MISS`) | `SEARCH_DATE` outside seeded 31-day window, `TTL` expired (`300s`), or memory eviction (`128Mi`) | `redis-cli SCAN 0 MATCH 'search:*'`; `redis-cli INFO memory` (`evicted_keys`) |
| **`k6`** | Process exits with code `99` | One or more `thresholds` (e.g., `p(95)` latency or `http_req_failed`) breached | Inspect stdout `http_req_duration` & `dropped_iterations`; check Pod CPU throttling and DB/Redis health |
| **CNPG** | Standby out of sync or failover slow | `Cluster` Pod pending/evicted or replication slot lag | `kubectl describe cluster booking-lab -n apollo-data-lab`; check `pg_stat_replication` |
| **Falco** | Expected security alert never fires | Rule syntax error, wrong `modern_ebpf` kernel hook, or noisy rule suppressed | `kubectl -n falco exec ds/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml`; check `:8765/metrics` |

---

## 🧰 Quick Diagnostic Command Cheat Sheet

```bash
# Find all failing pods across the entire cluster
kubectl get pods -A | grep -vE "(Running|Completed)"

# Stream logs of all pods with a specific label
kubectl logs -n apollo-airlines-apps -l app=booking --tail=50 -f

# Check recent warning events across all namespaces
kubectl get events -A --field-selector type=Warning --sort-by=.metadata.creationTimestamp

# Temporarily test network access into a private cluster service
kubectl run curl-debug --rm -it --image=curlimages/curl -- sh
```
