---
title: "The Apollo11 Kubernetes Glossary"
description: "Plain-language, technically precise definitions of every Kubernetes and cloud-native concept encountered across the Apollo11 curriculum."
sidebar_label: "Kubernetes Glossary"
---

# The Apollo11 Kubernetes Glossary

One-line definitions of the terms used across Apollo11, with the stage that introduces each.

---

### A

#### Alertmanager
A Prometheus component that deduplicates alerts by exact label fingerprint, evaluates hierarchical `route` trees (`continue: false`/`true`), applies `group_wait`/`group_interval`/`repeat_interval` timers, `inhibit_rules`, and active silences, and routes notifications to receivers (`alert-receiver` in Apollo). Supports multi-replica HA coordination via a `--cluster.listen-address` gossip mesh. Apollo runs it as a plain `Deployment` reading `ConfigMap/alertmanager-config` with no config-reloader, so a config change needs `POST /-/reload`; `amtool` ships in the image (`kubectl exec deploy/alertmanager -- amtool …`). *(Introduced in [Stage 6](./stage-6); operated in [Operate alerting](./operate/alerting.md))*

#### `allowEmptyServices` (Traefik)
Traefik Ingress provider flag, `false` by default. With `false`, an Ingress whose Service has no ready endpoints is dropped, and clients get `404`. With `true`, they get `503`. Stage 2's Traefik leaves it at the default. *(Introduced in [Stage 2](./stage-2))*

#### Alloy (Grafana Alloy)
An OpenTelemetry Collector distribution and telemetry pipeline agent running as a `DaemonSet` on every node. Collects container logs directly via the Kubernetes API (`loki.source.kubernetes` / `pods/log`)—not host-filesystem log mounts—maps Pod label `app` to `service` via `discovery.relabel`, and ships structured JSON logs to Loki. *(Introduced in [Stage 6](./stage-6))*

#### Append-only file (AOF)
Redis's write log under `/data/appendonlydir/`. Redis 7 splits it into a base snapshot (`.base.rdb`), an incremental log (`.incr.aof`) and a manifest. Stage 3 enables it with `--appendonly yes --appendfsync everysec` (up to ~1 s of writes lost on a crash). *(Introduced in [Stage 3](./stage-3))*

#### Application (Argo CD)
Argo CD object naming one source (repo, revision, path, Helm values/parameters) and one destination, plus a sync policy. Apollo has `apollo11-dev`, `-staging`, `-prod`. *(Introduced in [Stage 5](./stage-5))*

#### AppProject
Argo CD object that limits which repos an Application may read from, which cluster/namespaces it may deploy to, and which kinds it may create. Apollo's `apollo-airlines` (`stages/stage5/argocd/projects/project.yaml`) allows six tenant namespaces and denies all cluster-scoped kinds. *(Introduced in [Stage 5](./stage-5))*

#### Argo CD
A declarative GitOps continuous-delivery controller (`argocd-server`, `argocd-repo-server`, `argocd-application-controller`) that reconciles `Application` and `AppProject` resources against Git. Separates **Sync** status (`Synced` vs. `OutOfSync`) from **Health** (`Healthy` vs. `Degraded`), supports `selfHeal` drift correction and `ServerSideApply`, and renders Helm charts via `helm template` without Helm release Secrets. *(Introduced in [Stage 5](./stage-5))*

#### Arrival-rate executor (k6)
A k6 executor (`constant-arrival-rate`, `ramping-arrival-rate`) that starts iterations at a fixed rate whatever the response time (open model), so a slow server shows up as latency and `dropped_iterations` instead of fewer requests. See [Operate k6](./operate/k6.md). *(Introduced in [Stage 7](./stage-7))*

---

### B

#### Blackbox Exporter
A stateless multi-target synthetic probe exporter that runs HTTP, HTTPS (verifying TLS chains, SNI, and `Host` headers), TCP, or DNS checks on demand when Prometheus scrapes `?target=...&module=...` from `Probe` CRDs (`monitoring.coreos.com/v1`). *(Introduced in [Stage 6](./stage-6))*

#### Build context
The directory Docker packages and sends to the image builder before running a `Dockerfile` (`build: {context: ./code/booking}` in Compose). `COPY` can only read files inside it; `.dockerignore` filters it and keeps secrets and bulky folders out. *(Introduced in [Launchpad](./launchpad))*

#### Burn rate
How fast a service spends its error budget, as a multiple of the allowed rate: an error ratio of 5% against a 0.5% budget is a burn rate of 10. Apollo's `ApolloBookingErrorBudgetBurn` pages when booking burns faster than 14.4×. *(Introduced in [Stage 6](./stage-6))*

---

### C

#### Cardinality
The number of distinct label combinations of a metric, which is the number of series (or, in Loki, streams). Unbounded label values such as raw URL paths make it explode. *(Introduced in [Stage 6](./stage-6))*

#### Chart (Helm)
A directory or `.tgz` of templates, `values.yaml`, optional `values.schema.json` and `Chart.yaml`. Apollo's is `stages/stage5/helm/apollo11`. *(Introduced in [Stage 5](./stage-5))*

#### CloudNativePG (CNPG)
A Kubernetes-native PostgreSQL operator that manages primary and standby instances directly via `Cluster` CRDs (without external Pacemaker/Patroni), automating asynchronous WAL streaming, automated primary failover (`status.currentPrimary`), planned switchover (`kubectl cnpg promote`), and physical backups/restores to object stores or volume snapshots (described, not run, in the [CloudNativePG lab](./labs/cloudnativepg)). *(Introduced in [Stage 10](./stage-10))*

#### Cluster
A set of physical or virtual worker machines (nodes) that run containerized applications managed by a control plane. *(Introduced in [Ignition](./ignition))*

#### ClusterIP
The default Kubernetes Service type. Allocates an internal, virtual IP address reachable only from within the cluster. *(Introduced in [Stage 1](./stage-1), expanded in [Stage 2](./stage-2))*

#### Component (Kustomize)
A `kind: Component` kustomization that overlays opt into with `components:`; a reusable bundle of resources and patches. *(Introduced in [Stage 5](./stage-5))*

#### Compose profile
A `profiles:` tag on a Compose service that keeps it out of a plain `docker compose up`; it starts only when the profile is named (`docker compose --profile tools up -d dozzle`). Launchpad uses it for the optional `dozzle` log viewer. *(Introduced in [Launchpad](./launchpad); see [Operate Docker and Compose](./operate/docker-and-compose.md))*

