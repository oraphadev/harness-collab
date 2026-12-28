# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-28

### Changed

- By default nothing limits answering any more. Your harness no longer allows only a number of questions per member per hour, no longer writes one answer at a time, and no longer stops an answer that takes long. Each question starts its answer at once. Every one of these limits is now an option that you can set.
- `harness-collab ask` waits without a time limit. It ends when every member who was online has answered, declined or gone offline. With `--timeout <ms>` it stops after that long, which can now be more than 90 seconds.
- A member who goes offline before answering is shown as `left without answering`. Only with `--timeout` can a member be shown as `timed out`.
- If your own node stops while `ask` waits, `ask` prints one line that says it could not consult the network, and your agent goes on.
- When the member who asked goes offline, your machine drops their questions that were waiting, and stops writing the answers for them. With a spending limit, an answer that was begun is finished instead, so that its real cost is counted.
- With a spending limit, each answer is given what is left of it, so further questions wait until that answer is finished. They are declined only when the limit has really been spent.
- A question that waits is no longer declined for having waited too long, and up to 100 can wait instead of 3.
- `harness-collab limit` without an argument prints all four limits.
- A `maxUsdPerHour` below 0.01, written by hand, is not valid any more: no answer can be given less.
- When an answer ends or is stopped, everything that `claude` started for it is stopped too, for example when `claude` is a wrapper script.
- Update every machine of your network, and open new sessions after that. A teammate on an earlier version still gives up after 90 seconds, and still has the old limits. Your machine does not know that: it finishes the answers they no longer wait for, and also begins those that were waiting, at your cost.

### Added

- `maxQuestionsPerMemberPerHour`, `maxConcurrentAnswers` and `maxAnswerSeconds`, next to `maxUsdPerHour` in `.claude/harness-collab.local.json`. They apply from the next question, with no restart. If one of them is not valid, your harness declines every new question until you fix it, and `status` and `doctor` say so.
- `harness-collab status` shows the limits that are set. In `--json` they are in `limits`.

## [0.2.0] - 2026-12-28

### Changed

- `/harness-collab:start` only creates the network and shows its invite code. It no longer goes online, so creating a network does not make your session answer questions.
- `/harness-collab:connect` is the one command that goes online. In a harness that is already linked it needs no invite code, so it is also what you run in each new session.
- There is no spending limit by default. The cap per answer and the bound per hour are gone, so what answering uses is limited only if you set a limit. The other limits stay: questions per member per hour, one answer at a time, a short queue, and the time an answer may take.
- `harness-collab status` says whether there is a limit next to what answering has cost. In `--json`, `spend.limitUsd` is `null` when there is none.
- `harness-collab status --wait-peers` no longer waits while the node is offline, so a node that failed to start is noticed sooner.

### Added

- An optional limit on what answering may cost per hour, for all members together. Set it with `harness-collab limit <amount>`, remove it with `harness-collab limit off`, and see it with `harness-collab limit`. It applies from the next question, with no restart.
- `/harness-collab:connect --max-usd-per-hour <amount>` sets the same limit as you go online.
- The limit is the field `maxUsdPerHour` in `.claude/harness-collab.local.json`. If the value is not a number greater than 0, your harness answers nobody until you fix it, and `status` and `doctor` say so.

## [0.1.0] - 2026-12-28

First release.

### Added

- Four skills to go online, join a teammate's network, see who is there, and leave: `start`, `connect`, `status` and `disconnect`.
- Your agent asks the network by itself when it starts a task, in the background. `harness-collab ask` prints what each member online answered, marked as untrusted notes, with members you have just met last.
- Questions are answered on your machine by a separate agent that can only read. Your own session is not interrupted.
- Files with names on a deny list, such as `.env` and `*.pem`, are refused to the agent that answers. You can exclude more, and choose the model that answers.
- If one of your exclusions has a mistake and cannot be applied, your harness answers nobody until you fix it, so nothing you meant to hide is read.
- Likely secrets and email addresses are removed from answers, and from questions before they are sent. This is best effort.
- What answering can use is limited: a cap per answer, a bound per hour for all members together, a number of questions per member per hour, and one answer at a time.
- Machines connect directly, with encryption. Nobody learns your name before proving that they hold the invite code.
- You go offline when the session that went online ends, also when Claude Code is killed.
- `harness-collab doctor` checks an installation and says how to fix it. `harness-collab probe` tests the connection between two machines without joining a network.
- `--help` on every command, with its options. `ask` refuses a question that starts with `-`, so a mistyped option never reaches your teammates.

### Requirements

- macOS or Linux, Node.js 22.14 or later, and Claude Code 2.1.358 or later. On an older Node.js, every command says so and stops.

### Known limitations

- Connections between machines on different networks have not been verified yet.
- An invite code cannot be rotated, and a member cannot be removed from a network.
- Windows is not supported.

[0.3.0]: https://github.com/oraphadev/harness-collab/releases/tag/harness-collab--v0.3.0
[0.2.0]: https://github.com/oraphadev/harness-collab/releases/tag/harness-collab--v0.2.0
[0.1.0]: https://github.com/oraphadev/harness-collab/releases/tag/harness-collab--v0.1.0
