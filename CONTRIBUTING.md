# Contributing to Query

Thanks for helping. Query is maintained by a small team alongside other
work, so a small, focused pull request that follows this guide gets reviewed
fastest.

Query is [MIT licensed](LICENSE); by contributing, you agree your
contribution is licensed the same way.

## Before you start

- **Bugs and feature ideas:** search the issues, then open one with the
  templates. For anything bigger than a small fix, wait for a maintainer to
  agree on the approach before you write the code.
- **Questions:** use Discussions, not issues.
- **Security vulnerabilities:** never in a public issue, discussion or pull
  request. See [SECURITY.md](SECURITY.md).

## Set up

Follow [Local development](README.md#local-development) in the README.
Scripts, the code layout and every environment variable are in
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md); the codebase's patterns and
pitfalls are in [CLAUDE.md](CLAUDE.md).

`npm install` points git at `.githooks/`. The pre-commit and pre-push hooks
can run an AI security review, which sends your staged or pushed diff to
Anthropic. It is off unless you opt in with `SECURITY_AUDIT_ENABLED=1` and
`ANTHROPIC_API_KEY` in the environment git runs in; otherwise the hooks skip
in one line.

`DAT-####` in comments and commit messages refers to the maintainers'
internal issue tracker; there is nothing to look up on GitHub.

## Run CI on your fork

Enable Actions in your fork's Actions tab. Every push to your fork then runs
`fork-ci` (the same unit tests, migration checks and type-check as the
required checks) on your account's Actions minutes. Open the pull request
once it is green.

Before pushing, run what CI runs:

```bash
npm run typecheck
npm test
npx eslint <files you changed>                   # quick check while editing
node scripts/lint-changed.mjs origin/main HEAD   # what CI's lint runs
```

CI's lint runs `node scripts/lint-changed.mjs origin/main HEAD`. It fails on
errors you add, and also on new findings from the four `react-hooks` rules that
`eslint.config.mjs` sets to warn, which `npx eslint` alone lets pass.

After a schema change, run `npm run db:generate` and `npm run db:check`, and
commit the migration with its snapshot.

If you touched the desktop app in `desktop/`, also run its own checks (the
root tests and type-check leave that folder out; the root ESLint covers it):

```bash
cd desktop && npm ci && npm run typecheck && npm test
```

To run the desktop app from the repository, see
[desktop/README.md](desktop/README.md#develop).

## Sign off your commits

Every commit in a pull request needs a `Signed-off-by` line with the
commit author's name and email. It certifies the
[Developer Certificate of Origin](https://developercertificate.org/): that you
wrote the change, or otherwise have the right to submit it under the project's
license. `git commit -s` adds the line; the `dco` check fails a pull request
with a commit that lacks it. To sign off commits you've already made:

```bash
git rebase --signoff origin/main
git push --force-with-lease
```

## Pull requests

- Keep a pull request to one change. Say why in the description, and how you
  verified it.
- The title follows `type(scope): summary`, for example
  `fix(auth): make identity policy defaults explicit`. Pull requests are
  squash-merged, so the title becomes the commit message.
- Changes to `.github/` (workflows, settings) need a maintainer's agreement
  in an issue first.
- Workflows on a pull request from a fork run only after a maintainer approves
  them, so expect checks to show as waiting until a maintainer has looked.
- Merging needs two approvals from maintainers, one of them a code owner.
  A new push dismisses earlier approvals, and every review conversation must
  be resolved. The merge queue then runs the required checks (`tsc`,
  `unit-tests`, `migrations-check`, `build`, `dco`) once more before merging.

## Releases

Maintainers release by bumping `version` in `package.json` and
`desktop/package.json` in a pull request; merging it tags `v<version>` and
publishes a GitHub release with notes from the merged pull requests, the
self-host image and the desktop app's npm package, all from that tag
(`.github/workflows/release.yml`; the npm package:
[desktop/README.md](desktop/README.md#releasing)).

## Code of conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
