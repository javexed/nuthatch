<img src="docs/logo.svg" alt="nuthatch logo" width="128" align="right">

# nuthatch

A web interface for monitoring engines of the Nagios family. It shows
the state of hosts and services, and lets people act on them: check now,
acknowledge, schedule a downtime, comment. It talks Livestatus, so it
works with [Naemon](https://www.naemon.io/) and with
[checkd](https://github.com/javexed/checkd), the engine it is written beside. It covers the everyday pages of Thruk (status,
problems, history, availability, commands, config), written anew, and is
made to be used on a phone as much as at a desk.

<p>
<img src="docs/screenshots/desktop-dashboard.png" alt="A dashboard at a desk, about the host group db: states, uptime, response times, problems and alerts" width="73%">
<img src="docs/screenshots/phone-dashboard.png" alt="The same dashboard on a phone" width="24%">
</p>

## In the spirit of Nagios, Naemon and Thruk

nuthatch is meant as a continuation of those projects, in their spirit:
open, plain, and dependable, working with the engines, configs and
habits people already have. It keeps what they settled (Livestatus,
contacts and their rights, the pages people know from Thruk) and
carries it on with the languages, models and ways of working of today:

- **New languages.** TypeScript from end to end, with one set of types
  for the server, the web pages and the phone app. checkd, the engine
  beside it, is Rust.
- **Live.** A page changes when the engine's state does, without a
  reload.
- **A phone as much as a desk.** Installable as an app, with
  notifications pushed to it and swipes for the everyday actions.
- **Models in the loop.** An assistant that reads the engines,
  explains a problem and proposes an acknowledgement or downtime for you
  to apply, with Claude, a local model on Ollama, or any
  OpenAI-compatible service; and read-only tools over MCP for AI
  clients such as Claude Code.
- **Built a new way.** Much of the code is written by an AI model
  (Claude), directed and reviewed by one person, and held to tests that
  compare every page and command with what the engines say: see
  [CONTRIBUTING.md](CONTRIBUTING.md).

## Where it stands

Version 0.5.0. Each change is tested
in a browser, at desk and phone width, and for every kind of user,
against Naemon Core 1.6.0 and checkd; CI runs the types and the unit
tests. The store is migrated from one version to the next; the config
file's keys may still change before 1.0. Nagios Core needs a Livestatus
module of its own and has not been tried. Several sites, agents and the
Android app are newer still, and marked experimental below.

## Quick start

checkd and nuthatch on your own machine, without root. Needs Rust,
Node 22.18 or later, and pnpm:

    git clone https://github.com/javexed/checkd.git ~/checkd
    git clone https://github.com/javexed/nuthatch.git ~/nuthatch
    ~/nuthatch/contrib/quick-start

It asks a few questions (the port, the first user and a password),
builds both, writes a first config that watches this machine, and
starts both as user services. Then open <http://127.0.0.1:7780>. To ask
nothing: `--yes` and options (`--help`).

## Install

- **Recommended if you are new:** the quick start above, or the same
  steps by hand:
  [docs/install.md](docs/install.md#recommended-if-you-are-new-without-root).
- **On a server**, beside Naemon or checkd, as a system service behind a
  proxy: [docs/install.md](docs/install.md), step by step, with updating
  and going back.
- **In a Proxmox container** (LXC): either of those, with what differs
  there: [docs/install.md](docs/install.md#in-a-proxmox-container).
- **Without root**, beside a checkd you already run as a user service:
  [below](#as-a-user-service).
- **To look first**, a demo site with invented hosts:
  [Try it](#try-it).

## What it does

- **See:** an overview, the problems, hosts and services with filters,
  sorting and pages, groups, and a page for each host and service with
  its numbers drawn over time. A page shows a change when the engine has
  it, without being reloaded.
- **Act:** check now, acknowledge, schedule downtimes (for one, for
  several ticked in a list, or for everything that fits a pattern),
  comment, turn notifications and checks off and on.
- **Look back:** the history of alerts and notifications, and
  availability over a span of time, with a CSV file.
- **Change the config:** those with the role for it add, change and take
  out hosts and services, by looking at a host first and choosing among
  what answers there; the engine checks every change before it is
  written ([docs/config.md](docs/config.md)).
- **Each to their own:** people see and may act on what their contact
  sees, as in Thruk, with roles for more
  ([docs/permissions.md](docs/permissions.md)); dashboards of one's own
  or shared, with diagrams drawn in draw.io in the states of what they
  show ([docs/dashboards.md](docs/dashboards.md)).
- **Several sites** in one interface, each through the nuthatch at its
  site; experimental ([docs/sites.md](docs/sites.md)).
- **To an AI client:** read-only tools over MCP for Claude Code and the
  like, with a read-only token, once turned on on the Config page
  ([docs/mcp.md](docs/mcp.md)).
- **On a phone:** installable from the browser, with notifications
  pushed to it ([docs/notifications.md](docs/notifications.md)); an
  Android app too, experimental ([mobile/README.md](mobile/README.md)).
- **Themes** for each device, on This device: System, Light, Dark, Paper,
  Night (black, for OLED and wall screens) and High contrast.
- **Agents** (checkd), experimental: a host is added with checkd's agent, installed
  over SSH or by a one-line command, on Linux or Windows; the agent says
  what the machine runs, its disks and memory are watched at once, and its
  services are proposed ([docs/agents.md](docs/agents.md)).

With checkd as the engine there is more in the config form: services a
job elsewhere tells its result, services that stand for others, and
downtimes that come round. Naemon has none of those.

<details>
<summary>More screenshots</summary>
<p>
<img src="docs/screenshots/desktop-overview.png" alt="The overview at a desk: hosts and services counted by state" width="49%">
<img src="docs/screenshots/desktop-problems.png" alt="The problems at a desk, from both engines" width="49%">
</p>
<p>
<img src="docs/screenshots/phone-problems.png" alt="The problems on a phone, with the bar at the bottom" width="32%">
<img src="docs/screenshots/phone-overview-dark.png" alt="The overview on a phone, in the dark theme" width="32%">
</p>
</details>

## What it is trusted with

nuthatch sends the engine external commands for the people logged in,
and for one role writes the engine's config, which is as much as running
programs as the engine's user. It keeps sessions, API tokens and an audit
log in a file of its own, and, as far as they are used, what agents say
of their hosts and the mail password and chat links for notifications;
for the rest, pages ask the engine. See
[SECURITY.md](SECURITY.md) for who may do what, what leaves the machine,
and how to report a problem.

## How it fits together

    browser ── HTTPS (your proxy) ── nuthatch ── Livestatus socket ── Naemon or checkd

Everything is TypeScript, in one pnpm workspace:

- `server/`: the nuthatch server, on Node 22.18 or later. The browser talks
  only to it. It checks every request against the user's rights, asks the
  engines, and puts the answers of several engines together.
- `packages/api/`: the shapes of requests and answers, and the client of
  the server. Free of any framework: the server, the web interface and
  the phone app share it.
- `web/`: the interface, Vue 3.
- `mobile/`: the interface wrapped as a phone app, with Capacitor.
- `dev/`: a demo site with invented hosts, run on either engine.
- `docs/`: [who may see and do what](docs/permissions.md),
  [history and availability](docs/history.md),
  [changing the config](docs/config.md),
  [dashboards](docs/dashboards.md),
  [several sites](docs/sites.md),
  [agents](docs/agents.md).

## Try it

Node 22.18 or later, pnpm, and Docker for the demo site on Naemon.

    dev/up naemon            # in one terminal: the demo site on Naemon, in a container
    dev/up checkd            # in another: the same on checkd, built from a clone of
                             # checkd's repository beside this one (../checkd, needs
                             # Rust), or CHECKD=/path/to/checkd
    dev/users                # users admin, ops, viewer, nobody, stranger; password nuthatch-dev
    pnpm install && pnpm build
    pnpm start dev/nuthatch.toml

Then open <http://127.0.0.1:8080>.

## As a user service

`contrib/systemd/nuthatch-user.service` in `~/.config/systemd/user/`,
after `pnpm install && pnpm build` in `~/nuthatch`, with the config in
`~/.config/nuthatch/nuthatch.toml`, listening on `127.0.0.1` with
`behind_proxy = true`. To reach it over a tailnet with HTTPS:

    tailscale serve --bg --https=10443 http://127.0.0.1:7780

or, to sign in by Tailscale, on a socket (below).

## As it happens

A page shows a change of state when the engine has it: nuthatch asks the
engine to answer when something changes (Livestatus `WaitTrigger`), which
Naemon and checkd both do, and tells the open pages, which then ask for
what they show. After someone asked for a check, its result is shown the
same way even when it changes nothing. An engine that does not wait is
asked every two seconds, as is each one anyway, for what it does not
count as a change of state.

## On a phone

On a narrow screen the pages are in a bar at the bottom. On a touch
screen, a row swiped right is checked now, one swiped left is
acknowledged (when it is a problem nobody has taken), and a pull down
from the top of a page asks the server anew. A dot in the top bar says
the page is live; when the connection breaks it says since when what is
shown stands.

## Signed in by Tailscale

`tailscale serve` tells the service behind it who each request is from,
in the header `Tailscale-User-Login`, and drops such a header sent by a
client. With a `[tailscale]` table, a listed login gets a session
without a password, as if it had logged in; others see the login form.
What changes things still needs the session's CSRF value, so a page of
another site cannot act for you, although your tailnet identity comes
with every request your device sends. A token, as the phone app uses,
says who it is for, whatever the tailnet says.

Anything that can reach nuthatch's listen address directly could send
that header itself. So with `[tailscale]` nuthatch must listen on this
machine behind the proxy (`behind_proxy = true`), and best on a Unix
socket, which only its own user may open (it warns otherwise):

    listen = "unix:/run/user/1000/nuthatch/http.sock"

    [tailscale]
    users = { "ann@example.test" = "ann" }

and, as root (tailscale serves a socket only for root):

    tailscale serve --bg --https=10443 unix:/run/user/1000/nuthatch/http.sock

Funnel, which opens a service to the internet, sends no such header:
there everyone logs in with a password.

## Signed in by a proxy (Authentik, ...)

A proxy on the same machine that signs users in itself, such as Caddy
asking Authentik (`forward_auth`), can name the user in a header. With a
`[proxy_login]` table, the user it names gets a session without a
password, as with Tailscale. The proxy proves itself with a secret in a
second header, which only it and nuthatch hold: a program on the machine
that can reach nuthatch's port cannot name a user without it. The proxy
must drop both headers when a client sends them, and decides who may
reach nuthatch at all; nuthatch's `[roles]` decide what each may do.

    listen = "127.0.0.1:7780"
    behind_proxy = true

    [proxy_login]
    name = "Authentik"
    user_header = "X-Authentik-Username"
    secret_file = "/etc/nuthatch/proxy-secret"

The secret file is one word of at least 32 letters, readable by nuthatch
and not by everyone (nuthatch refuses it otherwise). In Caddy:

    nuthatch.example.test {
        request_header -X-Authentik-*
        reverse_proxy /outpost.goauthentik.io/* 127.0.0.1:9090
        forward_auth 127.0.0.1:9090 {
            uri /outpost.goauthentik.io/auth/caddy
            copy_headers X-Authentik-Username
        }
        request_header X-Nuthatch-Proxy-Auth {file./etc/nuthatch/proxy-secret}
        reverse_proxy 127.0.0.1:7780
    }

## As an app on a phone or desktop (PWA)

Served over HTTPS, nuthatch can be installed from the browser: Chrome's
"Install app" or "Add to home screen", Safari's "Add to Home Screen".
Where the browser offers to install it (Chrome, Edge), nuthatch shows an
**Install** button in the top bar and on This device.
`web/public` holds the manifest, the icons and a service worker that
keeps only the interface's own files, never monitoring data. An
installed copy keeps itself up to date: each build writes
`version.json`, and a page that comes back from the background finds a
newer build and reloads (one in use says so instead, to lose nothing
half typed). There is nothing to reinstall. The icons,
here and in the Android app, are made from `docs/logo.svg` by
`mobile/make-icons`.

## The config file

    listen = "127.0.0.1:8080"
    web_root = "/opt/nuthatch/web/dist"
    store = "/var/lib/nuthatch/nuthatch.sqlite"
    htpasswd = "/etc/nuthatch/htpasswd"
    behind_proxy = true

    [roles]
    authorized_contactgroup_for_all_hosts = ["admins"]
    authorized_for_all_host_commands = ["ann"]
    authorized_for_system_information = ["ann"]

    [[backend]]
    name = "site"
    livestatus = "unix:/var/cache/naemon/live"

- A setting nuthatch does not know, anywhere in the file, stops it from
  starting, as does `true` or `false` in quotes: a typo is never read as
  a setting left out.
- `htpasswd`: users and passwords, as `htpasswd -B` writes them (bcrypt);
  SHA-crypt and Apache's `$apr1$` are read too. A user is the contact of
  the same name.
- nuthatch refuses plain HTTP beyond the machine: it listens there when
  `behind_proxy = true` says a proxy in front does TLS, or with HTTPS of
  its own, `[tls]` ([install guide](docs/install.md#https-of-its-own));
  the session's cookie is then marked `Secure`.
- `store`: an SQLite file for sessions, API tokens, preferences, the
  audit log (logins, commands sent, commands refused), and what
  [SECURITY.md](SECURITY.md#what-it-keeps) lists besides. A newer nuthatch migrates an older file when
  it starts; an older one refuses a newer file, so back it up before an
  upgrade.
- `listen = "unix:/run/nuthatch/http.sock"`: a Unix socket in place of
  an address, made so that only nuthatch's own user may open it. For a
  proxy on the same machine.
- `[tailscale]`, `users = { "ann@example.test" = "ann" }`: behind
  `tailscale serve`, these tailnet logins are let in without a password,
  as the users named (see below).
- `[proxy_login]`, `name`, `user_header`, `secret_file` (and
  `secret_header`, `X-Nuthatch-Proxy-Auth` unless given): behind a proxy
  on this machine that signs users in, the user it names along with its
  secret is let in without a password (see above).
- `dev_user = "admin"` in place of `htpasswd`: nobody logs in and everyone
  is that user. For trying things on one machine; refused otherwise.
- `[roles]`: see [docs/permissions.md](docs/permissions.md).
- `[backend.config]`: see [docs/config.md](docs/config.md).
- `[[peer]]`, and `nuthatch = "https://..."` under a backend: see
  [docs/sites.md](docs/sites.md).
- `app_origins`: see [mobile/README.md](mobile/README.md).
- `[graphs]`: a short history of the checks' numbers, see
  [docs/graphs.md](docs/graphs.md).
- `[notifications]`: on phones and desktops, see
  [docs/notifications.md](docs/notifications.md).
- `[agents]` and `[backend.agents]`: see [docs/agents.md](docs/agents.md).
- `[assistant]`: a chat that reads the engines, explains problems and
  proposes actions you apply, by Claude, a local model on Ollama, or an OpenAI-compatible service;
  see [docs/assistant.md](docs/assistant.md).

## Dependencies

The server: Hono for HTTP, `bcryptjs` and `unixcrypt` for the password
forms of htpasswd, `smol-toml` for the config file, Node's own SQLite,
and Anthropic's SDK (`@anthropic-ai/sdk`) for the assistant.
Node runs the TypeScript as it is; nothing is compiled to install it.

## Tests

    pnpm build && pnpm test    # types, and the unit tests of every package
    (cd web && pnpm build:app) # the interface as the app, for the browser tests
    dev/matrix                 # every kind of user × every table and command, on both engines
    dev/matrix --federated     # the same through a central nuthatch over a nuthatch at each engine
    (cd web && pnpm e2e)       # in a browser, at desktop and phone width: what a
                               # user sees is compared with what the engines
                               # give that user, and every action is done on both

The last two need `dev/up naemon` and `dev/up checkd` running, and so
Docker and a clone of checkd beside this repository. CI runs the first
line on each push (the workflow `ci.yml`); the rest are run by hand, on
a machine with both engines up: Naemon's container needs Docker to
bind-mount the demo site, which a job inside a container cannot give it.

## Licence

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or
[MIT license](LICENSE-MIT) at your option.

This is a clean-room project: nothing is taken from Thruk's source, which
is GPL. See [CONTRIBUTING.md](CONTRIBUTING.md) before changing anything.

Nagios is a trademark of Nagios Enterprises; Naemon and Thruk are their
projects' names. nuthatch is not affiliated with any of them.
