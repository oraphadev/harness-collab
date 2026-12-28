# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[0.1.0]: https://github.com/oraphadev/harness-collab/releases/tag/harness-collab--v0.1.0
