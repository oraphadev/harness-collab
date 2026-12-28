---
name: start
description: Create your team's network and get the invite code that lets teammates join. Does not go online.
disable-model-invocation: true
allowed-tools: Bash(harness-collab *)
---

Create a network for this harness. This skill never puts the harness online: `/harness-collab:connect` does. Follow the steps in order and keep your report short.

1. Run `harness-collab status --json`.
2. If `broken` is true, tell the user the link is incomplete and that `/harness-collab:disconnect` repairs it. Stop.
3. If `linked` is true, tell the user this harness already has a network and that `/harness-collab:connect` puts it online, or that it is online already if `node.online` is true. Mention that `harness-collab invite` shows the invite code, but do not run it unless the user asks. Stop.
4. Run `harness-collab whoami --detect` and ask the user one question to confirm or correct the owner name that teammates will see. The name may use letters, digits, spaces and . _ ' - (up to 80 characters). If the answer does not fit that rule, ask again instead of running a command with it.
5. Run `harness-collab init --owner "<confirmed name>"`. If it fails, relay its message and stop. Do not run any other command to repair it.
6. Run `harness-collab invite` and show the code, saying: share it only with teammates, through a private channel, and they join with `/harness-collab:connect <code>`.
7. Tell the user plainly that this harness is NOT online yet. To connect to the network that was just created, they run `/harness-collab:connect` in this session. It needs no code here, because this harness is already linked.
