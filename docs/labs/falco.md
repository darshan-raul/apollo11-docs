---
title: "Falco — Runtime Detection"
---

# Falco: observe a harmless runtime event

:::info[Optional standalone mission]
Source: [`stages/stage10/missions/falco`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage10/missions/falco). Start in the pinned Apollo11 repository root. Later commands run from the mission directory. Each mission creates its own disposable cluster (`apollo11-falco`) and private kubeconfig (`$PWD/.kubeconfig`); legacy Stage 10 `code/` and `k8s/` trees were removed in `18c887e`, leaving only `README.md` and `missions/`.
:::

Optional Stage 10 security mission after Stage 8 security concepts. The standalone mechanism lab can be rehearsed earlier, but passing it is **not** evidence that Stage 8 is complete. Requires **Linux**, Docker, `kind`, `helm`, `kubectl`, and a host kernel supporting `modern_ebpf`. Budget roughly 1 GiB additional free RAM (estimate).

## How `modern_ebpf` observes container syscalls

- **Kernel/node path:** Falco deploys via Helm chart `9.2.1` as a `DaemonSet` on `apollo11-falco`. Because containerized `kind` nodes share the Linux host kernel, Falco's `modern_ebpf` driver attaches eBPF probes to host-kernel syscall tracepoints (`open`, `openat`, `openat2`) and streams syscall metadata into per-CPU eBPF ring buffers—even for writes executed inside the `apollo-marker` (`busybox:1.37.0`) container in `default`.
- **Why kernel syscalls catch what app logs miss:** Application logs only record what app code chooses to emit. If an exploit spawns an unexpected shell (`sh` via `execve`), reads `/etc/shadow`, or drops a binary into `/tmp` (`openat`), the application never logs it—and a compromised process can suppress or forge its own stdout. Host-kernel syscall tracepoints observe every process's actual kernel calls independently of the container binary.
- **Userspace engine and ring-buffer drops:** The Falco container drains each per-CPU ring buffer asynchronously, evaluates `customRules.apollo.yaml`, and prints JSON alerts to stdout (`json_output: true`, `stdout_output.enabled: true`). The kernel `write()` already completed before Falco evaluates the rule. Under heavy syscall bursts, the kernel producer can fill a fixed-size per-CPU ring buffer faster than userspace Falco drains it; because Falco observes without blocking or throttling application syscalls, it **drops excess events and increments drop counters** (`:8765/metrics`) instead of stalling containers. That is why checking drop counters (`:8765/metrics`, once enabled as shown below) and driver health matters before concluding "no alert" meant "no event."

| Control | What it does | What it does NOT do |
|---|---|---|
| **Falco (`modern_ebpf`)** | Observes syscalls via kernel tracepoints and logs matching rule alerts asynchronously | Does **not** block the `write()` or kill the process (unlike `seccomp`, AppArmor, or SELinux enforcement) |
| **PSA / Kyverno admission** | Validates or rejects Pod manifests inside `kube-apiserver` before `etcd` persistence | Does **not** inspect runtime syscalls or `/tmp` file writes after startup |
| **Calico `NetworkPolicy`** | Filters Pod-to-Pod L3/L4 packets in kernel netfilter/eBPF | Does **not** observe local container filesystem opens or process execution |

*(Note: `collectors.kubernetes.enabled: false` disables Kubernetes API metadata enrichment in this mission, so alerts log `container.id`, `proc.name`, and `fd.name` without Pod or Namespace labels.)*

## Helm configuration anatomy: `values.yaml`

Verbatim Helm values from `stages/stage10/missions/falco/values.yaml`:

```yaml
driver:
  kind: modern_ebpf
collectors:
  kubernetes:
    enabled: false
falco:
  json_output: true
  stdout_output:
    enabled: true
customRules:
  apollo.yaml: |-
    - rule: Apollo harmless marker
      desc: Detect only the mission's harmless marker file creation
      condition: evt.type in (open, openat, openat2) and evt.is_open_write=true and fd.name=/tmp/apollo-falco-marker
      output: Apollo marker written (file=%fd.name process=%proc.name container=%container.id)
      priority: NOTICE
      tags: [apollo, training]
```

- `evt.type in (open, openat, openat2)` captures file-open syscalls across libc implementations (`musl` in BusyBox typically calls `openat`).
- `evt.is_open_write=true` ignores read-only opens, and `fd.name=/tmp/apollo-falco-marker` scopes detection to the exact marker path.

## Build and inspect

Open a dedicated Bash shell first. Its directory and `KUBECONFIG` changes stay inside that shell; keep it open through cleanup. If you stop early, run `bash teardown.sh` from the mission directory before leaving it.

```bash
bash
cd stages/stage10/missions/falco
bash apply.sh
export KUBECONFIG="$PWD/.kubeconfig"
kubectl -n falco get pods -o wide
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco --tail=80
```

Realistic startup excerpt (Pod suffix, node IP, and timestamps vary):