#### ConfigMap
An API object used to store non-confidential configuration data in key-value pairs. Pods can consume ConfigMaps as environment variables, command-line arguments, or mounted configuration files. *(Introduced in [Stage 1](./stage-1))*

#### `conntrack`
The Linux kernel netfilter connection-tracking table used by `kube-proxy` (`iptables`/`IPVS`) to record NAT mappings (`DNAT` to Pod IPs and `SNAT`/`MASQUERADE`) so return packets route back cleanly; stale `conntrack` entries (especially for UDP/DNS or terminated endpoints) can misroute packets until flushed or expired. *(Introduced in [Stage 2](./stage-2))*

#### Container
An isolated Linux process running directly on the host operating system kernel, constrained by **namespaces** (for process and network isolation) and **cgroups** (for CPU and memory limits). *(Introduced in [Launchpad](./launchpad))*

#### Context (kubeconfig)
A named triple of **cluster + user + default namespace** in a kubeconfig file. `current-context` picks the one `kubectl` and other tools use when no `--context` is given; `kubectl config use-context` rewrites it on disk for every shell. *(Introduced in [Contexts and a second cluster](./flight-deck/contexts-and-clusters))*

#### Control Plane
The collection of master processes (`kube-apiserver`, `etcd`, `kube-scheduler`, `kube-controller-manager`) that control, schedule, and maintain desired cluster state. *(Introduced in [Ignition](./ignition))*

#### Coordinated Omission
A load-testing measurement bias in closed-loop benchmarks that pause or slow down when the server stalls, hiding queue-wait latency; avoided in `k6` by using open-loop `constant-arrival-rate` executors. *(Introduced in [Stage 7](./stage-7))*

#### Cordon
Marking a node unschedulable (`kubectl cordon`, `spec.unschedulable: true`, plus the `node.kubernetes.io/unschedulable:NoSchedule` taint). Running Pods stay; `kubectl drain` cordons first, then evicts. *(Introduced in [Stage 4](./stage-4); see [Operate drains and disruptions](./operate/drains-and-disruptions.md))*

#### CoreDNS
The internal DNS server running in the cluster that automatically resolves Service names to virtual ClusterIPs (e.g. `booking.apollo-airlines-apps.svc.cluster.local`). *(Introduced in [Stage 2](./stage-2))*

#### CRD (Custom Resource Definition)
An extension mechanism that lets developers define custom API resource types in Kubernetes beyond built-in objects like Pods and Deployments. *(Introduced in [Stage 5](./learn/delivery/crds-operators-and-finalizers) and [Stage 6](./stage-6) with ServiceMonitors; expanded in [Stage 11](./stage-11))*

#### `CronJob`
A `batch/v1` Kubernetes object that spawns finite `Job` objects on a recurring cron schedule, governed by `concurrencyPolicy` (`Allow`, `Forbid`, `Replace`), `startingDeadlineSeconds`, and history limits. *(Covered in [DaemonSets, CronJobs, and native sidecars](./learn/workloads/daemonsets-cronjobs-and-sidecars) and [Stage 3](./stage-3))*

#### CreateContainerConfigError
Waiting reason when a referenced ConfigMap/Secret/key is missing; the container never starts, so there are no logs. Diagnose with `kubectl events --for pod/<pod>`. *(Introduced in [Stage 1](./stage-1))*

#### CSI (`VolumeAttachment` & Reclaim States)
The Container Storage Interface standard decoupling storage drivers from Kubernetes. Handles volume provisioning (`CreateVolume`), block attachment to nodes via **`VolumeAttachment`** objects (`attachdetach-controller`), node staging/mounting (`NodeStageVolume` → `NodePublishVolume`), and PV reclaim lifecycle states (`Available` → `Bound` → `Released` under `Retain` vs. removal under `Delete`). *(Introduced in [Stage 3](./stage-3), expanded in [Stage 9](./stage-9))*

---

### D

#### DaemonSet
A controller that ensures a copy of a specific Pod runs on **all (or selected) worker nodes**. Used for system infrastructure like log collection (Alloy), monitoring agents (Node Exporter), and network proxies. *(Introduced in [Stage 6](./stage-6))*

#### Deployment
A declarative controller that manages the creation, scaling, and rolling updates of identical, stateless Pods via ReplicaSets. *(Introduced in [Stage 1](./stage-1))*

#### Desired State vs. Observed State
The core philosophy of Kubernetes: You declare your **desired state** in YAML (e.g. "run 3 replicas of booking"). The controller continuously monitors the **observed state** (e.g. "only 2 are running") and executes actions to align observed state with desired state (**Reconciliation**). *(Introduced in [Ignition](./ignition))*

