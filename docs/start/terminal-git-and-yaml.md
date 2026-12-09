---
title: "Terminal, Git, and YAML Essentials"
sidebar_label: "Terminal, Git & YAML"
description: "Basic shell habits, the pinned Apollo11 Git checkout and learner-work/ folder, and reading YAML on a small Compose snippet."
---

# Terminal, Git, and YAML essentials

:::info[What you will learn]
- Read shell commands safely and verify your working directory before mutating anything.
- Verify the pinned `Apollo11` checkout and keep your exercises inside the git-ignored `learner-work/stageN/work/` folders.
- Read and write basic YAML (indentation, maps, lists, and string quoting) on a trimmed 15-line Apollo snippet.
:::

## Shell

| Syntax | Meaning |
|---|---|
| `cmd --flag value` | Option with value |
| `a \| b` | Pipe `a`'s output into `b` |
| `a && b` | Run `b` only if `a` succeeded |
| `> file` | Overwrite `file` (destructive) |
| `mkdir -p a/b` | Create directory `a/b` and missing parents without error |
| `cp src dst` | Copy `src` to `dst` (`cp -r` for directories) |
| `cat <<'EOF' > file` | Write a multi-line file literally (`'EOF'` prevents `$VAR` expansion) |
| `$(cmd)` | Command substitution: insert `cmd`'s stdout as text |
| `export VAR=val` | Set an environment variable visible to child processes |
| `cmd &` and `kill "$PID"` | Run `cmd` in the background, capture `PID=$!`, then stop it |
| `<name>` | Placeholder—replace it, brackets included |
| `Ctrl+C` | Stop a foreground watch or port-forward |

Run `pwd` when in doubt: relative paths like `stages/launchpad/...` or `stages/ignition/...` start from the `Apollo11` repository root.

Try the primitives you will use immediately in Launchpad and Ignition:

```bash
mkdir -p /tmp/shell-basics
export APOLLO_MSG="ready"
cat <<'EOF' > /tmp/shell-basics/hello.txt
status=pending
EOF
cp /tmp/shell-basics/hello.txt /tmp/shell-basics/hello.bak
sleep 30 &
SLEEP_PID=$!
NOW=$(date -u +%H:%M)
echo "pid=$SLEEP_PID msg=$APOLLO_MSG utc=$NOW"
kill "$SLEEP_PID"
rm -rf /tmp/shell-basics
```

```text
pid=12345 msg=ready utc=14:05
```

## Git and your `learner-work/` workspace

