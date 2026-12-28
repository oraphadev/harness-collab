# Protocol

How two nodes find, authenticate and talk to each other. This describes protocol version 1. The code is in `plugin/src/invite.js`, `handshake.js`, `protocol.js` and `mesh*.js`.

## Invite code and derived keys

An invite code is `hc_` followed by 43 base64url characters, which encode 32 random bytes. Those bytes are the network secret. Everything else is derived from them with HKDF-SHA-256, with an empty salt:

| Value | Derivation | Use |
| --- | --- | --- |
| Topic | info `harness-collab/v1/topic`, 32 bytes | Where members look for each other in the DHT |
| Auth key | info `harness-collab/v1/auth`, 32 bytes | Proves knowledge of the code |
| Network label | First 8 hex characters of the SHA-256 of the topic | Shown to people. Not secret |

`harness-collab probe` derives a topic and an auth key of its own, with infos `harness-collab/v1/probe-topic` and `harness-collab/v1/probe-auth`. A probe that is given the code of a network therefore never meets its nodes.

The topic is public to the discovery network. It does not reveal the secret or the auth key.

## Identity

Each harness has an Ed25519 key pair, made from a random 32-byte seed when it is linked. The transport authenticates the public key. The fingerprint people see, such as `9c41-07de`, is its first 8 hex characters.

Leaving destroys the seed. A harness that joins again is a new member. Going offline changes nothing.

## Transport

