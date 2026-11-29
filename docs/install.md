# Installing Miu

```sh
curl -fsSL https://raw.githubusercontent.com/akashmdiu/miu/main/install.sh | sudo bash -s -- --domain miu.example.com
```

Read [install.sh](../install.sh) before you run it. It changes the server as root, so check what it does first.

## What you need

- A server running Ubuntu 24.04, x86_64 or arm64, with 4 GB of memory and 20 GB of free disk. Use a machine of its own, or one that runs nothing you would mind an AI agent being near. The agent is locked down, but it does have a shell.
- For `--domain`, a DNS name that points at the server, with ports 80 and 443 free. Caddy gets the certificate from Let's Encrypt.
- A Claude (Pro or Max) or ChatGPT (Plus or Pro) subscription, or an API key, for the agent.
- Admin rights on the GitHub account or organization that owns the repositories, to install Miu's App.

## Options

| Option | What it does |
|---|---|
| `--domain NAME` | Serves Miu at `https://NAME` through Caddy, and turns sign-in on from the first request. |
| `--ref REF` | Installs this branch or tag of Miu. The default is `main`. |
| `--repo URL` | Gets Miu from a fork. |
| `--no-agent-user` | Runs the agent as Miu's own account. Only do this for a test machine. |

## What it changes on the server

| Piece | Where |
|---|---|
| Account `miu` | Runs the dashboard and rexenv, and holds every secret. It has no sudo and is not in the `docker` group. |
| Account `miu-agent` | Runs the AI agent. It cannot read anything that belongs to `miu`. |
| rexenv, headless | The `rexenv` apt package, plus `rexenv-headless.service` running as `miu`. Its edge listens on `127.0.0.1:8180` and `127.0.0.1:8543`, so ports 80 and 443 stay free. |
| Node, `claude`, `codex`, Chromium | `/opt/miu`, owned by root. Neither account can change them. |
| Miu | `/srv/miu` points to the current commit in `/srv/miu-releases`. The `miu` account owns its runs and cache in `/srv/miu-data`. It runs as the `miu.service` unit on `127.0.0.1:4747`. |
| Profiles | `/etc/miu/profiles` |
| Settings and sign-ins | `/home/miu/.config/miu`. Tokens are stored in `keys.enc.json`, encrypted with AES-256-GCM. |
| Secrets key | `/etc/credstore.encrypted/miu-secrets-key`, sealed with the machine's own key. systemd decrypts it for `miu.service` only. |
| Agent helpers | The scripts in `/usr/local/lib/miu`, the sudoers rule in `/etc/sudoers.d/miu`, and the AppArmor profile in `/etc/apparmor.d/miu-codex-bwrap`. |
| Packages | git, PHP 8.3 CLI with common extensions, composer, gh, acl, xvfb. With `--domain`, Caddy too. |

### How the agent is kept apart

`miu` starts the agent's CLI through `sudo -u miu-agent /usr/local/lib/miu/agent-exec`. That is the only command `miu` may run as `miu-agent`. The agent can run two commands as `miu`, and nothing else: rexenv's MCP server and the QA-site reset. The MCP server goes through Miu's guard, which refuses any site except the run's own. Each run folder gets an ACL so the agent can write its results there.

Codex runs commands inside bwrap. Ubuntu 24.04 lets a program create the user namespace that bwrap needs only if the program has an AppArmor profile. The installer adds a profile for the bwrap that ships with Codex, and for nothing else.

## CI workflows through Sandbox

Optional. A profile's fast check can run a GitHub Actions workflow ([profiles.md](profiles.md#a-ci-workflow-as-a-fast-check)) on this server, using Sandbox. Set Sandbox up on the server first, with `sb remote provision` from your own machine, and install [act](https://github.com/nektos/act) on it. Then name the account that owns Sandbox:

```sh
sudo bash install.sh --sandbox-user ubuntu
```

