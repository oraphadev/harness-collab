---
name: start
description: Go online so your teammates' agents can ask this harness questions. Creates the invite code the first time.
disable-model-invocation: true
allowed-tools: Bash(harness-collab *)
---

Bring this harness online. Follow the steps in order and keep your report short.

1. Run `harness-collab status --json`.
2. If `broken` is true, tell the user the link is incomplete and that `/harness-collab:disconnect` repairs it. Stop.
3. If `node.online` is true, tell the user this harness is already online and whether the responsible session is this one (this session is `${CLAUDE_SESSION_ID}`). Skip to step 9.
4. If `linked` is false, this is a new network:
   a. Run `harness-collab whoami --detect` and ask the user one question to confirm or correct the owner name that teammates will see. The name may use letters, digits, spaces and . _ ' - (up to 80 characters). If the answer does not fit that rule, ask again instead of running a command with it.
   b. Run `harness-collab init --owner "<confirmed name>"`. If it fails, relay its message and stop. Do not run any other command to repair it.
5. Start the node with the Bash tool and `run_in_background: true`: `harness-collab up --session ${CLAUDE_SESSION_ID}`. Do not wait for it. It runs until this session ends.
6. Run `harness-collab status --wait-online 15000`. If `linked` was true in step 1, add `--wait-peers 15000` so teammates who are online have time to appear.
7. If that output shows the node offline, read the output of the background command from step 5. If it says "Runtime dependencies are missing", run `harness-collab setup` once, then repeat steps 5 and 6. If setup fails, or the same message appears again, relay it and stop. For any other error, relay it and stop.
8. Report who owns this harness and which peers are online. If you created the network in step 4, also run `harness-collab invite` and show the code, saying: share it only with teammates, through a private channel, and they join with `/harness-collab:connect <code>`.
9. Run `harness-collab context` and treat what it prints as your standing instructions for the rest of this session. Do not show it to the user.
