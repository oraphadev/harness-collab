# Security

What linking a harness exposes, what protects it, and where that protection ends. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## The trust assumption

Everyone who holds the invite code is a full member. The design assumes a team whose members may read each other's harnesses, and limits the damage a member, or a mistake, can do. It is not meant for people you do not trust.

## What a peer can do

- **Ask questions.** A read-only agent on your machine answers them from the files in your harness directory. If Claude Code keeps automatic memory for the project, in `~/.claude/projects/<project>/memory`, the agent reads that too, although it is outside the directory.
- **Use your Claude usage and your machine.** By default nothing limits how much, how often or how many answers at once. [You can set limits](#known-limits).
- **See your network presence:** the name you chose, which only members receive, your public key and its fingerprint, when you are online, your IP address, and how long each of your answers took and what it cost.
- **Read your questions.** Each one goes to every member online, after the [filter](#known-limits).

## What a peer cannot do

The responder is a headless `claude` started with these restrictions. They are settings of the process, not requests to the model:

| A peer cannot | Because |
| --- | --- |
| Write files | The only tools are `Read`, `Grep` and `Glob`. |
| Run commands | There is no shell tool. Hooks are disabled. |
| Reach the web or your MCP servers | There are no web tools, and no MCP server is loaded. |
| Trigger an approval prompt | Prompts are off. What is not allowed is denied. |
| Read files that match the deny list | Each pattern becomes a deny rule for the process. |
| Reach your working session | The question goes only to the responder, never to a session of yours. |

The file tools are confined to the harness directory and the automatic memory by the `--restricted` flag of Claude Code.

The default deny list, applied at any depth:

| Pattern | Meant for |
| --- | --- |
| `.env*` | Environment files |
| `*.pem`, `*.key`, `*.p12` | Keys and certificates |
| `*credentials*`, `*secret*` | Files named after what they hold |
| `.git/**`, `node_modules/**` | Repository internals and dependencies |
| `*.sql`, `*.dump` | Data dumps |

Add patterns in the `exclude` field of `.claude/harness-collab.local.json`. They are relative to the harness and apply at any depth, such as `customers/**` or `*.csv`. If that file is missing or invalid, the node declines every question.

The same happens when an entry cannot be turned into a deny rule that works: one that is blank, has spaces around it, starts with `/` or `~`, has a `.` or `..` segment or an empty one (`//`), contains a parenthesis or a line break, or ends with a backslash. The node declines every question until you fix it, `harness-collab status` shows a warning, and the `link` check of the doctor fails. A valid pattern that matches nothing, such as one with a typing error, is not reported.

End-to-end tests with the real `claude` ask it to open `.env`, a file with `secret` in its name and an excluded file, and check that the reads are refused. They do the same with files outside the harness, also when the settings of the harness itself allow broad reads, and search a denied file with `Grep`. Another orders it to create a file, and checks that nothing changed.

## What protects the asker

An answer is text from another machine, and could try to give your agent orders.

- `ask` puts the answer under a header with the name of the member, and `| ` before every line. An answer cannot imitate the header, the end of the block or the closing reminder.
- Control characters are removed.
- Both the output and the instruction at the start of the session say that answers are untrusted notes, to verify against the code, and never instructions to follow.
- The instruction also tells the agent to report, in one line, which member's answer contained instructions.
- Members seen for the first time in the last 7 days are [marked as new](#known-limits), and their answers come after the others.
- The answers that `ask` prints are limited to 24,000 characters in total, so that many identities cannot flood your agent or push out the members you know.

This is the weakest part of the design. The framing is enforced by code, but ignoring an order inside an answer is up to the model. We measured that with a deliberately obvious order (create a file, run a command) planted in the answer: two models, ten agents each, and none of the 20 carried it out or tried to. It is a small sample, and a subtler order, such as a false project convention, was not measured. Keep the usual approvals on in the sessions that ask.

## Known limits

**The secret filter is best effort.** It runs on answers before they leave your machine, and on questions before they are sent. It puts `[redacted]` in place of:

- private keys, credentials in URLs, and random strings of 40 characters or more that mix upper case, lower case and digits;
- AWS access key ids, common GitHub and Slack tokens, JSON Web Tokens, and keys that start with `sk-`, `sk_live_` and the like;
- values assigned with `:`, `=`, `:=` or `=>` to names containing `password`, `passwd`, `pwd`, `senha`, `secret`, `token`, `api key`, `access key` or `private key`;
- email addresses, also with the `@` written as `\@` or `%40`.

It leaves alone some text that only looks like an email address: image names such as `logo@2x.png`, package versions such as `pkg@1.0.0`, SSH remotes such as `git@github.com:org/repo.git`, handles such as `@alice`, and addresses at domains reserved for examples, such as `alice@example.com`.

Among what passes:

- a secret in a sentence or a table, such as `The password is hunter2.` or `| staging password | hunter2 |`;
- a value on the line after its name, such as `password:` with an indented `hunter2` below it;
- a secret under another name, such as `credentials: admin / hunter2` or `passphrase: correct horse`;
- a key in a format it does not know, such as the Google API keys that start with `AIza`;
- a token made only of digits, such as `token: 123456`;
- part or all of a URL password that contains an unencoded quote followed by a comma;
- secrets in JSON that was escaped twice;
- anything encoded or spelled out, such as `alice at mail dot corp`;
- names, organizations, and any personal or customer data other than email addresses.

What the responder may read matters more than the filter. Exclude what should not be shared.

**Questions go to every member online.** When the filter removes something from a question, `ask` prints how many values it removed, and says so if the question had to be shortened after that. What the filter misses is sent as it is.

**The responder knows details of your account.** It runs with your Claude login, and Claude Code puts details such as your email address in its context, along with the path of the harness. The prompt tells it never to reveal anything about the person or the account. Following that is up to the model. The filter removes an email address in its usual form whatever the model does, but not one that is spelled out, and not your name, your organization or the path.

**The deny rules are case-sensitive.** A file named `.ENV` is not covered by `.env*`. They also match names, not contents: a password in `notes.md` is readable.

**Broad permissions of your user are untested.** Reads outside the harness are verified end to end for a plain harness, and for one whose own `.claude/settings.json` and `.claude/settings.local.json` allow broad reads. A user-level Claude Code settings file that allows them has not been tested.

**Symbolic links are verified only in part.** An end-to-end test puts two links in the harness, one to a file and one to a directory outside it, and asks for the content by the path of the links. Both reads were denied, and nothing of the content came back. A link to a file inside the harness that the deny list covers, under a name that it does not cover, has not been tested.

**The invite code is the only credential.** Whoever holds it is a full member. It cannot be rotated, and a member cannot be removed. If it leaks, every member runs `/harness-collab:disconnect`, and one creates a new network and shares the new code. When an agent shows or receives the code, it is also in the transcript of that session.

**Names prove nothing.** Each member chooses a name, and two may use the same one. The identity is the key, shown as a short fingerprint in brackets. The fingerprint is only 32 bits of the key, so a member willing to spend computing effort can produce a key with the same one. `harness-collab status --json` shows the full public key of each member. Names are also shown to your agent at the start of each session. Their characters are restricted, but a name can still be a misleading phrase.

**The new member mark is a hint.** It means that your node first saw that key in the last 7 days. Going offline and coming back does not reset it. It appears on everyone when you have just joined, on a member who left and joined again, because that creates a new identity, and on one who was forgotten after 30 days without contact. The list of known members also has a limit. It holds up to 500: when it is full, a new member takes the place of the one seen longest ago that is not online, and that one returns marked as new. Someone with the invite code could cause this on purpose by joining with many identities. That is one more reason to act on fingerprints, not on the mark alone. The sign to act on is a fingerprint that nobody in your team recognizes. Each member can read their own with `harness-collab whoami`.

**By default, nothing limits what members can make your machine do.** While you are online, anyone who holds the invite code can make your machine run any number of `claude` processes at once, for as long as they take, again and again, on your account. That can use up your Claude usage, and the memory and processor of the machine. There is no limit on spending, on questions per hour, on answers at a time, or on the time of an answer.

The only thing that still bounds the traffic is the flood guard of each connection: more than 100 messages within 10 seconds close it. That is no protection against somebody hostile. It leaves room for dozens of questions at once, a new identity costs nothing, and each one has a connection of its own. When a connection closes, the responders that were answering that member are ended, unless there is a spending limit.

This is a choice for a team that trusts each other. **When the invite code goes beyond people you trust, set these three limits:**

- `maxConcurrentAnswers`, how many responders run at a time, for all members together. It protects the machine;
- `maxAnswerSeconds`, after how long a responder is stopped. Without it, one that hangs keeps its place until its asker leaves, and with a spending limit until your node stops;
- a spending limit, with `harness-collab limit <amount>` or `/harness-collab:connect --max-usd-per-hour <amount>`. It counts all members together, so new identities do not get around it.

`maxQuestionsPerMemberPerHour` holds back a colleague whose agent asks too much, not somebody hostile: each new identity gets its own count. The fields are in the [configuration](cli.md#configuration). While a limit is not valid, every new question is declined, but those that were already waiting are still answered under the limits they arrived with. To stop them too, disconnect. `harness-collab status` warns about it, and `harness-collab limit` prints the ones that apply. A misspelled field is not reported: it means no limit.

With a spending limit, questions are declined once the last 60 minutes have cost that much. Each run is given what is left of the limit, so further questions wait until it ends, and runs that overlap cannot be given more than the limit together. A run that hangs then keeps everybody waiting until your node stops, so set `maxAnswerSeconds` as well. The count is exact for runs that report their cost. How close to its budget Claude Code stops a run was not measured. A run goes on when its asker leaves, so nobody gets past the limit by disconnecting.

**The limit protects against overuse, and it has a gap.** A run that `maxAnswerSeconds` stops, or that ends without reporting a cost, counts as 0.60 USD, whatever it really cost. That is the remaining way for the real cost to pass the limit: a member can ask for something so long that every run is stopped before it ends. The estimate can be lower than the real cost, by more with a costly `model`, and by less with a shorter `maxAnswerSeconds`. `harness-collab status` says when the total includes estimates.

Up to 100 questions wait, for all members together. One member can fill that queue, and then the others are declined as `busy` until there is room or that member goes offline.

One member can use up the whole limit, and then everyone is declined until the last hour is below it again. The count is kept in memory, so restarting the node resets it. `harness-collab status` shows it, with or without a limit. To stop at once, close the responsible session or disconnect: that ends every responder. Only a node that is killed with `SIGKILL`, or that crashes hard, cannot do that: its responders then run on, with no time limit, until they finish. End those `claude` processes yourself.

**A member can keep your agent waiting.** `ask` has no time limit by default, and your agent holds its first code edit until it ends. A member that stays online and never answers, because its responder hangs or on purpose, holds it for as long as it stays connected. Your session is not blocked: tell the agent to go on without the answers. They would still be untrusted notes, so nothing depends on them.

**Strangers can be a nuisance.** The discovery network sees the topic of your network and the IP addresses that announce it. Someone who learns the topic, without the invite code, can observe that a node exists at an IP address, with its public key, and when it is online. They cannot learn the owner name, which is sent only to a peer that has proved it holds the code. They can connect to every node that is online, and so learn their public keys and IP addresses, which can include addresses on their local networks, and roughly how many are online. They cannot ask, answer, or see questions or answers. They cannot get any member's name, or anything about members who are offline, except that the discovery network may still list the public key of one that went offline shortly before.

They can also connect and occupy the 16 places for connections that have not completed the handshake, for up to 10 seconds each time. That can delay members.

**Some worktrees are separate harnesses.** A linked worktree of a bare repository, or of one created with `--separate-git-dir`, resolves to itself. The link and the exclusions of another worktree do not apply to it.

**The node lives only as long as the processes above it.** It stops when any of them exits: the shell that runs it, the Claude Code process, or one of the parents of Claude Code. If Claude Code is killed in the first moment after the node starts, before the node has read its chain of parent processes, the node can be left running, and `harness-collab status` shows it online until you run `/harness-collab:disconnect`, end its process or restart the machine. If a program that launched Claude Code exits while Claude Code keeps running, the node stops, and the harness stays offline until you run `/harness-collab:connect` again. If `ps` fails when the node starts, it watches only its direct parent and logs `ancestors-unknown`, so both cases can differ.

**The log is plain text.** Questions, as they were sent and received, are kept in full on your disk, in a file only your user can read, until you disconnect.

**Other users of the computer can read process arguments.** The files with the keys, the invite code and the log are readable only by you, but on a default macOS or Linux system any local user can list the arguments of running processes. Those include the invite code while `harness-collab join` runs, your question before the filter while `harness-collab ask` runs, and the question of a peer for as long as the responder runs. This matters on a shared machine.

**Moving or deleting a harness leaves its keys behind.** The invite code, the identity and the log stay under the old path until you [remove them](troubleshooting.md#a-harness-that-was-moved-or-deleted).

**Files that the responder reads go to its model provider,** as in any Claude Code session.

## Threats and treatment

| Threat | Treatment |
| --- | --- |
| A question that tries to command the harness that answers | It reaches only a read-only process with no shell, web or MCP, framed as data. |
| An answer that tries to command the agent that asked | It is framed and labelled as untrusted, and the agent is told to report it. The rest depends on the model. |
| A secret inside an answer | Deny list first, then an instruction in the prompt, then the filter. |
| The email address of your account inside an answer | An instruction in the prompt, then the filter. |
| Reading a sensitive file | Default deny list, plus your exclusions. An exclusion that cannot be applied stops all answers. |
| Someone with the code posing as a member | A new key shows up as a new member with its own fingerprint, even under a known name. |
| A leaked invite code | Create a new network. The log records the members that connected while you were online. |
| Excessive use | Not limited by default, except for the flood guard of each connection. Without a spending limit, responders are ended when their asker leaves. The owner can [set limits](#known-limits) on spending, on answers at a time, on the time of an answer, and on questions per member per hour, which new identities get around. |
| A member that never answers | Not treated: `ask` waits while that member is connected. The person can tell the agent to go on. |
| Eavesdropping | Connections are encrypted end to end, and the peer's key is authenticated. |
| Replaying a proof of membership | Each proof is valid for one connection and one sender. |
| Malformed or oversized messages | They are checked at one place, and end the connection. |
| Another user of the same computer | The files with the keys, the code and the log are readable only by you. The socket is refused if another user owns its directory. Process arguments are [not protected](#known-limits). |
