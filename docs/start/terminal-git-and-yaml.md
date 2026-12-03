---
title: "Terminal, Git, and YAML Essentials"
sidebar_label: "Terminal, Git & YAML"
description: "Basic shell habits, the pinned Apollo11 Git checkout and learner-work/ folder, and reading YAML on a small Compose snippet."
---

# Terminal, Git, and YAML essentials

:::info[What you will learn]
- Read shell commands safely and verify your working directory before mutating anything.
- Verify the pinned `Apollo11` checkout and keep your exercises inside the git-ignored `learner-work/stageN/work/` folders.
- Read and write basic YAML (indentation, maps, lists, and string quoting) on a real 15-line Apollo snippet.
:::

## Shell

| Syntax | Meaning |
|---|---|
| `cmd --flag value` | Option with value |
| `a \| b` | Pipe `a`'s output into `b` |
| `a && b` | Run `b` only if `a` succeeded |
| `> file` | Overwrite `file` (destructive) |
| `<name>` | Placeholder—replace it, brackets included |
| `Ctrl+C` | Stop a foreground watch or port-forward |

Run `pwd` when in doubt: relative paths like `stages/launchpad/...` or `stages/ignition/...` start from the `Apollo11` repository root.

## Git and your `learner-work/` workspace

Use a dedicated clone of `https://github.com/darshan-raul/Apollo11.git` pinned to commit `18c887e6c2dde6f86cccc521686c636d0e3c3f34` (see [Prepare your launchpad](../labs/setup#prepare-the-verified-workspace) for setup steps):

```bash
git rev-parse HEAD      # expect 18c887e6c2dde6f86cccc521686c636d0e3c3f34
git status --short      # empty = clean working tree
```

`Apollo11/.gitignore` ignores `learner-work/stage*/work/` while keeping `starter/`, `solution/`, `check.sh`, and `README.md` tracked. As you write exercises inside `learner-work/stageN/work/`, `git status --short` stays clean.

## YAML essentials

YAML is a structured text format used across Docker Compose and Kubernetes. You only need four rules to read and write it:

1. **Indentation defines nesting:** Always use **2 spaces** per level—never tabs.
2. **`key: value` is a map (dictionary):** Key-value pairs at the same indentation belong to the same object.
3. **`- item` is a list (array):** A leading hyphen marks one element in a list.
4. **`#` starts a comment:** Everything after `#` on that line is ignored.

Here is a real 15-line excerpt from `stages/launchpad/docker-compose.yml` showing all four rules together:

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

Three quick YAML traps to avoid:
- **Never use Tab characters:** Tabs cause immediate YAML parse errors; configure your editor to insert spaces.
- **Quote port/ID strings and booleans:** Unquoted `yes`, `no`, `on`, `off`, or `8082` can be parsed as booleans or integers instead of strings—quote `"8082"` when a field (such as `PORT` in `environment:`) expects text.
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
        "Environment variable values must be strings, and unquoted `8082` is parsed as an integer.",
        "Docker Compose strips ports without quotes.",
        "YAML only allows numbers inside lists."
      ],
      answer: 0,
      explanation: "Quoting `\"8082\"` ensures YAML passes a string instead of a number to the container environment."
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
