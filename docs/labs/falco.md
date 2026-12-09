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

... Falco version: 0.x.y (x86_64)
... Loading rules from:
...    /etc/falco/falco_rules.yaml | schema validation: ok
...    /etc/falco/rules.d/apollo.yaml | schema validation: ok
... Opening 'syscall' source with modern BPF probe.
... One ring buffer every '2' CPUs.
```

:::caution[Unverified]
The startup lines above show the shape of Falco 0.3x startup output. They were not captured from the pinned chart `9.2.1` run, so wording and versions vary. What matters: **both** rule files are listed as loaded with no schema error, and a line says the modern BPF probe opened. Startup messages are plain text even with `json_output: true`; only alerts are JSON.
:::

- **Two rule files load.** The chart ships Falco's default ruleset (`/etc/falco/falco_rules.yaml`), and `customRules` adds `/etc/falco/rules.d/apollo.yaml`. Files load in order, so the custom file can use and override the defaults' macros and rules. The defaults are why you may see alerts this mission never asked for, such as "Terminal shell in container" when you `kubectl exec -it`.

Read the startup log and confirm rule loading and driver startup before interpreting an absence of alerts. Validate the custom rule file and inspect driver/drop telemetry directly inside the cluster:

```bash
# Validate /etc/falco/rules.d/apollo.yaml inside the running Falco container
kubectl -n falco exec daemonset/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml

# Check startup driver health, loaded rules, and any dropped-event warnings in logs
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco | grep -Ei 'modern_ebpf|apollo\.yaml|drop|error'
```

The mission's `values.yaml` does **not** enable Falco's Prometheus metrics endpoint, so `:8765` serves only `/healthz` and `:8765/metrics` is not served by default. To inspect drop counters, enable metrics as an explicit variant for the session, then restore the verbatim values afterwards:

```bash
helm upgrade falco falco --repo https://falcosecurity.github.io/charts --version 9.2.1 -n falco \
  -f values.yaml --set metrics.enabled=true --wait --timeout 5m
kubectl -n falco port-forward ds/falco 8765:8765 >/dev/null 2>&1 &
PF_PID=$!
sleep 3                                   # let the forward bind before curling
curl -s http://127.0.0.1:8765/metrics | grep -E 'falcosecurity_.*(drop|n_evts)' | head -20
kill $PF_PID 2>/dev/null || true
# Return to the verified mission configuration:
helm upgrade falco falco --repo https://falcosecurity.github.io/charts --version 9.2.1 -n falco \
  -f values.yaml --wait --timeout 5m
```

:::caution[Unverified]
The `metrics.enabled` variant and metric names (expect counters such as `falcosecurity_scap_n_drops_total` and `falcosecurity_scap_n_evts_total`, depending on Falco version) follow the Falco chart and documentation and were not part of the recorded October 22 run. If `port-forward ds/falco` is rejected, forward to the Pod name from `kubectl -n falco get pods` instead. Without metrics, the Falco log still prints periodic `syscall event drop` warnings when the kernel side drops events, so `grep -i drop` on the logs is the minimum check.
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

## Write and tune rules

Detection work is mostly **tuning** the default ruleset so the alerts that remain are worth reading, plus a few **custom rules** for things only your platform knows about.

### Rule-file anatomy

| Item | Purpose | Example |
|---|---|---|
| `list` | Named set of values | `- list: apollo_shells`<br/>`  items: [sh, ash, bash]` |
| `macro` | Named, reusable condition fragment | `- macro: apollo_marker_image`<br/>`  condition: container.image.repository endswith "busybox"` |
| `rule` | `condition` (filter on event fields) + `output` (template with `%field`) + `priority` + `tags` | The existing `Apollo harmless marker` rule |
| `exceptions` | Structured allow-list entries attached to a rule | Image/process pairs that are expected |
| `override` | Modify an *existing* rule from a later file: `append` to `condition`/`exceptions`, or `replace` fields such as `enabled` or `priority` | Tune a default rule without editing `falco_rules.yaml` |

- **Fields** come from the event (`evt.type`, `evt.dir`), process (`proc.name`, `proc.cmdline`, `proc.pname`), file descriptor (`fd.name`) and container (`container.id`, `container.image.repository`). List them inside the Pod with `kubectl -n falco exec ds/falco -c falco -- falco --list=syscall | less`.
- **Without Kubernetes enrichment** (`collectors.kubernetes.enabled: false` here), `k8s.ns.name` and `k8s.pod.name` are empty. In production you enable it so an alert names the Namespace and Pod instead of a container ID you must map back with `crictl ps`. This mission turns it off to keep the dependency surface small.
- **`priority`** orders alerts (`EMERGENCY` … `DEBUG`). Falco's `priority` setting drops everything below a minimum, which is a blunt tuning tool: it silences whole classes, not single noisy cases.

### The workflow

Edit `values.yaml` → `helm upgrade` → `falco --validate` and check the startup log → trigger the behaviour → read the JSON alert → restore with `cp values.yaml.bak values.yaml` and upgrade again → `bash verify.sh`.

```bash
cp values.yaml values.yaml.bak
$EDITOR values.yaml        # add YAML under customRules.apollo.yaml
helm upgrade falco falco --repo https://falcosecurity.github.io/charts \
  --version 9.2.1 -n falco -f values.yaml --wait --timeout 5m
