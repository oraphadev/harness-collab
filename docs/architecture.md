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
| `.claude/harness-collab.local.json` | The marker. Owner name, public key, fingerprint, network label, join date, `exclude`, and optionally `model` and the four [limits](cli.md#configuration). No secrets. |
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
- how to ask: once per task, in the background, with no code edit until the command finishes, which has no time limit;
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
3. The node sends the question to every member online, and waits until each one has answered, declined or gone offline. There is no time limit, unless `ask` is run with `--timeout`.
4. The other node refuses questions over 4,000 characters. By default it starts a responder for each of the others at once. If the owner set limits, it also refuses senders over `maxQuestionsPerMemberPerHour`, and everyone while the spending of the last hour is at `maxUsdPerHour`. Questions wait in a queue while `maxConcurrentAnswers` responders are running, or while a run holds what is left of the spending limit. Up to 100 wait there, and the next ones are declined as `busy`. One leaves the queue only when its turn comes or when its asker goes offline.
5. It reads the marker again, so that `exclude` and `model` are current. The limits were read once, when the question arrived, and hold for everything that is decided about it. Without a valid marker, or with an `exclude` entry that cannot be applied, it declines, because it cannot know what to exclude. A question that arrives while the marker is not valid, or while any of the limits is there but is not valid, is declined at once. One that was already waiting when a limit became invalid still runs, under the limits it arrived with, but not while the marker cannot be read.
6. It runs `claude` in the root of the harness, with the question framed as data. The run may take as long as it needs, or up to `maxAnswerSeconds`.
7. The secret filter runs on the answer. Then answers are cut at 6,000 characters, and sent.
8. The first node collects the answers and the refusals, and notes who left without answering. `ask` prints one block for each member, ordered by name, with the members marked as new after the others. It prints up to 24,000 characters of answers in total: the one that crosses the limit is cut, and the answers after it are only counted.

`ask` exits with 0 whatever happens, and prints a notice when there is nobody to ask, so a network problem does not interrupt the task. Only a question that looks like an option is refused with 2, before anything is sent. On a Node.js that is too old, every command exits with 1, and the hooks' entry point with 0.

The connection of the asker is what keeps its questions alive. When it closes, the answering node drops the questions of that member that are waiting, and ends its responders. With a spending limit, the responders finish instead, within their budget: the cost of a run that is ended is not known and counts as an estimate, so a member could get past the limit by leaving again and again. The log has `question-dropped` for each question that is dropped, and `asker-left` for each run that goes on. When such a run ends, the log has `answer-unsent` or `decline-unsent` in place of `answer-out` or `decline-out`, unless the member is back. A connection that is replaced by a newer one of the same member ends nothing. Stopping only the `ask` command makes its node forget the question, but does not close the connection, so the members who were asked go on.

A responder is ended with `SIGTERM`, and with `SIGKILL` 2 seconds later. Each one runs in a process group of its own, and the signals go to the whole group, so a `claude` that is a wrapper script does not leave the real one behind. When `claude` exits, for whatever reason, everything still running in its group is killed with `SIGKILL`. If its output is still open after that, the run ends 1 second later with what was read.

If the node of the asker stops while `ask` waits, `ask` prints that it could not consult the network. It does not wait for anything else.

## The responder

The command, with the prompt and the settings shortened:

```text
claude -p "<prompt>" --model haiku --restricted --tools Read,Grep,Glob
  --permission-mode dontAsk --permission-prompts none --no-session-persistence
  --strict-mcp-config --output-format json
  --settings '{"disableAllHooks":true,"permissions":{"deny":["Read(**/.env*)", ...]}}'
  --add-dir <auto memory directory>
```

When `maxUsdPerHour` is set, the command also has `--max-budget-usd` with what is left of it: the limit, minus what answering has cost in the last 60 minutes, minus the budgets of the runs that have not ended, rounded down to cents. If that is less than 0.01, the question waits. When a run ends, its cost takes the place of its budget, and the first question in the queue is looked at again. It is declined as `rate_limited` only when what was really spent leaves less than 0.01 of the limit. A run that began while there was no limit has no budget, and is counted as 0.60 USD until it ends. Without a limit the flag is absent.

So a run gets all that is left, further questions wait until it ends, and the next one gets what it did not use. With a spending limit and nothing else, answers are in practice written one after another.

`--add-dir` is present only when Claude Code keeps memory for the project, in `~/.claude/projects/<project>/memory`. The deny rules apply there too.

The process has `HARNESS_COLLAB_RESPONDER=1` in its environment. With it, the hook adds nothing and `ask` does nothing, so one question cannot set off others.
