# Dashboards

A dashboard is panels on a grid of 12 columns, one time range for all of
them, and what it is about (its subjects) in a row at the top. Anyone
who logs in has their own, and may share one with everyone.

## Starting

Everyone has an **Overview** from the start: all hosts, the service
problems, the alerts, and each host group. **New** makes a whole
dashboard in one click:

- **Overview**, again.
- **For a host or group**: any host, a host group, a service group or a
  host as its subject, with panels that follow it: its status, uptime,
  problems, what recovered, and a graph of each number most of it has.
  Other subjects added at the top are shown by the same panels.
- **Blank**.
- **Import**: a file another dashboard was exported to.

**Pin** on a host's or service's page puts its status on the dashboard
pinned to last (or changed last, or a new one), and each graph there has
a Pin for that number. **Undo** takes it off again; **Change** moves it.

## Subjects

The row at the top holds **All** and each subject: a host, a host group,
a service group, or **any host** (of a host group, if given), picked from
a list beside it. **+** adds one, from one search (any host, the groups,
the hosts); ✕ beside the chosen one takes it away. Whoever may change the
dashboard does this on a phone too. The one chosen is in the page's
address, so a link opens on it.

A panel that follows (marked with a dot) shows the subject chosen, and
All shows everything:

| Panel | A host | A host group | A service group |
|---|---|---|---|
| Hosts | its card and a tile per service | a tile per host | a tile per service |
| Uptime | the host's | its hosts' together | its services' together |
| Problems, Alerts | the host's | its hosts' | its services' |
| Graph | the number of that check | a line per host that has it | a line per service that has it |

A graph that follows names a check and a number (*disk · used*), not a
host: what is chosen and has no such check shows None. Groups are asked
for their members each time, so a host added to a group is on the
dashboard at once. Other panels name what they show and stay on it; a
panel's settings say which it is (**Follows the subject**). With subjects
at the top, a panel from the tray follows them.

A dashboard from before subjects, with a host chosen at the top, opens
with an **any host** subject, and its panels about the chosen host follow
it.

## Panels