Use a dedicated clone of `https://github.com/darshan-raul/Apollo11.git` pinned to commit `18c887e6c2dde6f86cccc521686c636d0e3c3f34` (see [Prepare your launchpad](../labs/setup#prepare-the-verified-workspace) for setup steps):

```bash
git rev-parse HEAD      # expect 18c887e6c2dde6f86cccc521686c636d0e3c3f34
git status --short      # empty = clean working tree
```

`Apollo11/.gitignore` ignores `learner-work/stage*/work/` while keeping `starter/`, `solution/`, `check.sh`, and `README.md` tracked. As you write exercises inside `learner-work/stageN/work/`, `git status --short` stays clean.

If you accidentally edit a tracked manifest under `stages/`, inspect and revert it before switching stages:

```bash
git diff stages/                          # inspect line-by-line changes
git restore stages/stage1/k8s/apps/booking/booking-dep.yaml   # discard edits to one file
```

## YAML essentials

YAML is a structured text format used across Docker Compose and Kubernetes. You only need four rules to read and write it:

1. **Indentation defines nesting:** Always use **2 spaces** per level—never tabs.
2. **`key: value` is a map (dictionary):** Key-value pairs at the same indentation belong to the same object.
3. **`- item` is a list (array):** A leading hyphen marks one element in a list.
4. **`#` starts a comment:** Everything after `#` on that line is ignored.

Here is a trimmed 15-line excerpt (keys reordered and some omitted) based on `stages/launchpad/docker-compose.yml` showing all four rules together:

```yaml
services:                    # map of service names
  booking:                   # nested under services (2 spaces)
    restart: always          # key: value string
    ports:                   # a list starts below
      - "8082:8082"          # list item (quoted string)
    environment:             # nested map of env vars
      PORT: "8082"           # quote numbers when the app expects a string
      FLIGHT_SERVICE_URL: http://flight:8081
    tmpfs:
      - /tmp
```

Three more YAML forms appear throughout Ignition and Stage 1:

- **`---` separates multiple documents in one file:** Kubernetes manifests often bundle a `ConfigMap` and `Service` together.
- **`|` preserves line breaks (literal block scalar):** Used for inline shell scripts inside `command:` (as in `stages/ignition/pod.yaml`).
- **`{}` and `[]` write maps and lists inline (flow syntax):** Compact single-line shorthands equivalent to 2-space indented blocks (for example, `tmpfs: [/tmp]` or `ports: [{containerPort: 8082}]`).

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: demo-script
data:
  run.sh: |
    echo "line 1"
    echo "line 2"
---
apiVersion: v1
kind: Service
metadata:
  name: demo-svc
```

Verify that `python3` and `pyyaml` are available—`learner-work/stage1/check.sh` uses them to parse your YAML offline:

```bash
python3 -c 'import yaml; print("pyyaml ok")'
```

```text
pyyaml ok
```

*(If `ModuleNotFoundError: No module named 'yaml'` appears, install `python3-yaml` via your OS package manager or `pip install pyyaml`.)*

Three quick YAML traps to avoid:
- **Never use Tab characters:** Tabs cause immediate YAML parse errors; configure your editor to insert spaces.
- **Quote port/ID strings and booleans:** Unquoted `yes`, `no`, `on`, `off`, or `8082` can be parsed as booleans or integers instead of strings. Docker Compose converts a number in `environment:` to text for you, but Kubernetes rejects a non-string `env[].value`. Quote `"8082"` so the same habit works in both.
- **Key order usually does not matter**, except inside lists (`- item`), where order is preserved.

*(You will learn `kubectl` and Kubernetes manifest discovery once your first cluster is running in Ignition.)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: terminal, Git, and YAML"
  questions={[
    {
      question: "In the Compose snippet above, why does `- /tmp` start with a hyphen under `tmpfs:`?",
      options: [
        "The hyphen comments out `/tmp`.",
        "`tmpfs` is a YAML list, so each element begins with `- `.",
        "The hyphen tells Docker to delete `/tmp` on build."
      ],
      answer: 1,
      explanation: "In YAML, `- item` defines an entry in a list, allowing multiple mount paths or container items under one key."
    },
    {
      question: "Why does `PORT: \"8082\"` wrap `8082` in quotes?",
      options: [
        "Unquoted `8082` is parsed as an integer; Kubernetes requires env values to be strings, and quoting keeps Compose and Kubernetes consistent.",
        "Docker Compose strips ports without quotes.",
        "YAML only allows numbers inside lists."
      ],
      answer: 0,
      explanation: "YAML reads unquoted 8082 as a number. Compose tolerates that in environment:, but Kubernetes rejects a number in env[].value, so quote it everywhere."
    },
    {
      question: "Where should you save your hands-on exercise files so `git status --short` stays clean?",
      options: [
        "Directly inside `stages/stage1/k8s/`.",
        "Inside `learner-work/stageN/work/` (git-ignored by `Apollo11/.gitignore`).",
        "Inside `/usr/local/bin`."
      ],
      answer: 1,
      explanation: "`Apollo11/.gitignore` ignores `learner-work/stage*/work/` so you can edit exercises freely without dirtying your checkout."
    }
  ]}
/>

Next: [Meet Apollo Airlines](./apollo-airlines).
