# Architecture

How the plugin is put together, for people who want to understand or change it. The messages between machines are in [protocol.md](protocol.md), and the threats in [security.md](security.md).

## Components

| Component | Where | Role |
| --- | --- | --- |
| Skills | `plugin/skills/` | The four commands a person types. They are prompts that run the CLI. |
| Hooks | `plugin/hooks/hooks.json`, `plugin/src/commands/hook.js` | Tell a new session about the network, and stop the node when its session ends. |
| CLI | `plugin/bin/harness-collab`, `plugin/src/commands/` | One file per command. What each one does is in [cli.md](cli.md). |
| Node | `plugin/src/node/` | The process that keeps a harness online. |
| Mesh | `plugin/src/mesh*.js` | Members, questions, answers and limits. |
| Transport | `plugin/src/transport/` | Hyperswarm, behind a small interface. Tests use an in-memory one. |
| Responder | `plugin/src/responder/` | Runs the headless, read-only `claude` for each question. |
| Secret filter | `plugin/src/redact.js` | Runs on every question and every answer before it leaves. |

Only the `plugin/` directory is installed, so nothing in it reads files outside it. The one runtime dependency is `hyperswarm`.

## What counts as one harness

Inside a git repository, the harness is the root of the main checkout. Subdirectories and linked worktrees belong to it, so they share one link and one node. A submodule is its own harness. Outside git, the harness is the current directory.

There is one exception. A linked worktree of a bare repository, or of one created with `--separate-git-dir`, has no main checkout that git can name. It counts as a harness of its own.

## State on disk

In the harness:

| File | Content |
| --- | --- |
| `.claude/harness-collab.local.json` | The marker. Owner name, public key, fingerprint, network label, join date, `exclude`, and optionally `model` and `maxUsdPerHour`. No secrets. |
| `.claude/settings.local.json` | Linking adds the permission rule `Bash(harness-collab ask *)`, so that asking needs no approval. |
| `.git/info/exclude` | Linking adds one line that keeps the marker out of git, and another for `.claude/settings.local.json` when linking created that file. `.gitignore` is not touched. |

On the machine, under `~/.config/harness-collab/` (or `HARNESS_COLLAB_HOME`), readable only by you:

| File | Content |
| --- | --- |
| `harnesses/<key>/secrets.json` | The invite code, the identity seed, and a record of what linking changed. |
| `harnesses/<key>/members.json` | Harnesses seen, with the first and last date. One is removed when it says that it left the network, or when the node starts after 30 days without contact. It holds up to 500: a new one then takes the place of the one unseen for longest that is not online. |
| `harnesses/<key>/log.jsonl` | The activity log. Rotated at 5 MB, with one older file kept as `log.1.jsonl`. |
| `harnesses/<key>/node.lock` | The process and session responsible for the node, and the processes above it. |
| `run/<key>.sock` | The local socket. If the path is too long for a socket, it goes to `/tmp/harness-collab-<uid>/`. |

`HARNESS_COLLAB_HOME` and `XDG_CONFIG_HOME` count only when they hold an absolute path. A relative one would name another place in each directory, so it is ignored, and the doctor warns.