`miu` stays out of the `docker` group. The installer adds one sudo rule, `/etc/sudoers.d/miu-sandbox-ci`, that lets `miu` run `/usr/local/lib/miu/sandbox-ci` as that account and nothing else. The script gets the commit as a tar on stdin, runs it in a temporary folder and removes the folder afterwards. It expects Sandbox at `~/sandbox/sb-src/sb`.

Workflow steps run the pull request's code in Docker containers on this server, without the Docker socket. Give a workflow only the CI secrets you would give that code: the `ci_secrets` in the Sandbox account's `sandbox.local.yml`. A workflow that needs a secret with no entry there is reported as not run.

### CI network

The installer starts `miu-ci-net.service` when Sandbox CI is enabled. It gives CI jobs a dedicated Docker bridge and blocks traffic from that bridge to the server and private addresses. Jobs can reach the public internet for dependencies. Miu skips a job when the bridge is unavailable or the workflow needs services that act would put on another network. Configure a DNS resolver reachable from the CI bridge. A resolver on a blocked private address cannot resolve names for these jobs.

To use an external action, approve its full `owner/repo@40-character-commit` in the root-owned `/etc/miu/ci-actions` file, one per line. Review the action and its dependencies for Docker builds before approving it. Local actions, Docker image actions and mutable refs are refused. The Sandbox user's home must not contain an `.actrc`.

Finish existing CI jobs before enabling network isolation. Rolling back to an older release keeps the network rules and disables CI until an isolated worker is installed.

### CI for paired pull requests

When a QA run tests paired pull requests, the **CI** tab shows the jobs and logs for each tested commit. Miu uses the profile's base-branch workflows and skips pull requests that change CI definitions. The queue's pause also pauses new CI starts. The default is two jobs at a time. An admin can set `ciParallel` from 1 to 8.

After a restart, the next dashboard takes over CI jobs that the previous dashboard started. The jobs keep writing to their local logs and retain their original time limit.

## Private Composer dependencies

Every process running as Miu, including a QA build of a fork if the server
accepts it, can read the listed repository copies. Enable this only on a server
whose QA builds may read all listed repositories. The installer requires a
separate QA agent account.

1. Give each listed repository its own read-only GitHub deploy key. Store the
   key under `/var/lib/miu-mirror/keys/` with mode `0600`, owned by
   `miu-mirror`. This system account uses that directory and cannot sign in.
2. Set up a root-owned `/etc/miu/ci-mirrors` file (mode `0644`). Each line
   contains `owner/repo`, the key's absolute path, and its SHA256 fingerprint.
   Pin GitHub's SSH host key in root-owned
   `/usr/local/lib/miu/github-known-hosts`.
3. Run the installer again to grant access to the listed repos. It installs one
   sudo rule per repository. The QA build gets a temporary git bundle copy.

The helper reports when it falls back to a copy after a fetch fails. It refuses
copies more than 24 hours old. Miu removes the temporary Composer cache after
the install. Run the installer again after adding a repository to the list.

## After the installer

1. **Owner account.** Open the address and go to `/auth/setup`. Enter the setup code the installer printed. You can also read it with `sudo cat /home/miu/.config/miu/setup-code`.
2. **GitHub App.** Open **GitHub** at the bottom of the sidebar and press **Create the App on GitHub**. GitHub asks for the App's name. Names must be unique across GitHub, so add a word if the one offered is taken. Then install the App on the account or organization that owns your plugins, and choose the repositories. The App can write comments, labels and statuses, and read code. It cannot push, merge or approve.
3. **Repositories.** On the same page, press **Make a profile** for each plugin. Miu reads the repository and writes a first profile. Tune it later ([profiles.md](profiles.md)).
4. **AI.** Go to **Settings → AI & agents** and press **Sign in with Claude** or **Sign in with ChatGPT**, or paste an API key.
5. **Sign-in for the team.** On the GitHub page, add the App's client secret so people can sign in with GitHub. Then invite them under **Settings → Members**.
6. **Optional.** Set `CLOUDINARY_URL` under Settings so screenshots show inside the comment. To post the full report to agent-notes, set `AGENT_NOTES_TOKEN` and `AGENT_NOTES_MCP_URL` in `/home/miu/.config/miu/env`.