[Hyperswarm](https://github.com/holepunchto/hyperswarm) finds peers on the topic through a public DHT, and opens direct connections with NAT hole punching. The connections are encrypted end to end with the Noise protocol. Questions and answers do not pass through the DHT. While a node has no peers, it repeats the lookup every 15 seconds.

The network is a full mesh: each node connects to every member online.

## Handshake

The topic is public, so whoever opens a connection may be a stranger. The handshake has two steps, and only the second one says who a harness belongs to.

**1. Proof.** Both sides send `hello` as soon as a connection opens. It carries this proof, and nothing else:

```text
HMAC-SHA-256(key = auth key, message = handshake hash of the connection + sender's public key)
```

The handshake hash is unique to the connection, so a proof cannot be replayed on another one. The sender's key is in it, so it cannot be sent back to its author. The comparison takes constant time.

**2. Name.** After checking the proof of the other side, each side sends `intro`, with its owner name. A connection that never proves membership never receives a name.

A peer counts as online when its `hello` was verified and its `intro` has arrived. Before that it is not recorded, is not shown, and can neither ask nor be asked.

The connection is closed if the proof is wrong, if the messages come in another order or more than once, or if both have not arrived within 10 seconds.

## Messages

Each message is one line of JSON in UTF-8, ended by a newline. Every message has `v`, the protocol version, and `t`, the type.

| Type | Fields | Meaning |
| --- | --- | --- |
| `hello` | `proof` | Proof of membership. Once per connection. |
| `intro` | `name` | The owner name, for a peer that has proved membership. Once per connection. |
| `ask` | `id`, `body` | A question, after the secret filter of the sending node. `id` is `q_` and 8 hex characters. |
| `answer` | `id`, `body`, `meta` (optional) | The answer. `meta` may hold `ms`, `usd`, `turns` and `redactions`. |
| `decline` | `id`, `reason` | No answer, and why. |
| `bye` | `left` (optional) | The sender is going offline. The receiver still remembers it, unless the message has `left: true`: then the sender left the network, and the receiver forgets it. |

There is no sender field: the sender is the authenticated key of the connection. The `meta` of an answer tells the asker how long the answer took and what it cost.

Reasons to decline:

| Reason | Cause |
| --- | --- |
| `rate_limited` | The answering side has a limit that its owner set, on the questions of each member per hour or on spending per hour, and it is reached. The sender is not told which. |
| `busy` | Questions are waiting on the answering side, because of a limit that its owner set, and its queue is full. |
| `too_large` | The question is too long. |
| `responder_error` | The answering side failed. Its own log says how. |

Names have 1 to 80 characters: letters, digits, spaces and `. _ ' -`, with at least one letter or digit. Invisible characters are refused, because names are shown to the agent.

## Limits

These are constants in `plugin/src/config.js`. They cannot be configured.

| Constant | Value | Applies to |
| --- | --- | --- |
| `QUESTION_MAX_CHARS` | 4,000 | Characters in a question |
| `ANSWER_MAX_CHARS` | 6,000 | Characters in an answer. The rest is replaced by `[truncated]` |
| `MAX_LINE_BYTES` | 65,536 | Bytes in one message |
| `ASK_OUTPUT_MAX_CHARS` | 24,000 | Characters of answers that one `ask` prints, for all members together |
| `RESPONDER_ESTIMATED_COST_USD` | 0.60 | USD that a run counts as when its cost is not known. An estimate, not a cap |
| `RESPONDER_MAX_QUEUED` | 100 | Questions that wait, for all peers together, while `maxConcurrentAnswers` or `maxUsdPerHour` lets no other responder start |
| `REFUSALS_BEFORE_DROP` | 20 | Only with `maxQuestionsPerMemberPerHour`: questions from one key, in an hour, refused for being too many or too long. The next one closes the connection |
| `FLOOD_MAX_MESSAGES` | 100 | Messages on one connection within 10 seconds. One more closes it |
| `HANDSHAKE_TIMEOUT_MS` | 10,000 | Time to complete both steps of the handshake |
| `MAX_PENDING_HANDSHAKES` | 16 | Connections with an incomplete handshake. More are refused |
| `NEW_MEMBER_DAYS` | 7 | Days a member is marked as new |
| `MEMBER_PRUNE_DAYS` | 30 | Days without contact before a member is forgotten, the next time the node starts |
| `MEMBERS_MAX` | 500 | Members remembered. A new one takes the place of the one unseen for longest that is not online |

By default there is no limit on spending, on how often a peer asks, on how many responders run at a time, or on how long each one runs. The asker has no time limit either, unless `ask` is given one: it waits until each peer has replied, or its connection has closed.

The owner of a harness may set limits on answering in its [configuration](cli.md#configuration). None of them is part of any message:

| Field | Limits | Beyond it |
| --- | --- | --- |
| `maxUsdPerHour` | USD spent on answers in any 60 minutes, for all peers together. A run gets what is left as its budget, and further questions wait until it ends | They wait, and then `rate_limited` once the limit is spent |
| `maxQuestionsPerMemberPerHour` | Questions from one key, in any 60 minutes | `rate_limited`, and after repeated refusals the connection is closed |
| `maxConcurrentAnswers` | Responders at a time | They wait, and `busy` when the queue is full |
| `maxAnswerSeconds` | How long a responder may run | `responder_error` |

When a connection closes and no other of the same key replaces it, the questions of that peer that are waiting are dropped. The responders that were answering it are ended when they were started without a spending limit. With one, they finish within their budget, so that their real cost is counted, and the answer is discarded unless the peer is back and repeats the question.

A question leaves the queue only when its turn comes or when the connection of its asker closes, however long that takes.

The counters, spending included, are in memory, so they start again with the node. A run whose cost is not known counts as 0.60 USD, with or without a limit.

## Invalid input

A line that is too long, is not valid UTF-8 or JSON, has another version, or does not have the shape above ends the connection. Fields that are not listed are dropped. Error messages and logs never quote the invalid input.

## Reconnection

If a connection is replaced by a newer one from the same key, unanswered questions are sent again. The other side recognizes the `id`: it does not run the question twice, and sends a reply it already has, for up to two minutes.

## Versioning

`v` must be equal on both sides. There is no negotiation: a node closes the connection on a message with any other version. A change that older nodes could not read will raise the version, and members will then need compatible releases of the plugin.
