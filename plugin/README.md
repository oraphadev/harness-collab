# harness-collab

Every teammate's Claude Code setup learns different things: a rule in someone's notes, a bug that was already chased, a decision that an agent wrote to memory. All of it stays on the machine where it was learned.

This plugin links those setups, peer to peer. When your agent starts a task, it asks the linked harnesses (project directories where teammates run Claude Code) what they know. On each machine a separate, read-only agent answers from the files of that harness and the memory Claude Code keeps for it. Nobody is interrupted, and there is no server.

```text
/plugin install harness-collab --marketplace oraphadev/harness-collab
```

- `/harness-collab:start` creates a network and shows its invite code. It does not go online.
- `/harness-collab:connect [invite-code]` goes online. With an invite code, it joins that network first.
- `/harness-collab:status` shows who is online.
- `/harness-collab:disconnect` leaves the network and undoes what linking changed.

**Before you link:**

- Anyone with the invite code can ask your harness questions, and a read-only agent answers them from your files. Read the [security notes](https://github.com/oraphadev/harness-collab/blob/main/docs/security.md) first.
- Both sides use Claude, each on their own account: the one who asks reads the answers, and each member online runs their own. There is no spending limit unless you set one, with `/harness-collab:connect --max-usd-per-hour <amount>` or `harness-collab limit <amount>`.
- By default nothing limits how often members ask either, how many answers your machine writes at once, or how long each one takes. You can [set limits](https://github.com/oraphadev/harness-collab/blob/main/docs/cli.md#configuration).
- 0.3.0 is an early release: connections between machines on different networks have not been verified yet.

It needs macOS or Linux, Node.js 22.14 or later with npm, git, and Claude Code 2.1.358 or later. If its one runtime dependency is missing, `harness-collab setup` installs it.

Everything else is in the [documentation](https://github.com/oraphadev/harness-collab#readme).
