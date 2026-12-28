# Security policy

## Supported versions

Only the latest release gets security fixes.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately on GitHub: open the [Security tab](https://github.com/oraphadev/harness-collab/security) of the repository and choose **Report a vulnerability**. Only the maintainers can see the report.

Include:

- what an attacker can do, and what they need (for example, an invite code);
- steps to reproduce, or a proof of concept;
- the plugin version, the operating system, and the output of `harness-collab doctor --json`.

Never include a real invite code, key or token. If you need a network to show the problem, create one for that.

We will reply in the report, and agree with you on when to publish the details.

## Scope

Of most interest:

- a question that makes the responder write, run something, or read a file it should not;
- access to a network without its invite code;
- an answer or a name that escapes its framing in the output of a command or in the session context;
- secrets written to a log, an error message or a file with open permissions.

The [known limits](docs/security.md#known-limits) are documented. A new shape of secret that passes the filter is a normal bug, so open an issue, with a made-up value. If you are not sure, report it privately.
