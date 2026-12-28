---
name: disconnect
description: Leave the network and remove everything this plugin added to the harness.
disable-model-invocation: true
allowed-tools: Bash(harness-collab *)
---

1. Run `harness-collab leave`.
2. Relay exactly what it reports as removed. Mention that the plugin itself stays installed, that the invite code keeps working for the teammates who remain, and that joining again later creates a new identity. If it printed a warning, relay the warning exactly and say what is left to do by hand.