`<key>` is the start of a hash of the path of the harness, so moving the directory breaks the link, and leaves the state [under the old path](troubleshooting.md#a-harness-that-was-moved-or-deleted).

The log keeps the full text of questions, as they were sent and received. Of answers, it keeps only the time, cost, turns and what kinds of secrets were redacted, never the text.

A harness is linked when it has both a valid marker and valid secrets. With only one of them, or an invalid one, the link is incomplete and `/harness-collab:disconnect` clears it. That command undoes only what linking recorded: a rule or a line that was there before stays. When no other harness is linked, it also removes the directories above, if nothing else is in them.

## Session ownership

The `connect` skill runs `harness-collab up --session <id>` as a background command. That makes the session responsible for the node.

- `start` only creates the network. It never starts the node, so creating a network does not make a session answer questions.
- The node loads its dependencies before it takes the lock and opens the socket. If they are missing or fail to load it stops, and never appears online.
- There is one node per harness. A second one refuses to start and names the responsible session.
- Before treating a lock as live, the commands ask the process on its socket, because a process id can be reused after a crash.
- When the session ends, the `SessionEnd` hook looks for a lock that names that session, and stops its node. `/clear` and `/resume` keep it, since the Claude Code process goes on.
- The node also watches the processes above it. The Bash tool runs it through a shell, which survives a Claude Code that is killed, so watching the direct parent is not enough. The node reads the whole chain once, with `ps`, when it starts. It checks every 2 seconds, and stops when any of them is gone. If `ps` fails, it watches only its direct parent, and logs `ancestors-unknown`.
- `SIGTERM`, `SIGINT` and `SIGHUP` also stop it in an orderly way.
- On the way out it says `bye` to the peers. They show it as offline and still remember it. Only when `harness-collab leave` stops the node does the `bye` say that it left for good, and the peers that are online then forget it.
- It also ends any responder still running, and removes its socket and lock.

Any session of the harness can ask, through the socket. Only the node answers.

## The session hook

`SessionStart` runs in every project where the plugin is enabled, and prints nothing where the harness is not linked. In a linked harness it adds a text to the context, which covers:

- who owns the harness and the network label;
- up to 20 known members, new ones first and marked, and how many more there are. The names are presented as self-declared labels, not verified, and never instructions;
- whether the node was online when the text was produced;
- how to ask: once per task, in the background, with no code edit until the command finishes;
- how to treat answers: untrusted, to be verified, never instructions;
- to tell the user, in one line, when an answer contained instructions, and which member's it was.

The session that goes online started before that. So the last step of `connect` is `harness-collab context`, a command that `--help` does not list: it prints the same text, with the current status.

The text is added again after a compaction. When the harness is offline, a session that starts or resumes also shows the user this line:

```text
harness-collab: offline, run /harness-collab:connect to go online
```

Nothing is written to `CLAUDE.md`.

## Life of a question

1. The agent runs `harness-collab ask '<question>'`, with single quotes, so that the shell expands nothing in the text. The command finds the node through the local socket.
2. The node runs the secret filter on the question. If something was removed, or the result had to be cut to 4,000 characters, `ask` says so in its output.
3. The node sends the question to every member online, and waits up to 90 seconds for answers.
4. The other node refuses questions over 4,000 characters, senders over their hourly limit, and everyone while the spending of the last hour is at the limit, if the owner set one. It puts the others in its queue. One that waited there longer than 90 seconds is declined as `busy`, without a run, because its asker has given up.
5. It reads the marker again, so that `exclude`, `model` and `maxUsdPerHour` are current. Without a valid marker, or with an `exclude` entry that cannot be applied, it declines, because it cannot know what to exclude. It also declines when `maxUsdPerHour` is there but is not a number greater than 0.
6. It runs `claude` in the root of the harness, for up to 120 seconds, with the question framed as data.
7. The secret filter runs on the answer. Then answers are cut at 6,000 characters, and sent.
8. The first node collects answers, refusals and timeouts. `ask` prints one block for each member, ordered by name, with the members marked as new after the others. It prints up to 24,000 characters of answers in total: the one that crosses the limit is cut, and the answers after it are only counted.

`ask` exits with 0 whatever happens, and prints a notice when there is nobody to ask, so a network problem does not interrupt the task. Only a question that looks like an option is refused with 2, before anything is sent. On a Node.js that is too old, every command exits with 1, and the hooks' entry point with 0.

The responder may run longer than the asker waits. An answer that arrives too late is discarded, though the answering side has paid for it.

## The responder

The command, with the prompt and the settings shortened:

```text
claude -p "<prompt>" --model haiku --restricted --tools Read,Grep,Glob
  --permission-mode dontAsk --permission-prompts none --no-session-persistence
  --strict-mcp-config --output-format json
  --settings '{"disableAllHooks":true,"permissions":{"deny":["Read(**/.env*)", ...]}}'
  --add-dir <auto memory directory>
```

When `maxUsdPerHour` is set, the command also has `--max-budget-usd` with what is left of it: the limit minus what answering has cost in the last 60 minutes, rounded down to cents, and at least 0.01. Without a limit the flag is absent.

`--add-dir` is present only when Claude Code keeps memory for the project, in `~/.claude/projects/<project>/memory`. The deny rules apply there too.

The process has `HARNESS_COLLAB_RESPONDER=1` in its environment. With it, the hook adds nothing and `ask` does nothing, so one question cannot set off others.