Auto-test is on from the start, for pull requests opened or pushed after the install. Pull requests that already existed wait until you press **Test** on them. Posting to GitHub starts off: reports show only on the dashboard until you turn on posting under Settings. Read a few reports first, then turn it on.

Use the queue controls on **Pull requests** to pause or resume starts. A running test keeps going. Miu starts automatic fixes only in Auto mode while the queue is unpaused. In **Manual** mode, new commits, request labels and `/miu retest` comments still add tests to the queue. Use **Start** on a queued pull request to run it. Hold keeps a request in place until you release it. Only an admin can switch modes on a dashboard that requires sign-in.

On the server, run these commands from Miu's checkout as the account that runs the dashboard:

```sh
bin/miu-queue status
bin/miu-queue manual
bin/miu-queue start 'owner/repo#123'
bin/miu-queue pause
bin/miu-queue resume
```

## Updating

Run the installer again. It fetches Miu, reinstalls the dependencies and the CLIs, and restarts the service. It does not touch runs, settings, profiles or sign-ins.

To deploy only Miu itself, use `bin/miu-release`, which the installer puts in `/usr/local/lib/miu`:

```sh
sudo /usr/local/lib/miu/miu-release deploy main      # or a branch, a tag or a full commit sha
sudo /usr/local/lib/miu/miu-release rollback         # back to the release before
sudo /usr/local/lib/miu/miu-release status
```

Before switching releases, `miu-release` runs `npm ci` and checks that the entry points can load their imports. A commit that fails the build or the check never goes live. Then it switches `/srv/miu` to the new folder with one rename, installs the release's CI worker in `/usr/local/lib/miu/versions/<commit>`, and restarts `miu.service`. Each release calls its own copy of the worker, so a run keeps the worker it started with; `/usr/local/lib/miu/sandbox-ci` is a symlink to the newest one. The sudo rule names both paths. If the dashboard does not answer within 30 seconds, it switches back and restarts the old release.

You do not need to wait for tests to finish before you deploy:

- The unit stops only the dashboard's own process on a restart (`KillMode=process`).
- A QA run or a fix runs from the release folder it started in, to its end. The new dashboard shows it as running, as before.
- New tests and CI jobs use the new release.

Miu keeps the last three releases and any still in use. It keeps worker executables only for the current release and releases with a live process. Rollback reinstalls the matching worker. For a worker security update, wait for old runs to finish before deploying. Changes to the unit, the sudo rules or the system packages still need the installer.

The first deploy on a server installed before releases existed stops the service and moves `runs/`, `.cache/` and `.agent-codex/` from the old `/srv/miu` folder to `/srv/miu-data`. It keeps that folder as a release, so `rollback` goes back to it. This one deploy refuses to run while a test is going, and with `--no-restart` (as the installer runs it) it leaves the service stopped until the installer starts it.

## Checking it works

```sh
systemctl is-active rexenv-headless miu
sudo -u miu XDG_RUNTIME_DIR=/run/user/$(id -u miu) rex status
journalctl -u miu -n 50
```

## Removing it

```sh
sudo systemctl disable --now miu rexenv-headless
sudo rm -rf /srv/miu /srv/miu-releases /srv/miu-data /opt/miu /etc/miu /usr/local/lib/miu /etc/sudoers.d/miu /etc/sudoers.d/miu-sandbox-ci /etc/apparmor.d/miu-codex-bwrap \
  /etc/systemd/system/miu.service /etc/credstore.encrypted/miu-secrets-key /etc/caddy/conf.d/miu
sudo userdel -r miu-agent; sudo userdel -r miu
sudo apt-get remove rexenv
```
