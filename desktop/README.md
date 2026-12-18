# Query desktop

Query on your own computer: the same app as the
[self-host bundle](../docs/SELF_HOST.md), without Docker. One command installs
it, a short setup screen asks who you are, and the app then walks you through
connecting an AI provider and your data.

> [!IMPORTANT]
> **The desktop app is for one person.** Nobody else can sign in to it or open
> a link it makes, so the collaboration features are not part of it: inviting
> teammates, sharing chats, dashboards and papers (with teammates or by public
> link), comments and editing a paper together, and asking from Slack. Their
> screens are still there, because it is the same app as the server, but on
> one computer they reach nobody. For a team,
> [self-host](../docs/SELF_HOST.md): everyone then uses it from a browser.

## Install

You need [Node.js](https://nodejs.org) 22.12 or later, on macOS, Windows or Linux.

```bash
npm install -g @stackblitz/query-desktop
query-desktop
```

> [!NOTE]
> Not on npm yet. Until the first release, run it from this repository:
> [Develop](#develop).

- **The first start downloads Electron** (about 100 MB), once, and checks it
  against the checksums that came with the package.
- **macOS:** after the first start, Query is also in Launchpad and Spotlight
  (`~/Applications/Query.app`). macOS asks to let "Query Safe Storage" use
  your keychain. Enter your Mac login password only in the macOS dialog,
  never in Query. It may ask again after an update,
  because the app isn't signed with a developer certificate.
- **Windows and Linux:** start it with `query-desktop` each time.
- **Windows:** needs the
  [Microsoft Visual C++ Redistributable (x64)](https://aka.ms/vs/17/release/vc_redist.x64.exe),
  which most computers already have. The setup screen says so if yours doesn't.
- **Linux:** needs a keyring (GNOME Keyring or KWallet) for the app's
  passwords. The setup screen says so if there is none. Chromium also needs
  a working sandbox. If your distribution blocks unprivileged user namespaces
  for Electron, ask your system administrator about a scoped policy for it.
  Don't disable the sandbox or grant root privileges to a downloaded helper.
- **No install scripts are needed.** npm 12 runs none unless you allow them,
  and the app doesn't rely on them.

## Set up

[Find the right values for each field](https://github.com/stackblitz/query-new/blob/main/docs/GET_STARTED.md),
including Supabase and Snowflake. No environment variables or config files to edit.

1. **The setup screen** (first start only) asks for your name, then checks
   your computer and starts the app. There is no account, email or password.
   The server knows people by an address, so the app makes a local one from
   your name (`ada@desktop.localhost`): it is nobody's mailbox, and nothing is
   ever sent to it. On a new install, the in-app name starts as Query to match the Dock. Existing branding is left alone.
2. **The guided setup** opens in the app and asks one question at a time:

   | Step | What you need | Where it comes from |
   | --- | --- | --- |
   | AI provider | An API key for Anthropic, OpenAI, OpenRouter or Amazon Bedrock | The step links to where each provider issues keys, and tests yours with one live call |
   | Your data | A CSV or Excel file, or a read-only login for the database to ask about: Supabase, Snowflake, BigQuery, PostgreSQL, Redshift, Databricks, ClickHouse, MotherDuck or MySQL | Each engine has a guide beside its form: where every field is found, and the SQL that makes a read-only role |
   | Reporting schemas (live databases only) | Nothing | You pick from the schemas found in your database |
   | Table descriptions (live databases only) | A dbt repository on GitHub, or nothing | Without dbt, the app drafts descriptions from the database for you to review |
   | Business facts | A sentence on what you do, your fiscal year, time zone and top metrics | You |
   | First question | Nothing | Three suggested questions from your own tables |

   You can skip a step and come back: the home page lists what is left under
   **Finish setup**.

## The same app as the self-host bundle

The desktop app runs the server the Docker image runs, built from the same
release tag, in the same mode, with every feature on. It replaces only what a
self-hoster does by hand:

| Self-host | Desktop |
| --- | --- |
| Secrets in `selfhost/.env` | Made once, kept in your OS keychain |
| `docker compose up`: Postgres 16, migrations, the server | An embedded Postgres 16, the same migrations, the same server, started with the app |
| The one-time setup link in the logs, then Company & sign-in | The setup screen asks your name; the app signs you in and saves that first step for you |

What follows from running on one computer rather than a server:

- **It runs while it is open.** Scheduled queries run only while the app is
  open.
- **It is for one person.** Its links point at `http://127.0.0.1:4317`, which
  only this computer can open, and nobody else can sign in. Invitations,
  sharing, comments and the Slack bot need a server: [self-host](../docs/SELF_HOST.md)
  for a team. The guided setup says so in place of "Invite your teammates".
- **A database on `localhost` can't be connected directly**, as on every install
  ([docs/SECURITY.md](../docs/SECURITY.md), Connection hosts). Export a CSV and
  choose **Upload spreadsheet**. CSV and Excel imports save an encrypted copy of
  one tab, not a live link. Replace it in **Settings → Admin → Databases**.
  The file and imported values must each fit in 2 MB. Query results may go to your AI provider.

## What you are trusting

**Where the code comes from.** Nothing here is signed with a developer
certificate; trust comes from how it is installed.

- The npm package is built and published by this repository's release
  workflow, with a [provenance attestation](https://docs.npmjs.com/generating-provenance-statements)
  that names the repository, the workflow and the commit. No publishing token
  exists. `npm install` itself doesn't check the attestation: the package's
  page on npmjs.com shows it, and the app checks it before it installs an
  update ([Updates](#updates)).
- Its `npm-shrinkwrap.json` pins every dependency by hash, so `npm install`
  from the registry fetches exactly the files the release was tested with.
  npm reads that file only for a package it installs from the registry, so the
  app's own update, which installs a file it has verified, then runs `npm ci`
  in the installed package to the same effect.
- Electron's binary comes from Electron's own releases, checked against the
  checksums inside the pinned `electron` package. The app ignores the
  environment variables that would skip that check or run another binary.
- PostgreSQL's binaries come inside the pinned `@embedded-postgres/*`
  packages. They are third-party builds
  ([zonkyio/embedded-postgres-binaries](https://github.com/zonkyio/embedded-postgres-binaries),
  repackaged by [embedded-postgres](https://github.com/leinelissen/embedded-postgres))
  with no attestation of their own: the hash pins what was tested, not who
  built it.

**On your computer.**

- The server listens on `127.0.0.1` only. Other computers can't reach it.
- Only the app can sign in, and only as you. The one domain allowed to sign
  in is the app's own (`desktop.localhost`), so no real email address is ever
  admitted. The server uses its
  [trusted-header sign-in](../docs/SECURITY.md#sign-in), with the app as the
  proxy: the header's name is 32 random bytes made at every start, and the
  app sends it only itself, when it signs in and on its own window's requests
  to its own address. Another program on the computer, or another user of it,
  gets the sign-in page and nothing else.
- The app sends that header only to a port its own server process holds. At
  start it waits for the server to say it is listening before it asks the
  port anything, so a program that took the port first gets nothing; and when
  the server stops, the app closes its windows before it says so. What is
  left is the instant between a server crash and the app noticing.
- The window may use the microphone, notifications, the clipboard and full
  screen, and nothing else. Its sign-in cookie goes to the app's own port
  only.
- The window is sandboxed, has no access to Node or to the app's internals,
  and opens every other site in your browser. Its sign-in cookie is cleared at
  every start and quit.
- The app's passwords are encrypted with a key from your keychain (macOS
  Keychain, Windows DPAPI, a Linux keyring). Without a keychain the app
  doesn't start. One exception: when the database is first made, Postgres's
  own tool reads its password from a file. That file is in a folder only you
  can open, and is removed when the tool ends, or at the next start if the
  app was killed meanwhile.
- **Your user account is the boundary.** A program running as you can read
  what the app can, as with any desktop app.

**What leaves your computer.** What the web app sends on any install: your
questions to the AI provider you chose, your queries to the databases you
connected. The app itself adds two requests: Electron's download on the first
start, and a check of `registry.npmjs.org` for a new version at start and
once a day.

## Where your data lives

One folder holds everything (Help → Show Data Folder):

| OS | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/query-desktop` |
| Windows | `%APPDATA%\query-desktop` |
| Linux | `~/.config/query-desktop` |

| In it | What it is |
| --- | --- |
| `postgres/` | The database: chats, dashboards, papers, settings, encrypted spreadsheet snapshots |
| `secrets.bin` | The app's passwords and keys, encrypted with your keychain's key |
| `config.json` | Your name and the local address made from it, the port (`4317`), the window's size |
| `postgres-before-update/` | The database as it was before the last update ([Going back](#going-back-to-the-previous-version)) |
| `logs/` | `server.log`, `postgres.log`, `update.log` |
| `pyodide-packages/` | Python packages, downloaded when first used |

`secrets.bin` holds the key that encrypts what you save in Settings (AI
provider keys, database passwords) and the database's own passwords. It opens
only on this computer, for your account. So:

- **A backup of the folder restores on this computer** (Time Machine, File
  History), with the app closed while it is copied.
- **It doesn't move to another computer.** Settings → Admin → Export data
  downloads your work (config, dashboards, papers, conversations) as files
  you can keep.
- **To delete everything,** quit the app and delete the folder. On macOS also
  remove "Query Safe Storage" in Keychain Access.

## Updates

The app asks the npm registry for the latest version when it starts and once a
day. When there is one it tells you once, and the menu item reads **Update to
…** until you take it (the Query menu on macOS, Help elsewhere).

**Update and restart** quits the app, then:

1. downloads the version into a temporary folder, running none of its code;
2. has npm verify the registry's signatures and the release's provenance
   attestation (`npm audit signatures`);
3. checks that the attestation is for exactly the downloaded file, and was
   signed by this repository's `release.yml` running on `main`: the name in
   its Sigstore certificate, which no other build can get;
4. installs that same file with `npm install -g`, running no install scripts;
5. installs the dependencies the release pins, each checked against its hash
   (`npm ci` in the installed package), and opens the app again.

If a step up to the fourth fails it installs nothing, opens the version you
had, and says why. If the fifth fails, the new version is installed without
its pinned dependencies, and the app says which command finishes the job.
Details are in `logs/update.log`.

When the app can't update itself, it shows the command to run instead: it
wasn't installed with `npm install -g`, npm's folder needs `sudo`, it can't
find npm, or npm is too old to report provenance (npm 10, which comes with
Node 22, is; `npm install -g npm@latest` updates it).

### Going back to the previous version

Before a new version first opens your database, the app copies it to
`postgres-before-update/`. A new version may change the database, and an older
one can't open it after that. To go back:

1. Quit Query.
2. In the data folder, rename `postgres` to `postgres-new`, and move
   `postgres-before-update/postgres` up to `postgres`.
3. Install the version you had: `npm install -g @stackblitz/query-desktop@<version>`
   (`postgres-before-update/QUERY_SNAPSHOT.json` names it).

What you did after the update stays in `postgres-new`; delete it when you no
longer want it. One copy is kept: the next update replaces it, once the update
it was made for has finished. An update that stopped halfway keeps the copy it
made, and starting an older version never replaces it.

## Uninstall

```bash
npm uninstall -g @stackblitz/query-desktop
rm -rf ~/Applications/Query.app   # macOS
```

Your data stays until you delete [its folder](#where-your-data-lives).

## Troubleshooting

- **"Port 4317 is in use by another program."** Quit that program, or set
  `"port"` in `config.json` to another number from 1024 to 65535.
- **"The system keychain isn't available"** (Linux): install and unlock GNOME
  Keyring or KWallet, then start the app again.
- **Check an install:** `query-desktop --smoke` starts everything in a
  temporary folder, signs in, and exits 0. It touches nothing of your
  installed app. A failure says which step failed and keeps its logs. On
  Linux without a display: `xvfb-run -a query-desktop --smoke`.
- **Anything else:** `logs/server.log` in the data folder has the server's
  output.

## Develop

From a checkout; an installed app needs none of this.

```bash
npm ci                 # at the repository root: the server's dependencies
cd desktop
npm ci
npm run build:server   # the root's build with CONNECTOR_PACK=none, assembled into desktop/server (about 2 minutes)
npm start              # electron .
```

Checks: `npm test` and `npm run typecheck` here; the root `eslint` lints
`desktop/`. `npm run test:e2e` starts the app itself and uses it (`e2e/`): a
first start through the setup screen, later starts, a crash, the copy before a
newer version. It takes the app's port and asks the OS keychain, so quit Query
first. CI runs all of these on macOS, Windows and Linux, against the packed
package installed with no install scripts, and `query-desktop --smoke` on each
(`.github/workflows/desktop.yml`).

| Variable (development only) | What it does |
| --- | --- |
| `QUERY_DESKTOP_USER_DATA_DIR` | Gives a checkout a data folder of its own |
| `QUERY_DESKTOP_SERVER_DIR` | Runs another assembled server than `server/` |
| `QUERY_DESKTOP_APP_BUNDLE=0` | macOS: starts `Electron.app` as it is, without making `Query.app`. `--smoke` does that unless it is `1` |

How a start goes (`main/index.js`):

1. One app per user: a second launch focuses the first. On macOS, a
   `Query.app` made for another version than the package now holds hands over
   to the launcher, which remakes it (`main/mac-bundle.js`). A config without a
   profile shows the setup screen (`main/setup-wizard.js`, `setup/`), a local
   page in a sandboxed window.
2. A newer version than the one that last opened the database copies it aside
   (`main/snapshot.js`).
3. Postgres starts on a random loopback port with no Unix socket
   (`main/postgres.js`); the app connects as a role that is not a superuser.
   `scripts/migrate.mjs --desktop` migrates it, and refuses a database a newer
   version migrated.
4. The server starts under Electron's own binary as Node, with the
   environment of `main/server-env.js`: the self-host contract, plus a new
   `AUTH_TRUSTED_HEADER` name and the profile's local address as
   `BOOTSTRAP_ADMIN_EMAIL`. Nothing of the shell's own environment reaches it
   but what the OS and the network need. It exits with the shell, however the
   shell ends.
5. `main/first-run.js` signs in as the shell and, while nothing is stored,
   saves Company & sign-in through `PUT /api/admin/company`.
6. The window opens with that sign-in (`main/window.js`), every request
   passing `main/request-policy.js`: a window whose sign-in ran out is signed
   in again by the server's sign-in page, without a click. The first window
   opens on `/get-started`.

## Releasing

The package's version is the app's: bump `version` in `package.json` and
`desktop/package.json` together (a test keeps them equal). Merging that
releases both, from one tag. In `.github/workflows/release.yml`,
`desktop-build` builds and packs the app and starts it once, with read-only
rights; `desktop-package` publishes that file, and runs nothing else.

One-time setup, by a maintainer with rights on the `@stackblitz` npm scope:

1. Claim the name with a placeholder: npm configures trusted publishing only
   for a package that exists. In an empty folder, write a `package.json` with
   only `"name": "@stackblitz/query-desktop"` and `"version": "0.0.0"`, and run
   `npm publish --access public`. No app is ever published by hand this way:
   every real version is built by the workflow, in a clean checkout.
2. On npmjs.com, add the package's trusted publisher: repository
   `stackblitz/query-new`, workflow `release.yml`, environment `npm`. Then
   set the package to require two-factor authentication and disallow tokens.
3. In this repository, create the `npm` environment, restricted to the
   `main` branch, and set the variable `PUBLISH_DESKTOP` to `true`.

The next release publishes the app. `npm pack` and `npm publish` refuse to
build it where the build would pick up local settings (an `.env.local`, a
`NEXT_PUBLIC_*` variable): `scripts/build-server.js`.

Installed apps accept an update only from that workflow, on `main`, in this
repository (`RELEASE_SOURCE` in `main/update-helper.mjs`). Renaming the
workflow file, moving the repository or publishing by hand makes a release
that existing installs refuse to install themselves.
