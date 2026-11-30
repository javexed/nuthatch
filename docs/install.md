# Installing

Beside an engine on the same machine: a Naemon that runs as a system
service with Livestatus (the Consol packages, or a build with the
Livestatus module), or checkd ([beside checkd](#beside-checkd)).
The paths are those of the Naemon packages; change them where yours
differ.

## checkd and nuthatch together

### Recommended if you are new: without root

Everything on one machine, from your own account, with nothing else to
set up first: checkd as a user service, and nuthatch beside it at
<http://127.0.0.1:7780>. Needs Rust ([rustup](https://rustup.rs)), Node
22.18 or later, and pnpm (Node's corepack does). Debian 13 and Ubuntu
24.04 ship an older Node: take it from [nodejs.org](https://nodejs.org)
or [NodeSource](https://github.com/nodesource/distributions).

    git clone https://github.com/javexed/checkd.git ~/checkd
    git clone https://github.com/javexed/nuthatch.git ~/nuthatch
    ~/nuthatch/contrib/quick-start

does all of what follows, and changes nothing if a config of either is
there already. It asks for the port, whether other machines may reach
it (over HTTPS, with a certificate nuthatch makes), the first user's name
and password, and whether both keep running after you log out. Each has an option, and `--yes` asks nothing
(`--help` lists them):

    ~/nuthatch/contrib/quick-start --yes --port 7780 --user admin --password-file pw.txt

By hand, after the two clones:

checkd, built, with a first config that watches this machine by checks
that need no plugin (`contrib/start/start.cfg`):

    (cd ~/checkd && cargo build --release -p checkd)
    install -Dm 755 ~/checkd/target/release/checkd ~/.local/bin/checkd
    mkdir -p ~/.config/checkd/objects ~/.config/checkd/managed ~/.local/state/checkd
    cp ~/nuthatch/contrib/start/start.cfg ~/.config/checkd/objects/
    echo '$USER1$=/usr/lib/monitoring-plugins' > ~/.config/checkd/resource.cfg

    cat > ~/.config/checkd/naemon.cfg <<EOF
    cfg_dir=$HOME/.config/checkd/objects
    cfg_dir=$HOME/.config/checkd/managed
    resource_file=$HOME/.config/checkd/resource.cfg
    check_external_commands=1
    command_file=$XDG_RUNTIME_DIR/checkd/checkd.cmd
    lock_file=$XDG_RUNTIME_DIR/checkd/checkd.pid
    log_file=$HOME/.local/state/checkd/checkd.log
    retain_state_information=1
    state_retention_file=$HOME/.local/state/checkd/retention.dat
    temp_path=$HOME/.local/state/checkd
    EOF

    checkd verify ~/.config/checkd/naemon.cfg
    install -Dm 644 ~/checkd/contrib/systemd/checkd-user.service ~/.config/systemd/user/checkd.service
    systemctl --user daemon-reload && systemctl --user enable --now checkd
    loginctl enable-linger "$USER"    # keep both running when logged out

nuthatch, with one user, `admin`, the contact of that config, who may
do everything (`openssl` asks for the password):

    cd ~/nuthatch && pnpm install --frozen-lockfile && pnpm build
    mkdir -p ~/.config/nuthatch ~/.local/state/nuthatch
    printf 'admin:%s\n' "$(openssl passwd -6)" > ~/.config/nuthatch/htpasswd
    chmod 600 ~/.config/nuthatch/htpasswd

    cat > ~/.config/nuthatch/nuthatch.toml <<EOF
    listen = "127.0.0.1:7780"
    web_root = "$HOME/nuthatch/web/dist"
    store = "$HOME/.local/state/nuthatch/nuthatch.sqlite"
    htpasswd = "$HOME/.config/nuthatch/htpasswd"

    [roles]
    authorized_for_all_hosts = ["admin"]
    authorized_for_all_services = ["admin"]
    authorized_for_all_host_commands = ["admin"]
    authorized_for_all_service_commands = ["admin"]
    authorized_for_system_commands = ["admin"]
    authorized_for_system_information = ["admin"]
    authorized_for_configuration_information = ["admin"]
    authorized_for_config_edit = ["admin"]

    [[backend]]
    name = "checkd"
    livestatus = "unix:$XDG_RUNTIME_DIR/checkd/live"

    [backend.config]
    dir = "$HOME/.config/checkd/managed"
    main = "$HOME/.config/checkd/naemon.cfg"
    verify = ["$HOME/.local/bin/checkd", "verify", "--quiet", "{main}"]
    EOF

    install -Dm 644 contrib/systemd/nuthatch-user.service ~/.config/systemd/user/nuthatch.service
    systemctl --user daemon-reload && systemctl --user enable --now nuthatch

The unit runs `/usr/bin/node`; for a Node elsewhere (nvm, a download
from nodejs.org), change that line to what `command -v node` says.

Open <http://127.0.0.1:7780> and log in as `admin`. More hosts and
services: the Hosts and Config pages, which write
`~/.config/checkd/managed`; or files in `~/.config/checkd/objects`, then
`systemctl --user reload checkd`. From other machines: [HTTPS of its
own](#https-of-its-own) (the quick start's `--lan`), a proxy in front, or
`tailscale serve` (README).

### On a server

1. checkd, as its [install guide](https://github.com/javexed/checkd/blob/main/docs/install.md) says: the binary, the user
   `checkd`, a config in `/etc/checkd`, the system service. A config to
   start from: `contrib/start/start.cfg`, with the paths of `naemon.cfg`
   under `/var/lib/checkd` and `/run/checkd`.
2. nuthatch, as this page says, with the changes of
   [Beside checkd](#beside-checkd).
3. [A proxy in front](#a-proxy-in-front).

### In a Proxmox container

An unprivileged LXC from a Debian or Ubuntu template will do, either
way above. What differs:

- **A user session.** The quick start needs the user's systemd manager:
  log in as that user over SSH or on the console (`pct console`), not
  with `pct enter` and `su`. If it says `loginctl enable-linger` failed,
  run that as root: `loginctl enable-linger <user>`. For a container
  that does nothing else, the server way fits better.
- **Building.** Compiling checkd takes a few GB of memory. On a smaller
  container, take checkd's binary from a release
  ([checkd's install guide](https://github.com/javexed/checkd/blob/main/docs/install.md#from-a-release))
  and follow the steps by hand.
- **Ping.** `checkd:ping` uses the kernel's unprivileged echo sockets,
  so checkd's group must be within `net.ipv4.ping_group_range`. A Debian
  template allows one group only (65534), and the host shows DOWN with
  "no socket for echo requests"; the quick start says so too. As root in
  the container (an unprivileged one knows group ids 0 to 65535 only, and
  refuses a wider range):

      echo 'net.ipv4.ping_group_range = 0 65535' > /etc/sysctl.d/60-ping.conf
      sysctl --system

  The Monitoring Plugins' `check_icmp` and `check_ping` need privileges
  an unprivileged container may not have.
- **What the checks see.** Disk, Memory and Load are the container's:
  its root disk, its memory limit (through lxcfs), and the load lxcfs
  gives, often the host's: for a host with an agent in a container,
  nuthatch proposes the processor rather than the load. The Proxmox host
  is a host of its own, with an agent or over SSH.
- **From other machines.** `tailscale serve` in the container needs the
  tun device. On the Proxmox host, in `/etc/pve/lxc/<id>.conf`, then
  restart the container:

      lxc.cgroup2.devices.allow: c 10:200 rwm
      lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file

  Or [HTTPS of its own](#https-of-its-own), or [a proxy in front](#a-proxy-in-front).

## What it needs

- Node 22.18 or later, and pnpm (`corepack enable`).
- Naemon's Livestatus socket, usually `/var/cache/naemon/live`, made
  `0660` for the group `naemon`:

      ls -l /var/cache/naemon/live
      srw-rw---- 1 naemon naemon 0 ... /var/cache/naemon/live

  If it is not, the broker line in `naemon.cfg` says how it is made:
  `broker_module=/usr/lib/naemon/naemon-livestatus/livestatus.so
  /var/cache/naemon/live` and the module's own options.

## The program

    sudo useradd --system --home-dir /var/lib/nuthatch --shell /usr/sbin/nologin nuthatch
    sudo usermod -aG naemon nuthatch
    sudo git clone https://github.com/javexed/nuthatch.git /opt/nuthatch
    cd /opt/nuthatch && sudo corepack enable && sudo pnpm install --frozen-lockfile && sudo pnpm build

The group `naemon` lets nuthatch open the socket, read Naemon's config,
and run `naemon -v` on it.

## Users

    sudo mkdir -p /etc/nuthatch
    sudo htpasswd -B -c /etc/nuthatch/htpasswd ann
    sudo chown root:nuthatch /etc/nuthatch/htpasswd && sudo chmod 0640 /etc/nuthatch/htpasswd

A user is the Naemon contact of the same name, and sees what that
contact may see. Roles come from `[roles]` ([permissions](permissions.md)).

## The config

`/etc/nuthatch/nuthatch.toml`:

    listen = "127.0.0.1:8080"
    behind_proxy = true
    web_root = "/opt/nuthatch/web/dist"
    store = "/var/lib/nuthatch/nuthatch.sqlite"
    htpasswd = "/etc/nuthatch/htpasswd"

    [roles]
    authorized_for_all_hosts = ["ann"]
    authorized_for_all_host_commands = ["ann"]
    authorized_for_all_services = ["ann"]
    authorized_for_all_service_commands = ["ann"]
    authorized_for_system_information = ["ann"]
    authorized_for_config_edit = ["ann"]

    [[backend]]
    name = "naemon"
    livestatus = "unix:/var/cache/naemon/live"

    # Adding and changing hosts from the Config page; leave out to only look.
    [backend.config]
    dir = "/etc/naemon/conf.d/nuthatch"
    main = "/etc/naemon/naemon.cfg"
    verify = ["naemon", "-v", "{main}"]

Without `reload`, nuthatch makes Naemon read its config again with the
external command `RESTART_PROGRAM`, through the socket.

For the Config page, Naemon reads the directory nuthatch writes, and
nuthatch may write it and the directory above it (where it puts the
copy it checks):

    sudo mkdir -p /etc/naemon/conf.d/nuthatch
    sudo chown nuthatch:naemon /etc/naemon/conf.d/nuthatch
    sudo chgrp naemon /etc/naemon/conf.d && sudo chmod g+w /etc/naemon/conf.d
    echo 'cfg_dir=/etc/naemon/conf.d/nuthatch' | sudo tee -a /etc/naemon/naemon.cfg

and a host template and a service template in Naemon's config
([config](config.md)).

## The service

    sudo cp /opt/nuthatch/contrib/systemd/nuthatch.service /etc/systemd/system/
    sudo systemctl daemon-reload && sudo systemctl enable --now nuthatch
    journalctl -u nuthatch

The unit keeps `/etc` read-only but for `/etc/naemon/conf.d`
(`ReadWritePaths`); with another `dir`, change that line.

## Beside checkd

The same steps, with checkd installed as its install notes say
([checkd's install guide](https://github.com/javexed/checkd/blob/main/docs/install.md)): the user and group `checkd`, the config in
`/etc/checkd`, the Livestatus socket at `/run/checkd/live`. What differs:

- The group is `checkd`, not `naemon`. checkd makes its socket and
  command file `0660` for that group, and `/run/checkd` is the group's
  only:

      sudo usermod -aG checkd nuthatch

- The backend:

      [[backend]]
      name = "checkd"
      livestatus = "unix:/run/checkd/live"

- For the Config page, checkd checks the copy, and the directory is
  under `/etc/checkd`:

      [backend.config]
      dir = "/etc/checkd/conf.d/nuthatch"
      main = "/etc/checkd/naemon.cfg"
      verify = ["checkd", "verify", "--quiet", "{main}"]

      sudo mkdir -p /etc/checkd/conf.d/nuthatch
      sudo chown nuthatch:checkd /etc/checkd/conf.d/nuthatch
      sudo chgrp checkd /etc/checkd/conf.d && sudo chmod g+w /etc/checkd/conf.d
      echo 'cfg_dir=/etc/checkd/conf.d/nuthatch' | sudo tee -a /etc/checkd/naemon.cfg

  checkd takes `RESTART_PROGRAM` through the socket as Naemon does, and
  reads its config again only when it can be used.

- The unit: `ReadWritePaths=-/etc/checkd/conf.d` in place of
  `/etc/naemon/conf.d` (`sudo systemctl edit nuthatch`, or in the copied
  unit).

- What only checkd has, each optional:
  - services that take passive results over HTTP: start checkd with
    `--http 127.0.0.1:6559`
    (`systemctl edit checkd`: an empty `ExecStart=`, then the unit's
    line with `--http 127.0.0.1:6559` added) and give the backend
    `http_url = "http://127.0.0.1:6559"`; with `CHECKD_HTTP_TOKEN` set
    for checkd, `http_token_file` names the file that holds it
    ([config](config.md));
  - agents on other hosts: `[agents]` and `[backend.agents]`
    ([agents](agents.md)).

## HTTPS of its own

Without a proxy or Tailscale, nuthatch serves HTTPS itself, and may then
listen beyond the machine (`listen = "0.0.0.0:7780"`). Either a
certificate and its key, as from Let's Encrypt (a renewed one is taken
within the hour):

    [tls]
    cert = "/etc/letsencrypt/live/monitoring.example.test/fullchain.pem"
    key = "/etc/letsencrypt/live/monitoring.example.test/privkey.pem"

or one it makes and keeps beside its store (`tls/self-signed.crt`),
naming this machine and its addresses, and made again 30 days before its
end, 825 days on:

    [tls]
    self_signed = true
    names = ["monitoring.lan"]    # further names, if any

A browser warns of a self-signed certificate once; nuthatch prints its
SHA-256 fingerprint when it starts (`journalctl --user -u nuthatch`),
the one to see before accepting it. Phones are stricter: Chrome on
Android neither installs the app nor shows notifications from a site with
a certificate it does not trust. For a phone, a certificate from Let's
Encrypt, `tailscale serve`, or the self-signed certificate installed on
the phone as trusted.

With `[tls]`, the session's cookie is `Secure`, and `X-Forwarded-For` is
not believed on its own TLS (nobody stands in front). Agents' install and
join commands check nuthatch's certificate against the system's
authorities, so with a self-signed one give agents their own listener,
whose certificate they check by its pin (`[agents] listen`,
[agents](agents.md)).

## A proxy in front

nuthatch speaks plain HTTP on `127.0.0.1`; the proxy does TLS.

Caddy:

    monitoring.example.test {
        reverse_proxy 127.0.0.1:8080
    }

nginx:

    server {
        listen 443 ssl;
        server_name monitoring.example.test;
        ssl_certificate     /etc/ssl/monitoring.crt;
        ssl_certificate_key /etc/ssl/monitoring.key;
        location / {
            proxy_pass http://127.0.0.1:8080;
            proxy_set_header Host $host;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto https;
            # Live updates are a stream: not buffered.
            proxy_buffering off;
            proxy_read_timeout 1h;
        }
    }

`listen = "unix:/run/nuthatch/http.sock"` instead of an address keeps
everyone else on the machine out, but the socket is for nuthatch's own
user alone: only a proxy that runs as that user can use it (as
`tailscale serve` can, README).

## Updating

    cd /opt/nuthatch && sudo git pull && sudo pnpm install --frozen-lockfile && sudo pnpm build
    sudo systemctl restart nuthatch

nuthatch's store is migrated when it starts; back it up first.

## Going back

An older nuthatch refuses a store a newer one has migrated. So: stop the
service, check out the commit you came from, put the store's backup
back, build, and start it.

    sudo systemctl stop nuthatch
    cd /opt/nuthatch && sudo git checkout <previous commit> && sudo pnpm install --frozen-lockfile && sudo pnpm build
    sudo cp <backup of the store> <store>
    sudo systemctl start nuthatch
