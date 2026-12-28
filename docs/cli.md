# Command line and configuration

Every command of `harness-collab`, the configuration file, and the one environment variable. The skills run these commands for you, so most people never need this page.

- [Running a command](#running-a-command)
- [Commands for you](#commands-for-you)
- [Commands for the skills and the agent](#commands-for-the-skills-and-the-agent)
- [Exit codes](#exit-codes)
- [Configuration](#configuration)

## Running a command

Claude Code makes the tool available to the agent, not to your terminal, so ask the agent to run it. To use it from a terminal, see [Running the CLI yourself](troubleshooting.md#running-the-cli-yourself).

Skills, typed in a Claude Code session, cover the everyday uses:

| Skill | What it does |
| --- | --- |
| `/harness-collab:start` | Create a network and show its invite code. It does not go online. |
| `/harness-collab:connect [invite-code]` | Go online. With an invite code, join that network first. Without one, the harness must be linked already. `--max-usd-per-hour <amount>` also sets the [spending limit](#configuration), as `harness-collab limit` does. |
| `/harness-collab:status` | Show whether you are online, and which teammates are. |
| `/harness-collab:disconnect` | Leave the network and undo what linking changed. |

`harness-collab --help` lists the commands, and `--help` or `-h` after any of them explains its options and does nothing else.

## Commands for you

| Command | What it does |
| --- | --- |
| `harness-collab status` | Network, node, spending in the last hour, limits that are set, peers online and known members. `--json` for scripts. |
| `harness-collab doctor` | Check the installation and say how to fix each problem. `--json` for a bug report, `--skip-network` to leave out the network check. |
| `harness-collab probe [code]` | Test whether two machines can reach each other. Never joins a network, whatever code it is given. `--timeout <ms>` changes how long it waits, 60 seconds by default, and `--json` prints events for scripts. |
| `harness-collab invite` | Print the invite code of your network again. |
| `harness-collab limit [<usd-per-hour> \| off]` | Set the most that answering may cost in any 60 minutes, for all members together, or remove that limit with `off`. Without an argument, print all the [limits](#configuration) on answering, as the node will apply them. The others are set by hand. The amount is a plain number from 0.01 to 10000, with at most two decimals. Needs a linked harness, online or not, and applies to the next question. |
| `harness-collab setup` | Install the runtime dependency. Needs npm. |

`harness-collab --version` prints the version of the plugin.

## Commands for the skills and the agent

You rarely type these. Some of them change the link of the harness, which the skills do in the right order.

| Command | What it does |
| --- | --- |
| `harness-collab ask '<question>'` | Ask every online member and print the answers. It has no time limit by default: it ends when every member who was online has answered, declined or gone offline, or when the node of this machine stops. `--timeout <ms>` makes it wait that long and no longer, at most 86400000 ms, for the answers. Members that have not replied by then are shown as `timed out`. They are not told, and finish their answers. The instruction that agents get does not use this option. |
| `harness-collab init --owner <name>` | Create a network and link this harness to it. |
| `harness-collab join <code> --owner <name>` | Link this harness to an existing network. |
| `harness-collab up --session <id>` | Run the node. It stays in the foreground until stopped. |
| `harness-collab status --wait-online <ms>` | The same report, after waiting up to that long for the node to be online. `--wait-peers <ms>` then waits for a member to appear, and is skipped when the node is still offline. |
| `harness-collab whoami` | Show the owner name and fingerprint. `--detect` suggests a name from git. |
| `harness-collab context` | Print the instruction that a session of a linked harness starts with. Prints nothing where there is no link. |
| `harness-collab hook <event>` | What Claude Code triggers when a session starts and ends. It reads the details of the event from its standard input. |
| `harness-collab leave` | What `/harness-collab:disconnect` runs. |

## Exit codes

`0` is success, `1` is a failure, and `2` is wrong usage. `ask`, `context` and `hook` run inside a session and must not disturb it, so they exit with `0` whatever fails. The one exception is `ask` with a question that starts with `-`: it is refused with `2`, and nothing is sent, because it is probably a mistyped option. To ask it anyway, put `--` before it. On a Node.js that is too old, every command exits with 1, and the hooks' entry point with 0.

## Configuration

Linking creates `.claude/harness-collab.local.json` in your harness. It holds no secrets and is ignored by git locally. You may edit six fields. The last four are limits on answering, and none is set by default:

| Field | Effect |
| --- | --- |
| `exclude` | More patterns the responder may not read, at any depth, such as `["customers/**", "*.csv"]`. |
| `model` | The model that answers, as `claude` accepts it, such as `"sonnet"`. Not set by default, which means Haiku. |
| `maxUsdPerHour` | The most that answering may cost in any 60 minutes, for all members together, in USD: a number of at least 0.01, without quotes. `harness-collab limit` writes it. |
| `maxQuestionsPerMemberPerHour` | The most questions from each member in any 60 minutes. The next ones are declined as `rate_limited`, and a member that goes on after 20 refusals is disconnected. A whole number from 1 to 10000. |
| `maxConcurrentAnswers` | The most answers being written at the same time, for all members together. Further questions wait. A whole number from 1 to 100. |
| `maxAnswerSeconds` | How long one answer may take. After that the run is stopped, and the question is declined as `responder_error`. A whole number from 1 to 86400. |

Changes apply to the next question, with no restart. Keep the other fields and the JSON valid, or the harness stops answering.

With a spending limit, questions are declined as `rate_limited` once the last 60 minutes have cost that much. Each answer is given what is left of it, so further questions wait until that answer is finished: in practice, one answer is written after another. If it cost less, the next question gets the rest. If an answer hangs, everybody waits, so consider `maxAnswerSeconds` as well.

Up to 100 more questions wait, for these two limits and for all members together, and the next ones are declined as `busy`. A question that waits stays there until its turn comes or its asker goes offline. An answer that was begun is stopped when its asker goes offline, unless there is a spending limit: then it is finished, so that its real cost is counted.

Each question keeps the limits that were set when it arrived, also while it waits. Later questions wait behind it, even if you remove a limit meanwhile. Answers that are already being written are not stopped by a change. To apply a change to everything at once, disconnect and connect again. `maxQuestionsPerMemberPerHour` also counts the questions of the last hour that came before you set it.

If the value of a limit is not valid, every new question is declined until you fix it, and `harness-collab status` shows [a warning](troubleshooting.md#maxusdperhour-is-not-a-number-of-at-least-001-questions-are-being-declined). Questions that were already waiting are still answered, under the limits they arrived with. After editing the file by hand, run `harness-collab limit` to see what the harness will apply: a misspelled field name means no limit. What it means to have no limits is in the [security notes](security.md#known-limits).

Patterns are relative to the harness: no leading `/` or `~`, no `.` or `..` segments, no `//`, no parentheses. While one of them [cannot be applied](security.md#what-a-peer-cannot-do), every question is declined, and `harness-collab status` shows a warning. The [exact rules](troubleshooting.md#exclude-entry-1-cannot-be-applied-questions-are-being-declined) are in the troubleshooting page. Your patterns add to the [default deny list](security.md#what-a-peer-cannot-do), which cannot be shortened.

| Environment variable | Effect |
| --- | --- |
| `HARNESS_COLLAB_HOME` | Where keys, invite code and log are kept. Default: `~/.config/harness-collab`, or under `$XDG_CONFIG_HOME` when that is set. Both must be absolute paths, or they are ignored. |

Set it for every session of the harness, or they will not find each other.