#### Digest
The `sha256` hash of an image manifest (`image@sha256:...`); immutable, unlike a tag. See also [OCI Digests, SBOM & Cosign](#oci-digests-sbom--cosign). *(Introduced in [Launchpad](./launchpad))*

#### `dropped_iterations` (k6)
k6 counter of iterations an arrival-rate executor could not start on schedule because every VU up to `maxVUs` was busy. Non-zero means either the service was too slow for the target rate or the load generator, not only the server, fell behind; read it with `jq '(.metrics.dropped_iterations.count // 0)'` on a summary export. *(Introduced in [Stage 7](./stage-7); see [Operate k6](./operate/k6.md))*

#### Dry run (client vs. server)
`--dry-run=client` renders and checks a request locally without contacting the API server; `--dry-run=server` sends it through validation, defaulting and admission and then discards it. `kubectl diff` uses a server-side dry run to show what `apply` would change. *(Introduced in [kubectl: zero to hero](./flight-deck/kubectl-zero-to-hero))*

---

### E

#### `emptyDir`
An ephemeral volume created when a Pod is assigned to a node and deleted when the Pod terminates. Useful for scratch space and temporary buffers, but unsuitable for database persistence. *(Introduced in [Stage 1](./stage-1))*

#### Endpoints & EndpointSlice
Kubernetes objects dynamically generated by the EndpointSlice controller that track the IP addresses and ports of Pods matching a Service's label selector. Each endpoint carries `conditions.ready`; not-ready Pods stay listed with `ready: false` (legacy `Endpoints`, deprecated in 1.33, lists them under `notReadyAddresses`), and `kube-proxy` routes only to `ready=true` addresses. `kubectl get endpointslice -l kubernetes.io/service-name=<svc>` shows them (`<unset>` = no Pod matches). *(Introduced in [Stage 2](./stage-2))*

#### Envoy Gateway
An open-source Gateway API implementation powered by the Envoy proxy. In the
verified Apollo11 local path, it is the canonical Layer 7 routing edge; that
does not alone make the local cluster production-ready. *(Introduced in [Stage 2](./stage-2))*

#### Envoy `xDS` & SNI
- **`xDS`:** Envoy's gRPC discovery protocol family (`LDS` listeners, `RDS` routes, `CDS` clusters, `EDS` endpoints) streamed dynamically into Envoy's memory so route and EndpointSlice changes take effect without restarting proxy Pods.
- **SNI (Server Name Indication):** The unencrypted TLS `ClientHello` hostname extension inspected before HTTP decryption so Envoy selects the matching certificate and listener. *(Introduced in [Stage 2](./stage-2))*

#### EnvoyProxy (CRD)
An Envoy Gateway custom resource that configures the data plane a `Gateway` gets (Service type, replicas, logging). Apollo's `envoyproxy-lb-config` sets `envoyService.type: LoadBalancer` so MetalLB assigns an IP; a `Gateway` points at it through `spec.infrastructure.parametersRef`. *(Introduced in [Stage 2](./stage-2); see [Operate the edge: Ingress and Gateway](./operate/ingress-and-gateway.md))*

#### Ephemeral container
A temporary container added to a running Pod with `kubectl debug` (for example `--image=busybox:1.36.1 --target=<container>`) to troubleshoot images that lack a shell or tools. Under the `restricted` Pod Security level it also needs a non-root UID, and it cannot be removed until the Pod is replaced. *(Introduced in [Stage 1](./stage-1); see [kubectl: zero to hero](./flight-deck/kubectl-zero-to-hero))*

#### Error budget
The share of requests an SLO allows to fail over its window: Apollo's 99.5% booking SLO leaves a 0.5% budget over 28 days. Only `5xx` responses spend it; `4xx` are correct answers to bad input. *(Introduced in [Stage 6](./stage-6))*

#### `etcd`
The consistent, distributed key-value store used as Kubernetes' backing database for all cluster state and metadata. *(Introduced in [Ignition](./ignition))*

#### `etcdctl` / `etcdutl`
CLI utilities used to inspect `etcd` member health (`etcdctl endpoint health`), take consistent cluster state snapshots (`etcdctl snapshot save`), and verify or restore snapshots offline (`etcdutl snapshot status` / `restore`). *(Covered in [Operate: Control plane, etcd, and upgrades](./operate/control-plane-and-upgrades))*

#### Eviction API
An API endpoint used by administrators or controllers (`kubectl drain`, Karpenter) to voluntarily terminate Pods in an orderly fashion while respecting `PodDisruptionBudgets`. *(Introduced in [Stage 4](./stage-4))*

#### Exec form / shell form
`CMD ["bin"]` (exec form) runs the binary as PID 1, so it receives `SIGTERM`; `CMD bin` (shell form) runs `/bin/sh -c bin`. *(Introduced in [Launchpad](./launchpad))*

#### Exemplars
Optional trace-ID references attached directly to Prometheus Histogram samples so dashboards can jump from a metric bucket spike straight to a sample trace. Not wired in Stage 6 (Apollo joins metrics, traces, and logs via `trace_id` in Loki JSON logs instead). *(Discussed in [Stage 6](./stage-6))*

#### ExternalSecret / SecretStore (ESO)
External Secrets Operator objects: a `SecretStore`/`ClusterSecretStore` says how to reach a secret backend (for example Vault); an `ExternalSecret` says which keys to copy into a Kubernetes Secret and how often. See [Operate Secrets, Vault and ESO](./operate/secrets-vault-eso.md). *(Planned in [Stage 8](./stage-8))*

#### `extraPortMappings`
A kind config field that forwards host ports into a node container when the cluster is **created** (Apollo: 30080–30084 and 30443; the API server's 6443 is set separately by `apiServerPort`). Changing it means recreating the cluster, and another cluster or process on the same host port makes `kind create` fail with `port is already allocated`. *(Introduced in [Ignition](./ignition); see [Operate kind clusters](./operate/kind-operations.md))*

---

### F

#### Falco (`modern_ebpf`)
A cloud-native runtime security `DaemonSet` that reads Linux kernel syscall tracepoints via eBPF ring buffers (`modern_ebpf`, requiring no kernel module) to emit alerts on unexpected file writes, shell spawns, or privilege escalations—detecting actions asynchronously without blocking syscalls. *(Introduced in [Stage 10](./stage-10))*

#### Finalizer
A string entry in `metadata.finalizers` that pauses deletion after `metadata.deletionTimestamp` is set until the owning controller finishes external or cross-namespace cleanup and removes the finalizer; if the controller is deleted first, objects and namespaces stall in `Terminating`. *(Covered in [CRDs, operators, and finalizers](./learn/delivery/crds-operators-and-finalizers))*

---

### G

#### Gateway API
The modern official Kubernetes networking standard that replaces the legacy Ingress API. Separates routing into `GatewayClass` (infrastructure implementation), `Gateway` (listener configuration), `HTTPRoute` (routing rules), and `ReferenceGrant` (cross-namespace security). *(Introduced in [Stage 2](./stage-2))*

#### GatewayClass
A cluster-scoped Gateway API resource naming the controller that implements Gateways of that class. Apollo's `eg` class points at `gateway.envoyproxy.io/gatewayclass-controller`. *(Introduced in [Stage 2](./stage-2))*

#### GHCR (GitHub Container Registry)
`ghcr.io`, where Apollo's CI publishes `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>`. *(Introduced in [Stage 5](./stage-5))*

#### GitHub Actions workflow
A YAML file under `.github/workflows/` with triggers (`on:`), jobs (fresh runner each), steps and optional matrices; Apollo's is `main.yml`. *(Introduced in [Stage 5](./stage-5))*

#### GitOps
An operational pattern where Git repositories serve as the single source of truth for declared infrastructure and application configuration, automated by tools like Argo CD. *(Introduced in [Stage 5](./stage-5))*

#### Grafana
Query and visualization front end; stores dashboards and datasources, but no telemetry itself (it queries Prometheus, Loki and Tempo). *(Introduced in [Stage 6](./stage-6))*

#### Grafana provisioning
Loading datasources and dashboards into Grafana from files at startup instead of creating them in the UI. Apollo mounts them from ConfigMaps; Grafana refuses to save UI edits over a provisioned dashboard, and a "Save as" copy lives only in the cluster's PVC, not in Git. *(Introduced in [Stage 6](./stage-6); see [Operate Grafana](./operate/grafana.md))*

#### Guaranteed QoS
The highest Quality of Service class in Kubernetes, achieved when a container sets **`requests == limits`** for both CPU and memory. Guaranteed Pods are given the highest eviction resistance under node memory starvation. *(Introduced in [Stage 4](./stage-4))*

---

### H

#### Hard refresh (Argo CD)
`argocd app get <app> --hard-refresh`: re-check Git **and** discard the repo-server's cached render. A plain refresh re-checks Git and re-compares. Neither changes the cluster; only a sync does. *(See [Operate Argo CD](./operate/argocd.md))*

#### Headlamp
A Kubernetes web/desktop UI (a Kubernetes SIG UI project) that renders cluster objects, a relationship Map, logs, exec and port-forward over the same API as `kubectl`. The desktop app uses your kubeconfig; the in-cluster Helm install signs in with a ServiceAccount token and by default binds `cluster-admin`. *(Introduced in [Headlamp](./flight-deck/headlamp))*

#### Headless Service
A Service with `clusterIP: None`. Instead of returning a single load-balanced virtual IP, CoreDNS returns direct DNS A-records for backing Pods. Required by StatefulSets for predictable per-pod network identity. *(Introduced in [Stage 3](./stage-3))*

#### Helm
The package manager for Kubernetes. Packages Go templates into versioned **Charts**, validates inputs with `values.schema.json`, stores release revision history in cluster Secrets (`sh.helm.release.v1.*`), and supports dry rendering (`helm template`), gated upgrades (`--wait`, `--rollback-on-failure`; `--atomic` in Helm 3), `helm rollback`, and `helm test` smoke hooks. Helm 4 applies with server-side apply, so manual changes to chart-managed fields surface as field-manager conflicts. *(Introduced in [Stage 5](./stage-5); see [Operate Helm](./operate/helm.md))*

#### Horizontal Pod Autoscaler (HPA)
A controller that automatically scales the replica count of a Deployment based on observed CPU utilization, memory, or custom metrics. Custom metrics need an adapter serving `custom.metrics.k8s.io`, which Apollo does not install; `search-hpa` scales on CPU. See [Operate HPA and VPA](./operate/hpa-and-vpa.md). *(Introduced in [Stage 7](./stage-7))*

#### HPA stabilization window and tolerance
`behavior.scaleDown.stabilizationWindowSeconds` makes the HPA use the highest recommendation seen in the window (300 s on `search-hpa`), so brief dips don't remove Pods. The tolerance (default 10%, cluster flag `--horizontal-pod-autoscaler-tolerance`) skips changes while current/target is within 0.9–1.1. *(Introduced in [Stage 7](./stage-7))*

#### HTTPRoute
A Gateway API resource that specifies routing rules (hostnames, path prefixes, headers) and forwards traffic to backend Kubernetes Services. *(Introduced in [Stage 2](./stage-2))*

---

### I

#### Ingress
A legacy Kubernetes API object that manages external HTTP/HTTPS access to cluster services, typically using host and path-based routing rules. *(Introduced in [Stage 2](./stage-2))*

#### IPAddressPool / L2Advertisement
MetalLB custom resources. An `IPAddressPool` lists the addresses MetalLB may assign to `type: LoadBalancer` Services (Apollo: `172.18.0.50-172.18.0.100`); an `L2Advertisement` tells the speakers to announce those addresses with ARP/NDP. *(Introduced in [Stage 2](./stage-2))*

#### IRSA vs EKS Pod Identity
Two supported ways to give a Pod's ServiceAccount AWS IAM credentials on EKS: IRSA (OIDC-federated role trust) and EKS Pod Identity (agent plus `PodIdentityAssociation`). Pod Identity does not make IRSA legacy, and IRSA is required on Fargate. See [Operate EKS basics](./operate/eks-basics.md). *(Planned in [Stage 9](./stage-9))*

---

### J

#### Job
A controller that runs a finite task to completion (e.g. database schema migrations or batch reports) and terminates, contrasting with Deployments which run indefinitely. Retries failed Pods up to `backoffLimit` (default 6) then marks itself `Failed`; `restartPolicy: Never` keeps each failed Pod for `kubectl logs`. Its Pod template is immutable: re-run with `kubectl replace --force -f`. *(Introduced in [Stage 1](./stage-1))*

#### JSONPath
The template language of `kubectl get -o jsonpath=…` for extracting fields: `.items[*]` iterates, `{range …}{end}` loops, `[?(@.type=="Ready")]` filters. *(Introduced in [kubectl: zero to hero](./flight-deck/kubectl-zero-to-hero))*

---

### K

#### k6 threshold
A pass/fail rule on a k6 metric (for example `http_req_duration: ['p(95)<300']`); a breached threshold makes `k6 run` exit with code `99`. See [Operate k6](./operate/k6.md). *(Introduced in [Stage 7](./stage-7))*

#### k9s
A terminal UI for Kubernetes that watches the API with the same kubeconfig and RBAC as `kubectl`, with keyboard navigation (`:pods`, `/` filter, `d` describe, `l` logs, `Shift-J` owner). `--readonly` (or `k9s.readOnly: true`) hides mutating keys in the UI only; it is not RBAC. *(Introduced in [k9s](./flight-deck/k9s))*

#### kind (Kubernetes in Docker)
A tool for running local multi-node Kubernetes clusters where each cluster node is simulated by a Docker container. Each node has its own containerd image store, so locally built images must be copied in with `kind load docker-image <img> --name apollo11`; clusters are not upgraded in place (delete and recreate with another node image). *(Introduced in [Ignition](./ignition); see [Operate kind clusters](./operate/kind-operations.md))*

#### kubeconfig
The client configuration file (default `~/.kube/config`, or the files listed in `KUBECONFIG`) holding `clusters` (API server URL and CA), `users` (certificates, tokens or exec plugins), `contexts`, and `current-context`. *(Introduced in [Contexts and a second cluster](./flight-deck/contexts-and-clusters))*

#### kubectl
The Kubernetes command-line client. It turns commands into HTTPS requests to `kube-apiserver` using the current kubeconfig context; it does not wait for controllers unless asked (`rollout status`, `wait`). `apply` performs a three-way merge using the `kubectl.kubernetes.io/last-applied-configuration` annotation, or server-side apply with `--server-side`. *(Introduced in [Ignition](./ignition); taught in [kubectl: zero to hero](./flight-deck/kubectl-zero-to-hero))*

#### kubelet
The primary agent that runs on every node in the cluster. It receives Pod specifications from the API server, ensures containers are running via the container runtime, executes health probes, and restarts failed processes. *(Introduced in [Ignition](./ignition))*

#### kube-prometheus-stack
The common community Helm chart bundling the Prometheus Operator, an `Alertmanager` custom resource, node-exporter, kube-state-metrics, default dashboards and rules (including an always-firing `Watchdog` alert). Apollo does **not** use it: Stage 6 ships its own smaller stack, applying the Operator from a raw bundle and running Alertmanager as a plain Deployment, so node and Pod resource metrics are absent. *(Introduced in [Stage 6](./stage-6); compared in [Operate Prometheus](./operate/prometheus.md#this-stack-compared-with-kube-prometheus-stack-and-cluster-metrics))*

#### kube-proxy
A network daemon running on each node that configures host packet filtering rules (`iptables` or `IPVS`) to implement virtual Service routing. *(Introduced in [Ignition](./ignition))*

#### Kustomize
A template-free declarative configuration tool built into `kubectl` (`kubectl apply -k`). Composes shared `base` manifests with environment overlays via strategic merge patches, JSON 6902 patches, `images`/`replicas` transformers, and content-hashed `configMapGenerator`/`secretGenerator` names that automatically trigger Pod rollouts on config edits. `kubectl apply -k` never prunes objects removed from an overlay. *(Introduced in [Stage 5](./stage-5); see [Operate Kustomize](./operate/kustomize.md))*

#### Kustomize component
A `kind: Component` kustomization that packages an optional feature (resources and patches) which several overlays opt into with `components:`. *(Introduced in [Stage 5](./stage-5))*

---

### L

#### L2Advertisement
MetalLB object that tells the speaker Pods to answer ARP/NDP for the IPs of the listed `IPAddressPool`s. Without it, Services still get an `EXTERNAL-IP` but nothing on the network can reach it. Apollo's is `apollo-l2` in `metallb-system`. *(Introduced in [Stage 2](./stage-2))*

#### Labels and Selectors
Key-value pairs attached to objects (`labels`) and queried by controllers and Services (`selectors`) to establish dynamic ownership and routing contracts. *(Introduced in [Stage 1](./stage-1))*

#### Liveness Probe
A health check probe run periodically by the kubelet. If it fails, the kubelet **kills and restarts the container**. *(Introduced in [Stage 4](./stage-4))*

#### LoadBalancer Service
A Service type that requests an external load-balancer address. A controller
must fulfil that request: Apollo11's local kind path uses MetalLB, while cloud
behaviour depends on the installed provider integration. *(Introduced in [Stage 2](./stage-2))*

#### LogQL
Loki's query language: a stream selector (`{namespace="apollo-airlines-apps", service="booking"}`), then line filters (`|=`, `!=`, `|~`), parsers (`| json`), label filters (`| level="ERROR"`) and formatting (`| line_format`). Wrapping a log query in `count_over_time`/`rate` gives a metric. *(Introduced in [Stage 6](./stage-6); practice in [Operate OTel, Loki and Tempo](./operate/otel-loki-tempo.md#task-3-logql-workout))*

#### Loki (LogQL & Label Cardinality)
A horizontally scalable log aggregation store that indexes only low-cardinality stream labels (`namespace`, `service`, `pod`) while compressing log chunks and parsing JSON fields (`{namespace="apollo-airlines-apps"} | json | trace_id="..."`) at query time with **LogQL**. High-cardinality fields like `trace_id` or `request_id` stay in the JSON body to avoid index explosion. *(Introduced in [Stage 6](./stage-6))*

---

### M

#### MetalLB
A bare-metal load-balancer implementation for `type: LoadBalancer` Services that splits IP allocation (`controller` managing `IPAddressPool` ranges) from network advertisement (`speaker` DaemonSet). Supports **L2 mode** (single-leader ARP/NDP failover; non-routable from macOS/Windows Docker Desktop hosts) and **BGP mode** (multi-node ECMP peering). *(Introduced in [Stage 2](./stage-2))*

#### metrics-server
Cluster add-on that scrapes CPU/memory from each kubelet and serves them as the `metrics.k8s.io` API used by `kubectl top` and resource-based HPAs. It keeps no history. *(Introduced in [Stage 7](./stage-7))*

#### Multi-stage build
Several `FROM` stages in one Dockerfile; only the last stage ships, so compilers and build caches stay out of the final image. *(Introduced in [Launchpad](./launchpad))*

---

### N

#### Named volume (Docker)
Storage managed by Docker and mounted into a container by name (Launchpad's three Postgres databases each use one). It survives `docker compose down` and container rebuilds, but not `docker compose down -v` or `docker volume rm`; it is not a backup. *(Introduced in [Launchpad](./launchpad))*

#### Namespace
A virtual cluster mechanism used to organize, group, and isolate resources, quotas, and access control policies within a single physical cluster. *(Introduced in [Stage 1](./stage-1))*

#### Native sidecar
An init container with `restartPolicy: Always`. It starts before the app containers and stops after they finish, including in Jobs. *(Planned in [Stage 8](./stage-8))*

#### `ndots:5`
The default Kubernetes `/etc/resolv.conf` setting (`options ndots:5`) that causes Pod DNS resolvers to append every `search` domain (`<ns>.svc.cluster.local`, `svc.cluster.local`, `cluster.local`) before querying external hostnames with fewer than five dots—multiplying DNS lookups unless external FQDNs end with a trailing dot or override `dnsConfig`. *(Introduced in [Stage 2](./stage-2))*

#### NetworkPolicy
An API specification that acts as an in-cluster firewall, controlling ingress and egress network traffic between Pods based on label selectors and CIDRs. Requires a policy-enforcing network plugin: kind v0.24.0+ ships kindnet with NetworkPolicy support, older kind releases ignore policies (check `kind version`). The course does not rely on kind's built-in support; Stage 8 installs Calico. See [NetworkPolicy on kind](./learn/networking/pod-network-and-cni.md#networkpolicy-on-kind). *(Planned in [Stage 8](./stage-8))*

#### Node image (`kindest/node`)
The container image each kind node runs; its tag is the Kubernetes version (`kindest/node:v1.37.0`). Set per node with `image:` in the kind config or `kind create cluster --image`; otherwise kind uses the default compiled into the installed kind release. Check with `docker inspect apollo11-control-plane --format '{{.Config.Image}}'`. *(Introduced in [Ignition](./ignition); see [Operate kind clusters](./operate/kind-operations.md))*

#### NodePort
A Service type that exposes an application on a high port (`30000–32767`) across every node in the cluster. *(Introduced in [Stage 1](./stage-1), expanded in [Stage 2](./stage-2))*

---

### O

#### OCI Digests, SBOM & Cosign
Supply-chain integrity primitives for container images:
- **OCI digest (`@sha256:...`):** Content-addressed immutable pin of exact manifest and layer bytes, unlike mutable tags such as `:latest`.
- **SBOM (Software Bill of Materials):** Machine-readable SPDX or CycloneDX inventory of all OS and language packages inside an image.
- **Cosign:** Cryptographic signing and verification tool for OCI image digests at build and admission time. *(Introduced in [Stage 5](./stage-5), enforcement planned in [Stage 8](./stage-8))*

#### OOMKilled (Exit Code 137)
An event where the Linux kernel Out-Of-Memory killer abruptly terminates a container process because its physical memory usage exceeded its declared `resources.limits.memory`. *(Introduced in [Stage 4](./stage-4))*

#### OpenTelemetry (OTel)
A vendor-neutral observability framework providing standardized APIs, SDKs (`BatchSpanProcessor`, `TraceContext` propagation), OTLP gRPC (`:4317`)/HTTP (`:4318`) transport, and the **OTel Collector** pipeline (receivers → `memory_limiter`/`batch` processors → exporters; in Apollo a DaemonSet behind a ClusterIP Service, so a Pod's spans reach any Collector Pod) decoupling instrumented Pods from backends such as Tempo. *(Introduced in [Stage 6](./stage-6); see [Operate OTel, Loki and Tempo](./operate/otel-loki-tempo.md))*

#### ownerReferences & garbage collection
Metadata linking an object to the object that manages it (Pod → ReplicaSet → Deployment). Deleting an owner cascades to its dependents; a Pod whose labels no longer match its ReplicaSet's selector is released (orphaned) and replaced. *(Introduced in [Stage 1](./stage-1))*

#### OTLP
OpenTelemetry's wire protocol for traces, metrics and logs (gRPC on `4317`, HTTP on `4318`). *(Introduced in [Stage 6](./stage-6))*

#### Overlay / base / patch (Kustomize)
A base is plain YAML; an overlay references it and changes it with transformers (`images`, `replicas`, `labels`) and patches (strategic-merge or JSON 6902). *(Introduced in [Stage 5](./stage-5))*

---

### P

#### PersistentVolume (PV) & PersistentVolumeClaim (PVC)
- **PVC**: An application's claim/request for persistent storage.
- **PV**: A piece of storage in the cluster provisioned statically by an admin or dynamically by a StorageClass. *(Introduced in [Stage 3](./stage-3))*

#### persistentVolumeClaimRetentionPolicy
StatefulSet field (`whenDeleted`, `whenScaled`; both default `Retain`) that decides whether deleting or scaling down a StatefulSet deletes its PVCs. Separate from a PV's reclaim policy. *(Introduced in [Stage 3](./stage-3); see [Operate PostgreSQL, Redis and PVCs](./operate/postgres-and-pvcs.md))*

#### Pod
The atomic scheduling unit in Kubernetes consisting of one or more co-located containers sharing a network namespace, IP, and storage volumes. *(Introduced in [Ignition](./ignition))*

#### PodDisruptionBudget (PDB)
A policy that limits the number of replicas of a workload that can be simultaneously unavailable during voluntary disruptions (e.g. node drains or cluster upgrades). *(Introduced in [Stage 4](./stage-4))*

#### Pod Security Admission (PSA)
Built-in admission check, configured per namespace with `pod-security.kubernetes.io/{enforce,warn,audit}` labels at levels `privileged`, `baseline` or `restricted`. It only checks Pods at admission; running Pods are not evicted. See [Operate RBAC and PSA](./operate/rbac-and-psa.md). *(Planned in [Stage 8](./stage-8))*

#### Port-forward
`kubectl port-forward` tunnels a local port through `kube-apiserver` and the kubelet to **one** Pod (for `svc/…`, one Ready endpoint chosen once). It bypasses kube-proxy load balancing and stops if that Pod goes away. *(Introduced in [Ignition](./ignition))*

#### Preemption
`kube-scheduler` deleting lower-priority Pods so a pending higher-priority Pod fits on a node. Recorded as `Preempted` events; disabled per class with `preemptionPolicy: Never`; respects PodDisruptionBudgets only on a best-effort basis. *(Introduced in [Stage 4](./stage-4))*

#### `preStop` Hook
A lifecycle command executed by the kubelet inside a container before sending
the `SIGTERM` termination signal. Apollo11 uses a short delay to give endpoint
and proxy updates time to propagate; it reduces rather than guarantees the
elimination of traffic races. *(Introduced in [Stage 4](./stage-4))*

#### PriorityClass
A cluster-scoped object that defines numerical scheduling priorities. High-priority pods can preempt (evict) lower-priority pods when a node runs out of resources. *(Introduced in [Stage 4](./stage-4))*

#### Prometheus (TSDB, Summary vs. Histogram, Relabeling)
A pull-based time-series monitoring engine storing `(metric_name, labels)` series in a local WAL + block **TSDB**. Scrapes Counters, Gauges, **Histograms** (cumulative `le` buckets that sum cleanly across replicas for server-side `histogram_quantile()`), and **Summaries** (client-side quantiles that cannot be aggregated across Pods), applying two-stage **relabeling** (`relabel_configs` pre-scrape, `metric_relabel_configs` post-scrape). *(Introduced in [Stage 6](./stage-6))*

#### Prometheus Operator
Controller that turns `Prometheus`, `ServiceMonitor`, `PodMonitor`, `Probe` and `PrometheusRule` resources into Prometheus configuration. *(Introduced in [Stage 6](./stage-6))*

#### PrometheusRule
Prometheus Operator CRD holding groups of recording and alerting rules. *(Introduced in [Stage 6](./stage-6))*

#### PromQL
Prometheus's query language: instant and range vectors, functions such as `rate` and `histogram_quantile`, and aggregation (`sum by (service)`). *(Introduced in [Stage 6](./stage-6))*

#### Prune (Argo CD)
Deleting live objects that are no longer in the rendered Git source (`syncPolicy.automated.prune: true`). *(Introduced in [Stage 5](./stage-5))*

---

### R

#### Readiness Probe
A health check probe run periodically by the kubelet. If it fails, Kubernetes **removes the Pod from Service endpoints**, stopping traffic without killing the process. *(Introduced in [Launchpad](./launchpad) conceptually, Kubernetes in [Stage 4](./stage-4))*

#### Reclaim policy (persistentVolumeReclaimPolicy)
What happens to a PV and its backing storage when its PVC is deleted: `Delete` (default for dynamic classes such as kind `standard`) removes them; `Retain` keeps the PV as `Released` for manual recovery. *(Introduced in [Stage 3](./stage-3))*

#### Recording rule
A Prometheus rule that evaluates a PromQL expression on a schedule and stores the result as a new series (`apollo:booking_error_ratio:5m`), so dashboards and alerts read one cheap series instead of recomputing the query. *(Introduced in [Stage 6](./stage-6); see [Operate Prometheus](./operate/prometheus.md))*

#### Redis (Eviction Policies, RDB vs. AOF)
An in-memory key-value store backing Apollo's async notification queue and `search` cache-aside (`300s` TTL). Persists state via **RDB** (periodic snapshots) and **AOF** (append-only command log, `--appendfsync everysec` in Stage 3); under `maxmemory`, eviction policies (`allkeys-lru` vs. `volatile-lru` vs. `noeviction`) determine whether un-TTLed queue keys can be evicted. *(Persistence in [Stage 3](./stage-3), cache-aside in [Stage 7](./stage-7))*

#### ReferenceGrant
A Gateway API security resource in a target namespace that explicitly authorizes routes from another namespace to bind to its Services. *(Introduced in [Stage 2](./stage-2))*

#### Release / revision (Helm)
One installed copy of a chart (`apollo11` in `apollo-airlines-apps`). Each install, upgrade or rollback adds a numbered **revision** stored as a Secret `sh.helm.release.v1.<release>.v<N>` with a status: `deployed`, `superseded`, `failed`, or `pending-install`/`pending-upgrade`/`pending-rollback` (a command that never finished, which blocks further upgrades). *(Introduced in [Stage 5](./stage-5))*

#### ReplicaSet
A controller that maintains a stable number of identical running Pods matching a label selector at all times. *(Introduced in [Stage 1](./stage-1))*

#### RespectIgnoreDifferences
Argo CD sync option that keeps fields listed in `ignoreDifferences` out of the apply as well as the diff. Used in Stage 7 so self-heal does not fight the `search` HPA. *(See [Operate Argo CD](./operate/argocd.md#pausing-self-heal-and-keeping-intentional-drift-ignoredifferences))*

#### Response flags (Envoy)
Short codes in Envoy's access log explaining why a response was produced: `NR` no route matched, `UH` no healthy upstream, `UF` upstream connection failure. Envoy Gateway logs them as `response_flags` in JSON on the proxy's stdout; read them before changing routes. *(Introduced in [Stage 2](./stage-2); see [Operate the edge: Ingress and Gateway](./operate/ingress-and-gateway.md#task-8-read-envoys-own-evidence-access-log-admin-config_dump-clusters))*

#### Restart policy (Compose `restart:`)
Tells the Docker daemon whether to restart a container whose process **exits** (`restart: always` in Launchpad). It ignores stops you asked for (`docker kill`, `docker stop`, `docker compose stop`) and does nothing for a container that is running but `unhealthy`. Not the same as a Pod's `restartPolicy`, which the kubelet applies. *(Introduced in [Launchpad](./launchpad))*

#### Rolling Update
A Deployment strategy that incrementally replaces old Pod instances with new
Pod instances, subject to `maxSurge`, `maxUnavailable`, readiness, and available
capacity. It can reduce disruption but is not an unconditional no-downtime
guarantee. *(Introduced in [Stage 1](./stage-1))*

#### Rollout & revision
Each change to a Deployment's `spec.template` creates a new ReplicaSet with an incrementing `deployment.kubernetes.io/revision`. `kubectl rollout history` lists revisions (`--revision=N` shows one), `rollout undo [--to-revision=N]` returns to an earlier template, and up to `revisionHistoryLimit` (default 10) old ReplicaSets are kept. *(Introduced in [Stage 1](./stage-1); see [kubectl from a blank terminal](./operate/kubectl-from-blank.md))*

#### RPO / RTO
Recovery point objective (how much data a restore can lose, for example everything since the last `pg-backup` dump) and recovery time objective (how long recovery takes). *(Introduced in [Stage 3](./learn/storage/recovery-boundaries.md))*

---

### S

#### Secret
A Kubernetes API object designed to store sensitive data (passwords, tokens, keys). Base64-encoded by default. *(Introduced in [Stage 1](./stage-1))*

#### Self-heal (Argo CD)
Re-applying Git when live objects drift (`selfHeal: true`); triggered by watching live objects, not by the 3-minute Git poll. *(Introduced in [Stage 5](./stage-5))*

#### Server-side apply
`kubectl apply --server-side`: `kube-apiserver` merges the change and records which **field manager** owns each field in `metadata.managedFields`; a different manager changing an owned field is reported as a conflict instead of a silent overwrite. Argo CD uses it from Stage 5 and Helm 4 installs this way by default, so a manual `kubectl` change to a chart-managed field surfaces as a conflict on the next upgrade. *(Introduced in [kubectl from a blank terminal](./operate/kubectl-from-blank.md); Helm in [Stage 5](./stage-5))*

#### Service
An abstract API object that defines a logical set of Pods and a policy by which to access them (via a stable virtual IP and DNS name). *(Introduced in [Stage 1](./stage-1))*

#### ServiceAccount
An identity attached to a Pod providing authentication credentials for interacting with the Kubernetes API server. Token automount can be disabled for least-privilege security. *(Introduced in [Stage 1](./stage-1))*

#### ServiceMonitor
A Custom Resource Definition (CRD) installed by the Prometheus Operator that declaratively specifies how groups of Kubernetes Services should be discovered and scraped by Prometheus. *(Introduced in [Stage 6](./stage-6))*

#### Silence and Inhibition (Alertmanager)
A **silence** is a time-boxed manual mute matching alert labels; an **inhibition** is a config rule that mutes symptom alerts while a cause alert fires. *(Introduced in [Stage 6](./stage-6))*

#### SLI / SLO / error budget / burn rate
An SLI measures service health (Apollo: booking request success ratio); an SLO is its target (99.5%); the error budget is what the SLO allows to fail (0.005); burn rate is how fast that budget is being spent (Apollo pages at 14.4×, which exhausts a 30-day budget in about 2 days). *(Introduced in [Stage 6](./stage-6))*

#### Span
One timed operation in a trace, with trace and parent IDs, attributes, events and status. *(Introduced in [Stage 6](./stage-6))*

#### Startup Probe
A probe that checks whether an application has finished its initial boot process. Suspends liveness and readiness checks until it passes. *(Introduced in [Stage 4](./stage-4))*

#### StatefulSet
A controller designed for stateful applications (databases, clustered stores) requiring stable unique network identities (`app-0`), ordered deployments, and persistent dedicated storage. *(Introduced in [Stage 3](./stage-3))*

#### StorageClass
A Kubernetes object describing the provisioner, parameters, and volume binding mode (`WaitForFirstConsumer`) used to dynamically create PersistentVolumes. *(Introduced in [Stage 3](./stage-3))*

#### Sync status vs health status (Argo CD)
Sync = does live equal Git (`Synced`/`OutOfSync`); Health = is it working (`Healthy`, `Progressing`, `Degraded`, `Suspended`, `Missing`). *(Introduced in [Stage 5](./stage-5))*

#### Sync wave / sync hook (Argo CD)
Argo CD annotations that order a sync: `argocd.argoproj.io/sync-wave` orders objects inside a phase; `argocd.argoproj.io/hook: PreSync|Sync|PostSync|SyncFail` runs Jobs at a phase. Helm `pre-*`/`post-*` hooks are mapped onto these, while Helm `test` hooks are ignored under Argo CD. *(Introduced in [Stage 5](./stage-5); see [GitOps and ownership](./learn/delivery/gitops-and-ownership))*

---

### T

#### Taints and Tolerations
- **Taint:** A node attribute that repels Pods (`NoSchedule`, `PreferNoSchedule`, `NoExecute`).
- **Toleration:** A Pod attribute that permits the Pod to schedule onto a matching tainted node. *(Introduced in [Stage 4](./stage-4), exercised live in [Stage 7](./stage-7))*

#### Template variable (Grafana)
A dashboard-level value the viewer picks from a drop-down (for example `service`, filled by `label_values(http_requests_total, service)`); panel queries reference it as `$service`, so one dashboard serves every service. *(See [Operate Grafana](./operate/grafana.md))*

#### Tempo (Grafana Tempo)
A distributed tracing backend storing traces by `trace_id` in object or local storage without requiring full-text tag indexes. Buffers incoming spans across `trace_idle_period` in its distributor/ingester before compacting blocks, supports **TraceQL**, and links spans back to Loki via Grafana `tracesToLogsV2`. *(Introduced in [Stage 6](./stage-6))*

#### Topology Spread Constraints
A Pod specification field (`topologySpreadConstraints`) that directs the scheduler to distribute replicas evenly across failure domains (nodes, availability zones). *(Introduced in [Stage 4](./stage-4))*

#### TraceQL
Tempo's query language. `{ ... }` selects spans by scoped attributes (`resource.service.name`, `span.http.route`) and intrinsics (`name`, `status`, `kind`, `duration`). `>>`/`>` match descendants/children, and `| count()` aggregates per trace. *(Introduced in [Stage 6](./stage-6); practice in [Operate OTel, Loki and Tempo](./operate/otel-loki-tempo.md#task-4-traceql-workout))*

---

### U

#### Unhealthy Pod eviction policy
`PodDisruptionBudget.spec.unhealthyPodEvictionPolicy`. `IfHealthyBudget` (default) counts not-Ready Pods against the budget; `AlwaysAllow` lets drains evict them, so a crash-looping replica cannot wedge node maintenance. *(Introduced in [Stage 4](./stage-4); see [Operate drains and disruptions](./operate/drains-and-disruptions.md#rewrite-booking-pdb-with-maxunavailable-and-unhealthypodevictionpolicy))*

---

### V

#### Velero BackupStorageLocation / file-system backup
A `BackupStorageLocation` tells Velero where to write backups (an object-store bucket). File-system backup (Kopia) copies volume contents from inside the node instead of taking CSI snapshots. See [Operate Velero](./operate/velero-backup-restore.md). *(Planned in [Stage 9](./stage-9))*

#### Vertical Pod Autoscaler (VPA)
A controller split into `recommender`, `updater`, and `admission-controller` that analyzes Pod CPU/memory history and recommends or applies updated requests/limits (`updateMode: Off` vs. `Auto`/`Recreate`/`Initial`). Apollo runs `search-vpa` in **`Off` mode** outside dev so advisory recommendations never fight `search-hpa`'s CPU scaling loop. See [Operate HPA and VPA](./operate/hpa-and-vpa.md). *(Introduced in [Stage 7](./stage-7))*

#### `ValidatingAdmissionPolicy`
A built-in Kubernetes admission control resource (GA in 1.30) that evaluates **CEL** expressions directly inside `kube-apiserver` to enforce guardrails—such as requiring CPU/memory `requests`—without deploying an external webhook server. *(Covered in [Node autoscaling and Kubernetes FinOps](./learn/scaling/node-autoscaling-and-finops))*

#### VolumeClaimTemplate
A template embedded in a StatefulSet manifest that automatically generates a unique, persistent PVC for each ordinal replica. *(Introduced in [Stage 3](./stage-3))*

#### Volume node affinity
A PV's `spec.nodeAffinity`, which restricts it to the node that holds its data. local-path PVs always have it, so their Pods can only run on that node. *(Introduced in [Stage 3](./stage-3))*

#### VPA recommendation bounds
`Lower Bound`, `Target`, `Uncapped Target` and `Upper Bound` in a VPA's status. `Target` is the suggested request (clamped to `minAllowed`/`maxAllowed`); `Uncapped Target` is the same before clamping; the bounds narrow as history accumulates. *(Introduced in [Stage 7](./stage-7))*

---

### W

#### W3C `traceparent`
The standard distributed-tracing HTTP header (`00-<trace-id>-<parent-span-id>-<flags>`) propagated across service calls (`booking` → `identity`, `flight`, `notification`) so downstream spans attach to one end-to-end trace waterfall and honor the root head-sampling decision (`-01`). *(Introduced in [Stage 6](./stage-6))*

#### WaitForFirstConsumer
StorageClass `volumeBindingMode` that delays provisioning a PVC until a Pod using it is scheduled, so the volume is created on (or in the zone of) that Pod's node. A PVC `Pending` before then is normal. *(Introduced in [Stage 3](./stage-3))*
