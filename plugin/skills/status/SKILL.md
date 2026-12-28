---
name: status
description: See whether this harness is online and which teammates' harnesses your agent can reach.
disable-model-invocation: true
allowed-tools: Bash(harness-collab *)
---

Run `harness-collab status` and relay the result in a few lines: owner, network, whether this machine is online and which session is responsible, peers online, known members with any "new member" marks, the spending line, and the limits line if there is one. Relay any warning it prints exactly.