```text
NAME          READY   STATUS    RESTARTS   AGE   IP           NODE
falco-xxxxx   1/1     Running   0          25s   10.244.0.5   apollo11-falco-control-plane

...
{"hostname":"falco-xxxxx","output":"...","rule":"","source":"internal",...}
# Confirm rule file /etc/falco/rules.d/apollo.yaml loaded and modern_ebpf probe started cleanly.
```

Read the startup log and confirm rule loading and driver startup before interpreting an absence of alerts. Validate the custom rule file and inspect driver/drop telemetry directly inside the cluster:

```bash
# Validate /etc/falco/rules.d/apollo.yaml inside the running Falco container
kubectl -n falco exec daemonset/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml

# Check startup driver health, loaded rules, and any dropped-event warnings in logs
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco | grep -Ei 'modern_ebpf|apollo\.yaml|drop|error'
```

The mission's `values.yaml` does **not** enable Falco's metrics endpoint, so `:8765/metrics` is not served by default. To inspect drop counters, enable it as an explicit variant, then restore the verbatim values afterwards:

```bash
helm upgrade falco falco --repo https://falcosecurity.github.io/charts --version 9.2.1 -n falco \
  -f values.yaml --set metrics.enabled=true --wait --timeout 5m
kubectl -n falco port-forward ds/falco 8765:8765 >/dev/null 2>&1 &
PF_PID=$!
sleep 3                                   # let the forward bind before curling
curl -s http://127.0.0.1:8765/metrics | grep -E 'falcosecurity_.*(drop|n_evts)' | head
kill $PF_PID 2>/dev/null || true
helm upgrade falco falco --repo https://falcosecurity.github.io/charts --version 9.2.1 -n falco \
  -f values.yaml --wait --timeout 5m
```

:::caution[Unverified]
The metrics variant was not part of the recorded October 22 run. Metric names vary by Falco version; look for counters containing `drop` and a total event count. If `port-forward ds/falco` is rejected, forward to the Pod name from `kubectl -n falco get pods` instead.
:::

If `modern_ebpf` cannot start on your kernel, retain the error and stop the experiment—do **not** silently switch drivers or report a detection pass (`teardown.sh` still works).

## Break, inspect, recover

Run the automated verifier first and save its output:

```bash
bash verify.sh | tee verification.log
```

`verify.sh` writes `/tmp/apollo-falco-marker` inside `pod/apollo-marker`, waits for a JSON log line matching `"rule": "Apollo harmless marker"`, reads back `/tmp/apollo-falco-marker` to prove the write succeeded, removes the marker, and confirms its absence:

```text
harmless
PASS: harmless action succeeded, Falco detected it, marker removed.
```

Run the detection manually to inspect the raw JSON event:

```bash
kubectl exec apollo-marker -- sh -c 'echo harmless > /tmp/apollo-falco-marker'
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco --since=1m | grep 'Apollo harmless marker'
kubectl exec apollo-marker -- rm /tmp/apollo-falco-marker
```

Realistic JSON event excerpt (timestamp and `container` ID vary):

```text
{"hostname":"falco-xxxxx","output":"... Notice Apollo marker written (file=/tmp/apollo-falco-marker process=sh container=4f8a...)","priority":"Notice","rule":"Apollo harmless marker","source":"syscall","tags":["apollo","training"],"time":"..."}
```

### Demonstrate a detection blind spot (rule mismatch)

Save a copy of `values.yaml`, change `fd.name=/tmp/apollo-falco-marker` to `fd.name=/tmp/apollo-other-marker`, and upgrade the release:

```bash
cp values.yaml values.yaml.bak
sed -i 's|/tmp/apollo-falco-marker|/tmp/apollo-other-marker|' values.yaml
helm upgrade falco falco --repo https://falcosecurity.github.io/charts \
  --version 9.2.1 -n falco -f values.yaml --wait --timeout 5m
```

Write `/tmp/apollo-falco-marker` again and inspect new logs (`--since=30s`): the file write succeeds, and the `Apollo harmless marker` rule emits **no** event because its path condition no longer matches. Restore `values.yaml`, re-run `helm upgrade`, and verify `bash verify.sh` passes again:

```bash
mv values.yaml.bak values.yaml
helm upgrade falco falco --repo https://falcosecurity.github.io/charts \
  --version 9.2.1 -n falco -f values.yaml --wait --timeout 5m
bash verify.sh
```

Remove both marker files if interrupted.

## Explain and clean up

- How does runtime syscall detection differ from API admission rejection and `NetworkPolicy`?
- Why does a successful `write()` coexist with a Falco alert?
- Why must an absent alert be interpreted alongside driver startup health, rule conditions, and dropped-event metrics?

```bash
bash teardown.sh
kind get clusters
exit                 # return to the parent shell and its original directory/kubeconfig
kubectl config current-context
```

Before `exit`, require `apollo11-falco` to be absent (`teardown.sh` deletes the cluster and `$PWD/.kubeconfig`). After `exit`, `current-context` matches the one used before the mission (or is unset if none existed).

[Official deployment guidance](https://falco.org/docs/setup/kubernetes/) documents the supported Helm path; the Falco Operator is another deployment option but is not needed for this single-rule exercise.
