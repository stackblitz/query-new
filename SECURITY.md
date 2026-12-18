# Security policy

## Reporting a vulnerability

Report it privately through GitHub's
[private vulnerability reporting](https://github.com/stackblitz/query-new/security/advisories/new)
(the Security tab, then "Report a vulnerability"). Please don't open a public
issue, discussion or pull request for it.

Include what you can of:

- the version or commit,
- how Query runs (the desktop app, Docker Compose self-host or local development),
- steps to reproduce, and the impact you expect.

## What to expect

A small team maintains Query. We aim to acknowledge a report within five
business days, keep you updated while we work on a fix, and agree on a
disclosure date with you. We credit reporters in the published advisory
unless you'd rather not be named.

## Supported versions

Fixes land on `main` and ship in the next release. Only the latest release
is supported.

## Scope

The code in this repository, including the desktop app and its update
mechanism ([desktop/README.md](desktop/README.md#what-you-are-trusting)). How
the app handles sign-in, secrets, warehouse access and sharing, and which
roles it trusts (an org admin is trusted), is in
[docs/SECURITY.md](docs/SECURITY.md). Out of scope: the configuration of your
own deployment, and vulnerabilities in warehouses, LLM providers or other
third-party services, which go to their vendors.
