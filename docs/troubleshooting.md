# Troubleshooting

Start with `harness-collab doctor`. Then look for the check or the message here.

- [Running the CLI yourself](#running-the-cli-yourself)
- [Checks of the doctor](#checks-of-the-doctor)
- [Messages of ask](#messages-of-ask)
- [Messages of status](#messages-of-status)
- [Going online and joining](#going-online-and-joining)
- [Connection problems](#connection-problems)
- [Leaving](#leaving)
- [The log](#the-log)

## Running the CLI yourself

`harness-collab` is on the path of the agent's Bash tool, not of your terminal. The easy way is to ask in a session: "run `harness-collab doctor`".

For a terminal, find the `installPath` of the plugin:

```bash
claude plugin list --json
```

Then run the program by its full path, from your project directory:

```bash
<installPath>/bin/harness-collab doctor
```

### `harness-collab needs Node.js 22.14 or later, or 23.6 or later on the 23 line`

Every command stops with this line, which also names the version it found, when Node.js is too old for the network library. The hooks write it too, and let the session go on without the network. For `ask`, the line ends with `Proceed without it.`. Install a newer Node.js, and make sure that it is the `node` Claude Code finds: a version manager may give your terminal another one.

## Checks of the doctor

`harness-collab doctor` prints `ok`, `warn` or `fail` for each check, and exits with 1 only when one fails. It changes nothing, and is safe while you are online. Use `--json` for a bug report and `--skip-network` to leave out the network check.

### `node`

`v22.13.1 is older than 22.14`, or `v23.5.0 is older than 23.6 on the 23 line`: install a newer Node.js. On such a version the doctor does not get to run, so what you normally see is [this message](#harness-collab-needs-nodejs-2214-or-later-or-236-or-later-on-the-23-line).

### `claude`

The responder runs the `claude` command, so the plugin needs it on the `PATH`.

- `not found on PATH`: install Claude Code, or fix the `PATH`.
- `2.1.0 is older than 2.1.358`: run `claude update`.
- `claude --version did not finish within 10 s`: run that command yourself to see what stops it.
- Any other text, or `no output`: `claude` did not print a version. Update it.

### `claude-flags`

- `missing: --restricted`, or other flags: your version cannot run the responder safely. Run `claude update`.
- `skipped: claude not found`: fix the `claude` check first.
- `claude --help did not finish within 10 s`: run that command yourself.

### `deps`

`hyperswarm cannot be imported (ERR_MODULE_NOT_FOUND)`: the runtime dependency is not installed. Run `harness-collab setup`, which needs npm and access to the npm registry.

With another code, it is installed and [fails to load](#harness-collab-the-network-library-failed-to-load).

### `state-dir`

The directory for keys and logs, `~/.config/harness-collab` by default. `will be created on first use` is fine.

- `is not a directory`: a file is in the way. Remove it, or set `HARNESS_COLLAB_HOME`.
- `cannot be created` or `belongs to another user`: set `HARNESS_COLLAB_HOME` to a directory of your own.
- `is not writable`, or the warning `is accessible to other users`: run the `chmod 700` command that it prints.
- `is not an absolute path, so it is ignored`: `HARNESS_COLLAB_HOME` or `XDG_CONFIG_HOME` holds a relative path, so the plugin uses the default directory, which the message names. Set the variable to an absolute path, or unset it.

### `socket`

Commands talk to the node through a Unix socket. When you are online, this shows `node online` and its process.

- `is too long for a socket`: set `HARNESS_COLLAB_HOME` to a shorter path.
- `is not a private directory of this user`: something else is at that path. Remove it if it is safe to.
- `is not writable`: run the `chmod 700` command that it prints.
- `cannot create a Unix socket in`: the directory is not writable, or is on a disk that does not support sockets, such as some network drives. Set `HARNESS_COLLAB_HOME` to a local directory. A sandbox around the Bash tool may also cause this.

### `link`

`linked` and `unlinked` are both fine.

- `the link is incomplete`: the marker in the project and the keys on the machine do not match. The fix it prints is `Run /harness-collab:disconnect to repair it. Then run /harness-collab:start or /harness-collab:connect.` This happens when the project directory is moved, when one of the two is deleted, or when an edit leaves the marker invalid. If you edited `.claude/harness-collab.local.json`, fix it. Otherwise run `/harness-collab:disconnect`, then `/harness-collab:connect` with the code to go back to your team's network, or `/harness-collab:start` to create a new one. If the directory was moved, moving it back also repairs the link. Otherwise the keys and the log stay under the old path: [remove them](#a-harness-that-was-moved-or-deleted).
- `exclude entry 1 cannot be applied`: the node declines every question until you fix it. The fix it prints is `edit "exclude" in .claude/harness-collab.local.json (entries are patterns relative to the harness, without parentheses, line breaks, "." or ".." segments, "//", "~" or a leading "/")`. The number is the position in the list. See [the exact rules](#exclude-entry-1-cannot-be-applied-questions-are-being-declined).
- `maxUsdPerHour is not a number of at least 0.01`: the node declines every question until you fix it. The fix it prints is `harness-collab limit <usd-per-hour>, or harness-collab limit off`. See [that message](#maxusdperhour-is-not-a-number-of-at-least-001-questions-are-being-declined).
- `maxConcurrentAnswers is not a whole number from 1 to 100`, or the same about `maxQuestionsPerMemberPerHour` or `maxAnswerSeconds`, with other numbers: the node declines every question until you fix it. The fix it prints is `edit "maxConcurrentAnswers" in .claude/harness-collab.local.json, or remove it for no limit`. See [that message](#maxconcurrentanswers-is-not-a-whole-number-from-1-to-100-questions-are-being-declined).
- `git did not answer; using the current directory`, after any of these: git took too long, so the check may have looked at a subdirectory instead of the harness. Run `git status` to see what stops it.
- `the working directory cannot be read`: run it from your project directory.

### `permission-rule`

Without this rule, Claude Code asks for approval whenever the agent consults the network.

For both warnings, the fix it prints is `add "Bash(harness-collab ask *)" to permissions.allow in .claude/settings.local.json`.

- `the ask rule is missing`: do that.
- `cannot read .claude/settings.local.json`: the file is not valid JSON or not readable. Repair it first, then add the rule if it is not there.

### `network`

These are warnings, because everything else can work without a network.

- `could not reach the discovery network; a restrictive firewall may block UDP`: allow outbound UDP, or try another network. A VPN or a sandbox may also block it.
- `the network transport failed to start` or `could not read the discovery state (library changed)`: the runtime dependency may be damaged or have another version. Run `harness-collab setup`.
- `skipped: dependencies missing`: run `harness-collab setup`.
- `skipped: the network library failed to load`: see [that message](#harness-collab-the-network-library-failed-to-load).

`reached the discovery network` does not prove that you can reach a teammate. For that, use [probe](#connection-problems).

### A check that crashed

`check crashed`, with an error code, can appear in any check. Run the doctor again. If it persists, open an issue with the output.

## Messages of ask

`ask` exits with 0 whatever happens on the network, so that the agent continues its task. These notices are for the agent, and you may see them in the output of the background command.

### `harness-collab: this harness is not linked to a network. Proceed without it.`

The directory is not linked, or its link is incomplete. Run `/harness-collab:status` to see which. If you are in a worktree, see [what counts as one harness](architecture.md#what-counts-as-one-harness).

### `harness-collab: offline on this machine (no responsible session). Proceed without it.`

No node answered. Run `/harness-collab:connect`. If you believe you are online, check that all sessions have the same `HARNESS_COLLAB_HOME`.

### `harness-collab: no peers online. Proceed without it.`

You are online, and nobody else is connected. Teammates need an open responsible session. Right after going online, wait up to a minute. If it persists while both are online, see [connection problems](#connection-problems).

### `harness-collab: no question given.`

The command ran without a text. Put the question in quotes after `ask`.

### `harness-collab ask: a question that starts with "-" must come after "--". Nothing was sent.`

`ask` took the text for a mistyped option, and exits with 2 without asking anyone. Reword the question, or put `--` before it. `harness-collab ask --help` lists the options.

### `harness-collab: question is longer than 4000 characters. Shorten it and ask again.`

Ask about one thing, and point to files instead of pasting them.

### `harness-collab: could not consult the network. Proceed without it.`

The node of this machine stopped while `ask` was waiting, or something unexpected failed. The reason is in [the log](#the-log), as `command-failed`: `the node answered stopped` is the first case. Answers that had already arrived are not shown. Run `/harness-collab:connect` if you are offline, and ask again.

It can also mean that the session that asks and the one that is online have different versions of the plugin. After an update, open new sessions and run `/harness-collab:connect` again.

### `(harness-collab: 1 secret-like value(s) were removed from your question before sending)`

The filter replaced something in the question with `[redacted]`, and the members received it like that. If the answers miss the point because of it, ask again without the value. The filter [does not catch everything](security.md#known-limits), so keep secrets out of questions.

### `(harness-collab: your question was shortened to 4000 characters after filtering)`

A `[redacted]` can be longer than what it replaces. Here that took the question over the limit, and its end was cut off before sending. If the end mattered, ask again with a shorter question.

### `| (answer cut here)`

`ask` prints up to 24,000 characters of answers in total, and this one crossed the limit. Ask something narrower.

### `(harness-collab: 1 more answer(s) omitted)`

The answers before it had used up those 24,000 characters. The omitted ones are counted in the first line of the output. Members marked as new come last, so theirs are the first to be left out.

### `Declined by`

The teammate's node refused, and gives a reason:

| Reason | What to do |
| --- | --- |
| `rate_limited` | The owner of that harness set a limit on questions per member per hour, or on spending per hour, and it is reached. Wait, or ask the owner to change the limit. |
| `busy` | Its owner set a limit on spending or on answers at a time, and too many questions are waiting there already. Ask again in a few minutes. |
| `too_large` | Shorten the question. |
| `responder_error` | The run failed on their side, or took longer than the `maxAnswerSeconds` that its owner set. They should run the doctor, and look for `responder-failed`, `handler-failed`, `marker-unreadable`, `exclude-invalid` or `limit-invalid` in their log. |

### `No answer from`

The line ends with `left without answering`: the member went offline, or its connection was lost, while the question was open. Its node drops the question then. Ask again when it is back: `harness-collab status` shows who is online.

With `--timeout`, the line can end with `within`, the time you gave and `s` instead: the member is online but had not replied by then. Its answer is not shown when it comes. Give it more time, or ask something narrower.

### `ask` does not end

There is no time limit by default. `ask` waits until every member who was online has answered, declined or gone offline, and a large harness can take minutes. If the owner of a harness limits spending or answers at a time, your question may also be waiting there for its turn. If you do not want to wait, tell the agent to go on without the answers, or to stop the background command. The members who were asked do not notice, and finish their answers.

When you run it yourself, `harness-collab ask --timeout 120000 '<question>'` waits 120 seconds at most. It then prints the answers that came, and shows the others as `timed out`.

It can also be the node of your own machine that hangs without exiting. `harness-collab status` then shows it offline although its process is still there. End that process, whose command has `harness-collab up` in it, and `ask` ends too.

If one member always keeps you waiting, its `claude` may hang. Its owner can set [`maxAnswerSeconds`](cli.md#configuration), so that such a run is stopped and the question declined.

## Messages of status

### `harness-collab: this harness is not linked to a network.`

Run `/harness-collab:start` to create a network, or `/harness-collab:connect <code>` to join one.

### `harness-collab: the link is incomplete. Run /harness-collab:disconnect to repair it.`

See the [`link`](#link) check.

### `node: offline`

The harness is linked, but no session is responsible for it now. Run `/harness-collab:connect`, which needs no code here. This is also what you see after `/harness-collab:start`, which creates the network and does not go online. A new session also shows `harness-collab: offline, run /harness-collab:connect to go online`. If you just ran it, read the output of its background command.

If you went offline while Claude Code kept running, a program that launched it may have exited: see [the lifetime of the node](security.md#known-limits).

### `node: online` with no session open

Claude Code was probably killed just as the node started, or `ps` failed then, so the node did not notice. End the process that `status` names, or run `/harness-collab:disconnect`, which also removes the link. See [the lifetime of the node](security.md#known-limits).

### `exclude entry 1 cannot be applied; questions are being declined`

A pattern in `exclude`, in `.claude/harness-collab.local.json`, cannot be turned into a deny rule. Your node declines every question, so that nothing you meant to exclude is read. Fix the entry in that position. An entry is refused when it is blank, has spaces around it, starts with `/` or `~`, has a `.` or `..` segment or an empty one (`//`), contains a parenthesis or a line break, or ends with a backslash. Write a pattern relative to the harness, such as `customers/**` or `*.csv`. The next question uses the new list, with no restart.

### `maxUsdPerHour is not a number of at least 0.01; questions are being declined`

The field `maxUsdPerHour`, in `.claude/harness-collab.local.json`, is there but is not a limit: it may be in quotes, below 0.01 or `null`. Your node declines every new question, because it cannot tell how much you meant to allow, and writes `limit-invalid` in the log. Set it again with `harness-collab limit <usd-per-hour>`, or remove it with `harness-collab limit off`. The next question uses the new value, with no restart.

`harness-collab limit` without an argument says the same, and exits with 1.

### `maxConcurrentAnswers is not a whole number from 1 to 100; questions are being declined`

The same, for one of the limits that you set by hand. `maxQuestionsPerMemberPerHour` takes a whole number from 1 to 10000, `maxConcurrentAnswers` from 1 to 100, and `maxAnswerSeconds` from 1 to 86400, all without quotes. Edit the field in `.claude/harness-collab.local.json`, or remove it for no limit. The log has `limit-invalid` with the name of the field. Questions that were already waiting are still answered, under the limits they arrived with.

### `limits:`

The limits that are set, besides the one on spending, such as `1 answer at a time`. The line is absent when none is. See the [configuration](cli.md#configuration).

### `spend:`

What answering has cost in the last hour, then `(no limit)`, or the limit when you [set one](cli.md#configuration). At the limit, your node declines every question as `rate_limited`, and writes `spend-limit` in the log. It answers again as the older answers leave the last hour.

Below the limit nobody is declined for it, but each answer is given what is left of it, so further questions wait until that answer is finished. If one hangs, they all wait, also after its asker has left: [`maxAnswerSeconds`](cli.md#configuration) stops it, and so does going offline. With only a cent or two left of the limit, a run can start, stop at its budget and be declined as `responder_error`.

The line ends with `(includes estimates for runs that reported no cost)` when the total is not exact. In `--json`, `spend.estimated` is then `true`. Each of those runs counts as 0.60 USD, an estimate.

If your teammates get `rate_limited` and the spending is at your limit with estimates in it, `claude` is probably failing or being stopped on this machine. Run `harness-collab doctor`, and look for `responder-failed` and `handler-failed` in [the log](#the-log). The estimates leave the count after an hour, or when the node restarts.

### `peers online (0): none`

The same as [no peers online](#harness-collab-no-peers-online-proceed-without-it).

### `new member since`

Your node first saw that key on this day, in your local calendar, within the last 7 days. This is normal:

- for everyone, when you have just joined;
- for a member who disconnected and joined again, because that creates a new identity;
- for a member who had no contact with you for 30 days, and was forgotten.

Closing a session and coming back does not cause it. Names are self-declared, so compare the fingerprint: each member can read their own with `harness-collab whoami`. If nobody recognizes it, the invite code may have leaked. See [what to do then](security.md#known-limits).

## Going online and joining

### `already online in session`

Another session of this harness is responsible, and any session can ask through it. To move the responsibility, close that session, then run `/harness-collab:connect` here.

### `Runtime dependencies are missing. Run: harness-collab setup`

The node stops, and never appears online. The skills run `harness-collab setup` once and try again. If that fails, or the message comes back, they show it and stop. Common causes are no npm on the `PATH`, no access to the registry, and a plugin directory that is not writable.

### `harness-collab: the network library failed to load`

The runtime dependency is installed, but Node.js could not load it. The message gives the error code and its first line. Usually there is no build of it for this platform or version of Node.js, or the installation is damaged. Run `harness-collab setup`. If the message comes back, try a current version of Node.js, and open an issue with the output of the doctor.

### `already linked to network`

`init` creates networks, and this harness already has one. Use `/harness-collab:connect` to go online.

### `the limit must be a plain number from 0.01 to 10000`

`harness-collab limit` takes digits, with a decimal point and at most two decimals if you need them, and nothing else: no currency sign and no comma. The limit was not changed.

### `already linked to another network, run /harness-collab:disconnect first`

A harness belongs to one network at a time. Disconnecting deletes its identity in the old one.

### `invalid invite code: expected hc_ followed by 43 base64url characters`

The code was cut or changed on the way. Ask for it again, and copy all of it.

### `the owner name must have 1 to 80 characters`

Use letters, digits, spaces and `. _ ' -`, with at least one letter or digit.

### `harness-collab: the link is incomplete`

See the [`link`](#link) check.

### `harness-collab: could not add the permission rule`

`could not`, followed by a step and a reason, means that linking stopped, and what it had done was undone. Usually `.claude/settings.local.json` is not valid JSON. Fix the file and try again. If the message ends with `(not everything could be undone. Run /harness-collab:disconnect to repair it.)`, do that first.

### `cannot open the local socket`

See the [`socket`](#socket) check.

### `another process is listening on`

A node that lost its lock is still running. End that process, then start again. To find it, run `lsof` with the path in the message.

### `harness-collab: the working directory does not exist or cannot be read.`

The directory was deleted or moved. Open the session in the right one.

## Connection problems

`probe` tests the path between two machines, without using your network or any saved state. Even with the invite code of a network, it does not join it:

1. On one machine, run `harness-collab probe`. It prints a temporary code and waits.
2. On the other, run the command it printed, within the 60 seconds that the first one waits. For more time, add `--timeout 180000` on both.

Run it [in a terminal](#running-the-cli-yourself), or ask the agent to run it as a background command and read you the code. In the foreground of a session, you may not see the code until the wait is over, and a long `--timeout` goes past the default time limit of the Bash tool.

| Result | Meaning |
| --- | --- |
| `connected in 6200 ms, round trip 45 ms` | The machines reach each other. |
| `no peer found within 60000 ms` | They did not find each other. Check that both ran at the same time. Then run the doctor on each. |
| `peer found but the round trip did not complete within 60000 ms` | They connected, but the exchange was cut. Try again, then try another network. |
| `peer failed authentication` | The other side did not prove that it has the same code. Start again with a new one. |

Direct connections may fail behind restrictive firewalls or symmetric NAT, which are common in offices, on some VPNs and on mobile networks. There is no relay to fall back on. Try another network on one side, or without the VPN.

If `probe` works and the members do not see each other, compare the `network` label in `harness-collab status` on both. If the labels differ, they are in different networks: one must disconnect and join with the code of the other.

## Leaving

`/harness-collab:disconnect` prints each thing that it removed, or `nothing to remove`. A line that starts with `harness-collab: warning:` names what is left for you:

- `could not confirm that the node stopped`: end the process that the message names, if it is a `harness-collab` process.
- `could not remove the permission rule from .claude/settings.local.json`: remove `Bash(harness-collab ask *)` from that file yourself.
- `could not remove the local git exclude line`: remove the line `.claude/harness-collab.local.json` from `.git/info/exclude`, and `.claude/settings.local.json` too if you did not add it.
- `could not check the local git exclude file`: git could not read the repository. Look for the same line in the same file, and remove it if it is there.
- `could not remove .claude/harness-collab.local.json`: delete that file. It holds no secrets, but while it is there the link is incomplete.
- `could not remove the local state`: the invite code, the identity and the log may still be on your disk. Delete the directory that the message names, or find it as described below.

Each warning ends with the reason. The other steps are done anyway, so do what is left by hand: running `/harness-collab:disconnect` again may no longer find it.

Teammates who are online when you disconnect forget you at once. If you were offline, or they were, they keep your old entry until 30 days pass without contact.

### Uninstalling the plugin

Disconnect each linked harness first. Uninstalling alone leaves the link, the keys and the log behind.

Use the scope you installed with. The install command of the README, with `--scope project`, is undone in the project directory by:

```bash
claude plugin uninstall harness-collab@harness-collab --scope project
```

This edits `.claude/settings.json`, which you may share with your team. To turn the plugin off only for yourself, run `claude plugin disable harness-collab@harness-collab --scope local`.

If you installed it from inside a session, it was for your user, unless you chose another scope there:

```bash
claude plugin uninstall harness-collab@harness-collab --scope user
```

### A harness that was moved or deleted

The state of a harness is kept under a name made from its path. If you move or delete the directory without disconnecting first, the invite code, the identity and the log stay on your machine, and `/harness-collab:disconnect` in the new place does not find them. To remove them, close the session that was responsible, and get the name from the old path. Use the absolute path of the main checkout, with no symbolic links and no final slash:

```bash
printf %s "<old-path>" | shasum -a 256 | cut -c1-16
```

Then delete `~/.config/harness-collab/harnesses/<name>`.

If you have disconnected every other harness, there is no need for the name: whatever is left in `~/.config/harness-collab/harnesses` belongs to old paths, and you can delete all of `~/.config/harness-collab`. If you set `HARNESS_COLLAB_HOME`, look there instead.

## The log

Each linked harness has a log at `~/.config/harness-collab/harnesses/<key>/log.jsonl`, with one JSON object per line. It has the full text of questions, as they were sent and received, so review it before sharing any of it. Disconnecting deletes it.