kubectl -n falco exec ds/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml
```

:::caution[Unverified]
The rule snippets in the challenges below use Falco's documented rules syntax (`override:` needs Falco 0.37 or later; chart `9.2.1` ships a newer engine). They were not run in the recorded mission. If `--validate` rejects one, read its error, which names the line and the unknown field or key.
:::

### Challenge 1: Detect a shell in the marker Pod

Write a rule `Apollo shell spawned` that fires at `WARNING` when `sh` (or `ash`/`bash`) starts inside the BusyBox marker container, and prints the command line and parent process. It must not fire for the Falco Pod itself. Prove it with one `kubectl exec`, then restore.

<details>
<summary>How to check / solution</summary>

Append under `customRules.apollo.yaml`, keeping the existing rule:

```yaml
    - list: apollo_shells
      items: [sh, ash, bash]
    - macro: apollo_marker_image
      condition: container.image.repository endswith "busybox"
    - rule: Apollo shell spawned
      desc: A shell started inside the Apollo BusyBox marker container
      condition: >
        evt.type in (execve, execveat) and evt.dir = <
        and container.id != host and proc.name in (apollo_shells) and apollo_marker_image
      output: Apollo shell spawned (cmdline=%proc.cmdline parent=%proc.pname image=%container.image.repository container=%container.id)
      priority: WARNING
      tags: [apollo, training]
```

Trigger it and read the alert:

```bash
kubectl exec apollo-marker -- sh -c 'true'
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco --since=1m | grep '"rule":"Apollo shell spawned"'
```

Expect a JSON line with `"priority":"Warning"` and `cmdline=sh -c true`. `container.id != host` excludes host processes. The image macro scopes the rule to the lab container. Restore and run `verify.sh`.

</details>

### Challenge 2: Tune a noisy default rule without editing it

Run `kubectl exec -it apollo-marker -- sh`, type `exit`, and find the alert produced by Falco's **default** ruleset. Suppress that rule for BusyBox only, leaving it active for every other image. Prove both halves, then restore.

<details>
<summary>How to check / solution</summary>

The interactive shell has a TTY, so the default `Terminal shell in container` rule fires (`"priority":"Notice"`). Override it from the custom file:

```yaml
    - rule: Terminal shell in container
      condition: and not container.image.repository endswith "busybox"
      override:
        condition: append
```

After the upgrade, `kubectl exec -it apollo-marker -- sh` produces no new `Terminal shell in container` alert. To prove the rule still works elsewhere, run `kubectl run alpine-test --rm -it --image=alpine:3.20 -- sh`: it still alerts. Delete that Pod if it lingers.

Prefer a narrow `append` or an `exceptions` entry over `enabled: false`: disabling removes the detection for every container.

</details>

### Challenge 3: Explain an absent alert

Your shell rule from Challenge 1 stops firing after a teammate's change. List, in order, the four things you would check before concluding nothing happened.

<details>
<summary>How to check / solution</summary>

1. The Falco Pod is running and the driver opened (startup log).
2. The rule file loaded without errors (`falco --validate`; startup "schema validation: ok").
3. The condition still matches the event: compare a field you can see (for example `container.image.repository`) with what the macro expects.
4. No drops: check for `syscall event drop` log warnings or metrics.

This is the same ladder as the mission's "Explain" questions, applied to your own rule.

</details>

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
