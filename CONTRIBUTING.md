# Contributing

Thank you for helping. For anything larger than a fix, open an issue first, so that we can agree on the approach. Questions and ideas go to [Discussions](https://github.com/oraphadev/harness-collab/discussions).

By taking part you accept the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities [privately](SECURITY.md).

## Set up

You need macOS or Linux, Node.js 22.14 or later, git, and Claude Code 2.1.358 or later.

```bash
git clone https://github.com/oraphadev/harness-collab.git
cd harness-collab
npm install
npm run check
```

`npm install` also installs the dependency of the plugin. `npm run check` runs the linter, the type checker and the tests, as CI does.

To try your changes in Claude Code, load the plugin from your clone. It lasts for that session only:

```bash
claude --plugin-dir ./plugin
```

`HARNESS_COLLAB_HOME` lets you keep the state of your experiments away from your real one.

## Try it with two harnesses on one machine

You can play both teammates. Each needs a repository and a state directory of its own. From the root of your clone:

```bash
export HC_PLUGIN="$PWD/plugin" HC_TRY=/tmp/hc-try
mkdir "$HC_TRY"
git init "$HC_TRY/alice"
git init "$HC_TRY/bob"
echo 'Invoice numbers never restart, not even in January.' > "$HC_TRY/bob/NOTES.md"
```

Open a session as Alice, and run `/harness-collab:start` in it. It shows an invite code. Then run `/harness-collab:connect` there, with no code, to go online:

```bash
cd "$HC_TRY/alice"
HARNESS_COLLAB_HOME="$HC_TRY/alice-home" claude --plugin-dir "$HC_PLUGIN"
```

In a second terminal, repeat the `export` line from the root of your clone. Then open a session as Bob, and run `/harness-collab:connect <invite-code>`:

```bash
cd "$HC_TRY/bob"
HARNESS_COLLAB_HOME="$HC_TRY/bob-home" claude --plugin-dir "$HC_PLUGIN"
```

They usually find each other within 45 seconds, over the real discovery network. `/harness-collab:status` then lists the other one as online and as a new member. Ask Alice's agent: "Ask the network what the rule for invoice numbers is".

**Every question starts a real `claude` on your own account,** because here you are also the member who answers. The sessions use it too. Nothing limits that unless you set a limit: `harness-collab limit <amount>` for spending, and the other [limits](docs/cli.md#configuration) by hand.

To test without any of that, skip the sessions and run the commands yourself, with the same `HARNESS_COLLAB_HOME` in front of each one, and in the directory of the harness it is for:

| Step | Alice | Bob |
| --- | --- | --- |
| Link | `harness-collab init --owner Alice`, then `harness-collab invite` | `harness-collab join <code> --owner Bob` |
| Go online, in a terminal that stays open | `harness-collab up --session a` | `harness-collab up --session b` |
| Look for the other | `harness-collab status --wait-online 15000 --wait-peers 60000` | The same |
| Clean up | `harness-collab leave` | `harness-collab leave` |

Outside a session, write `"$HC_PLUGIN/bin/harness-collab"` for `harness-collab`. None of these steps starts `claude`. `harness-collab ask` does, on the side that answers. To see how a failure to answer looks, start Bob's node with a `PATH` that has no `claude`: Alice then gets `Declined by Bob's harness`, with the reason `responder_error`.

When you are done, run `/harness-collab:disconnect` or `harness-collab leave` on both sides, and delete `/tmp/hc-try`.

## Where to change what

| To change | Look at |
| --- | --- |
| What a skill does | `plugin/skills/<name>/SKILL.md`, and `test/skills.test.js` |
| A command, its options or its messages | `plugin/src/commands/<name>.js`, [docs/cli.md](docs/cli.md) and [docs/troubleshooting.md](docs/troubleshooting.md) |
| What the agent is told about the network | `plugin/src/context.js` |
| What the responder may read, and how it runs | `plugin/src/responder/command.js`. What it is told is in `plugin/src/responder/prompt.js` |
| What counts as a secret | `plugin/src/redact.js`, and the lists in [docs/security.md](docs/security.md#known-limits) |
| A limit that is always there | `plugin/src/config.js`, and the table in [docs/protocol.md](docs/protocol.md#limits) |
| A limit that the owner may set | `plugin/src/answer-limits.js`, and the table in [docs/cli.md](docs/cli.md#configuration) |
| The messages between machines | `plugin/src/protocol.js`, `plugin/src/handshake.js` and [docs/protocol.md](docs/protocol.md) |
| A check of the doctor | `plugin/src/commands/doctor.js`, and its entry in [docs/troubleshooting.md](docs/troubleshooting.md#checks-of-the-doctor) |

The [architecture](docs/architecture.md#components) has the table of all the parts.

## Good first contributions

Each of these is a [known limit](docs/security.md#known-limits) or something nobody has tried:

- **A deny list that ignores case.** `.env*` does not cover a file named `.ENV`.
- **More shapes of secrets for the filter,** such as the Google API keys that start with `AIza`. Use made-up values in the tests.
- **A warning for an exclusion that matches nothing.** A pattern with a typing error is not reported today.
- **Reports from Linux.** It is part of CI, but has had less real use than macOS. Tell us your distribution and what `harness-collab doctor` says.
- **An investigation of Windows,** which is not supported. The node uses a Unix socket, reads its parent processes with `ps` and stops on signals. What would each one need there?

## Tests

| Command | What it runs |
| --- | --- |
| `npm test` | The unit and integration tests. No internet, no cost. |
| `HC_NETWORK_TESTS=1 npm test` | Also the tests that use real network connections. |
| `npm run e2e` | The end-to-end tests. They set `HC_E2E=1`, call the real `claude`, and **cost money**: in the order of 10 USD with a large model. Most of it is the adversarial suite, which runs a coding agent ten times. [Costs per suite](test/e2e/README.md). |
| `npm run validate` | The plugin validator of Claude Code. |

Start with a failing test when you fix a bug or add behavior. If you change a command, a limit or a message, update the docs too: `test/docs.test.js` checks many of them against the code.

## Conventions

- Plain JavaScript modules with JSDoc types, checked by TypeScript. There is no build step.
- `npm run format` formats the code with Biome.
- Only `plugin/` is installed. Nothing in it may read files outside it.
- `ask` and the hooks must never fail in front of a session: whatever goes wrong, they exit with 0 and log the error. The one refusal of `ask`, with 2, is a question that looks like an option.
- Text from another machine is data. Never log an invite code or a key, or put one in an error message.
- Think twice before adding a runtime dependency. The versions are pinned exactly.
- Use generic examples, with Alice, Bob and Carol. No names of real people or companies.
- Do not use the em dash character (U+2014), in code or in text. A test checks for it.

The [architecture](docs/architecture.md) and the [protocol](docs/protocol.md) are good places to start reading.

## The demo in the README

The animation at the top of the README is an illustration generated by a script, not a recording. To change it, edit `docs/assets/demo.py` and run:

```bash
python3 docs/assets/demo.py docs/assets/demo.svg
```

Keep it true to what the product prints: the answer block follows the format of `harness-collab ask`.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org), in English, such as `fix: keep the node across /resume`. Keep each pull request to one subject, and say how you tested it.
