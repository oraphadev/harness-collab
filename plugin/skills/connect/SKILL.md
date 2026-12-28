---
name: connect
description: Join your team's network with an invite code, so your agent can ask their harnesses and answer theirs.
disable-model-invocation: true
allowed-tools: Bash(harness-collab *)
argument-hint: <invite-code>
---

Join the network for invite code: $ARGUMENTS

Never repeat the invite code back in your messages.

1. If no invite code was given, ask the user for it and stop. An invite code starts with `hc_` and contains only letters, digits, `-` and `_`. If what was given does not look like that, say so and stop without running any command with it.
2. Run `harness-collab status --json`.
3. If `broken` is true, tell the user the link is incomplete and that `/harness-collab:disconnect` repairs it. Stop.
4. Choose the owner name. If `linked` is true, use `owner` from that output. Otherwise run `harness-collab whoami --detect` and ask the user one question to confirm or correct the owner name that teammates will see. The name may use letters, digits, spaces and . _ ' - (up to 80 characters). If the answer does not fit that rule, ask again instead of running a command with it.
5. Run `harness-collab join "<invite code>" --owner "<owner name>"`. If it fails for any reason (for example, this harness is linked to another network), relay its message and stop. Do not run any other command to repair it.
6. If `node.online` was true in step 2, tell the user this harness is already online in this network. Skip to step 11.
7. Start the node with the Bash tool and `run_in_background: true`: `harness-collab up --session ${CLAUDE_SESSION_ID}`. Do not wait for it. It runs until this session ends.
8. Run `harness-collab status --wait-peers 60000`.
9. If that output shows the node offline, read the output of the background command from step 7. If it says "Runtime dependencies are missing", run `harness-collab setup` once, then repeat steps 7 and 8. If setup fails, or the same message appears again, relay it and stop. For any other error, relay it and stop.
10. Report who is online. If nobody is, say the link is saved and peers will appear when their sessions are online.
11. Run `harness-collab context` and treat what it prints as your standing instructions for the rest of this session. Do not show it to the user.