| Panel | Shows |
|---|---|
| Hosts | everything or a host group: counts and a tile per host, with a dot when one of its services is not OK; a service group: counts and a tile per service; one host: its card and a tile per service; one service: its card |
| Problems | hosts or services: problems nobody has taken care of, acknowledged, in a downtime, or recovered within the range |
| Number | the first number of a check, coloured by its thresholds (with a bar when it has a maximum) |
| Graph | numbers of checks over the range, lines of one unit together |
| Alerts | alerts or notifications within the range |
| Uptime | the share of the range up or OK; for a group, the lowest hosts too |
| Note | text; its web addresses are links |
| Diagram | a draw.io drawing whose shapes take the states of the hosts and services they show ([below](#diagrams)) |

A Number and a Graph are one panel: made larger, a number becomes a
graph, and smaller, a graph a number.

What can be worked out is not asked: a panel's title comes from what it
shows, lists show as many rows as fit, and a metric is a number or a
graph by its size. A panel's outline takes the colour of the worst it
shows. What a panel shows is chosen in the panel, from a list
(everything, the host groups, the service groups, the hosts; › opens a
host's services or numbers), or by a few words: every group, host,
service or number with them all.

## Changing

Whoever may change a dashboard arranges it in place, on a wide screen:
**+ Panel** opens the tray (open already on an empty dashboard), whose panels are dragged onto the grid (a
dashed box shows where they land) or clicked; a panel moves by its grip
and resizes by its corner; the gear opens its settings (title, what it
shows, and what else its kind has); ⧉ duplicates it. Every change is
kept at once; **Undo** (or Ctrl+Z) takes back one step. The ⋯ menu has
sharing, **Export** and **Delete**. An exported file is read by any
nuthatch since subjects, and files exported before them are read too.

## Diagrams

<img src="screenshots/desktop-diagram.png" alt="A diagram of the demo site: boxes for its hosts in rows, outlined in their states, with marks for services that are not OK and numbers on two of them" width="80%">

A **Diagram** panel shows a drawing made in [draw.io](https://www.drawio.com)
(diagrams.net), with each shape that names a host or a service in its
state: an outline of the state's colour, a wash of it when not OK, a
mark on a host's corner with how many of its services are not OK, and
numbers written on the shape. A line can take a state too. A click on a
shape opens the host's or service's page; hovering says its state and
output. The gear shows the drawing it has, with **Download**: to change
it, download it, open it in draw.io (the app, or app.diagrams.net),
change and save it, and choose the file again (**Replace with**); *How to
make or change a drawing* there says the same, step by step. It takes:

- **a .drawio file**, drawn by nuthatch: boxes, rounded boxes, ellipses,
  rhombuses, containers (swimlanes), text and lines with their arrows,
  in the drawing's colours and fonts. Not drawn: pictures and icons; a
  label's HTML gives bold, italic, a size and a colour, no more.
- **an SVG draw.io exported** (File, Export as, SVG, with *Include a
  copy of my diagram*): shown as draw.io drew it, icons too. The copy of
  the drawing in it is where nuthatch finds its shapes.

What a shape shows:

- a line of its label that is a **host's name** (`web1`, or `web1 · web
  server`): that host;
- or its property **`nuthatch`** (draw.io: select it, Edit Data, add a
  property), one or more separated by `;`:

  | Value | Shows |
  |---|---|
  | `web1` | the host's state |
  | `web1/http` | the service's state |
  | `db1/postgres:time` | the number `time` of the service, written on the shape (with its unit, or else its name: `3 connections`) |

  The first host or service gives the colour. A line only shows what its
  property says.

What the drawing names and nuthatch does not have is drawn dashed and
grey, and counted at the panel's foot. A drawing is kept with the
dashboard (so exporting it takes the drawing along), at most 900 KB as
kept, and a dashboard at most 2 MB with all its drawings; a label is
read up to 4000 characters, a compressed drawing up to 4 MB inflated: an SVG is kept without the pictures draw.io adds of each label,
which are most of its size. [examples/demo-site.drawio](examples/demo-site.drawio)
is the demo site's (`dev/`).

**Safe to share.** A shared dashboard's drawing is seen by everyone, so
nuthatch draws it on the server and shows only what a drawing is made
of: an SVG keeps the elements, attributes and CSS of a drawing from a
list, and loses any script, handler, link out and picture not inside the
file; a .drawio file is drawn by nuthatch from numbers and text. The
states are asked for as the one looking, like every panel's.

**Elsewhere.** `GET /api/v1/diagram?dashboard=<id>` (or `?title=<its
title>`), with `&panel=<its place among the panels>` (else the first
diagram), answers the drawing with the states, as the one asking may see
them: `{svg, worst, bound, missing}`. With `&format=svg` it is the SVG
alone, which may load and run nothing, and, asked with an API token,
`&base=<nuthatch's address>` makes each shape a link to its page there.
A read-only token may ask for it: another page can show a site's
diagram without a password. Such a token reads the labels of every
diagram its user may see (their own dashboards and the shared ones); the
states, as for any query, only of what that user may see.

## Time

One time for all the panels. At hand: 1h, 6h, 24h and 7d; **⋯** has
15m to 90d, Today, Yesterday, This week, Last month (by the looker's
calendar), and **From … To …**. A range chosen by whoever may change the
dashboard is kept with it; anyone else's goes in the page's address.

**‹** and **›** step back and forward by as long as is shown, and a
graph dragged across with a mouse shows that stretch. These are in the
address alone, so a link opens on the same stretch; **Zoom out** doubles
it, **Now** returns to the range. Graphs reach back as far as nuthatch
keeps numbers (`[graphs] days`); history and availability, as far as the
engines' logs.

**Wall** shows the panels alone, full screen. On the list of dashboards,
ticking several and **Wall** shows them in turn, every so many seconds.

## Whose

- A dashboard is changed by its owner, and a shared one by anyone who is
  not read-only; only its owner deletes it. Each change is in the audit
  log. A user keeps at most 100.
- A shared dashboard shows everyone the names its panels were given:
  hosts, services, groups, titles and notes, also to those who may not
  see those hosts.
- A dashboard holds no data, only what its panels ask for, and each panel
  asks as the one who looks: the same dashboard shows an administrator
  everything and another user what is theirs.
- Kept in nuthatch's store, not in the engines' config.

## Where nuthatch opens

nuthatch's address, the logo and the installed app open the Overview,
and **Dashboards** in the menu the dashboard opened last (or the list,
before any); or both open a dashboard chosen to start on (the list stays
a link away, above each dashboard): in a dashboard's **⋯** menu, **Start
here**, for oneself. Someone with the role config_edit may also choose
**Start here for everyone** on a shared dashboard: it opens for each user
who has chosen none. A user's own choice comes first; a dashboard deleted,
or no longer shared with them, is passed over. The Overview stays in the
menu (`/overview`).
