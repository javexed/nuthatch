# The assistant

A chat beside the pages that reads what the engines say and explains it:
why a service is critical, what changed before an alert, whether several
problems are one. A problem host's or service's page also gets an
**Explain** button. It answers with the model service set on the Config
page: Claude through Anthropic's API, a local model through Ollama, or any
service that speaks OpenAI's chat completions.

It changes nothing by itself. Where an acknowledgement, a downtime, a
recheck or a comment would help, it can propose one as a card in the chat,
which the user applies or not: see
[Actions it proposes](#actions-it-proposes).

## Setting it up

Someone with the role `config_edit` turns it on on the Config page,
under Assistant: tick **On**, name who may use it (login names, or `*`
for everyone who logs in; a paid service costs money per question, so
name people), and choose where the model is:

- **Claude**: Anthropic's API, with a key.
- **At an address**: a model service, found by asking it. Type an
  address or a host name (`gpu-box`, `192.0.2.5:1234`,
  `https://llm.example.com`); nuthatch tries it (and, without a port,
  Ollama's 11434) and says what answers: **Ollama** (`/api/tags`), an
  **OpenAI-compatible** service (`/v1/models`: OpenAI, OpenRouter, vLLM,
  llama.cpp's server, LM Studio, LocalAI and others), or **Anthropic**,
  and how many models it has. When the page opens before anything is
  set, a service answering on this machine's usual ports (11434 Ollama,
  1234 LM Studio, 8080 llama.cpp, 8000 vLLM) is filled in.

When nothing answers, or not as it should, one line says what to do:
Ollama not installed on this machine (with the install command, or
ollama.com's download page off Linux), installed but not running,
listening only to itself on another machine (`OLLAMA_HOST=0.0.0.0`),
no answer at all (a firewall), no such host, an untrusted certificate,
something that is no model service, a key needed or refused, or an
Ollama with no models yet. The model field lists the models the
service has.

- **Effort** (Anthropic): `low` to `max`. Higher looks further and costs
  more.
- **Context** (Ollama): how many tokens the model may hold, sent as
  `num_ctx`; 16384 when not changed. Ollama's own default, 4096, is too
  small for the assistant's tool answers. Through Ollama's `/v1` address
  (as OpenAI-compatible) this cannot be set, so use Ollama's own.
- Ollama is asked with thinking off: on small models it takes most of
  an answer's time.
- The model has to call tools. With Ollama, the model list shows each
  model's size and colour: **green** did well in tests, **yellow** was
  right sometimes or is untested, **red** did poorly, or calls no tools
  and cannot be chosen.
  **Get a model** has Ollama fetch one by its name (`qwen3:8b`), says its
  download size (from Ollama's registry) and, for an Ollama on this
  machine, whether it fits the GPU, fits but the GPU is in use now, or
  is too big and runs partly on the CPU; it suggests the green ones not
  there yet, with the GPU memory each needs;
  a model is gigabytes, and leaving the page stops it.
- **Test** tries the chosen model on this site: it asks which hosts are
  down (names, or none) and how many services are critical (the number
  alone), answers nuthatch reads too, before and after, and checks that
  the model looked them up, answered as asked, and got them right. A
  failure of the service (unreachable, a key refused) is said, and not
  held against the model. It takes
  under a minute for a good model, a few for a slow one. A model tested
  here is green or red by that test, whatever the list below says. Small
  local models follow the instructions less closely than Claude: they may
  write Markdown, or state a value they did not read.
- Which Ollama model: see [Models that do well](#models-that-do-well).
  For an Ollama on this machine, the page shows its GPUs (NVIDIA, AMD,
  Apple) and memory, and the best rated model that fits them, or that
  no rated model does well with that much: none does with 8 GB yet.
- Which Claude model: Opus answers best, Sonnet costs less, Haiku least.

The key is kept in the store and never shown again; Remove key takes it
away. Turning it off keeps the settings for when it is turned on again.

It can also be turned on in the config file, which is where it starts
until the Config page saves something:

    [assistant]
    users = ["ann", "bob"]
    model = "claude-opus-5-5"   # optional
    effort = "medium"           # optional A key is sent only over HTTPS, or to this machine or the tailnet,
and is dropped when the service or address changes. Until a model (and,
for Anthropic, a key) is set, nobody sees the assistant.

## What it reads, and as whom

The assistant has two tools: a Livestatus query (any table the pages
read: hosts, services, the log, history, comments, downtimes, groups) and
the history of a check's numbers from `[graphs]`. Both go through the
same checks as the pages, as the user who asks: a user limited to their
contact's hosts gets an assistant limited the same way, and columns or
tables that need a role need it here too. A site's rows come from that
site's nuthatch, as they do on the pages.

## Actions it proposes

The assistant can propose four actions, the same as the host's and
service's pages: **acknowledge**, **downtime**, **recheck** and
**comment**. Each shows as a card under the answer: what it does, on which
backend, every host or service it is about, the comment and, for a
downtime, how many hours from when it is applied (the card shows until
when). The comment and the hours can be changed; the objects cannot.
**Apply** sends it, **Dismiss** takes the card away.

- Nothing is sent until the user applies it. Apply sends the commands
  the pages' buttons would (an acknowledgement that stays until the
  object recovers and notifies; a fixed downtime, for a host its
  services too) to the same endpoint, with the same checks as the user's
  own clicks. Each card shown is in the audit log ("assistant
  proposed"), and the commands applied from it are marked "(proposed by
  the assistant)": the browser says so, so the mark can be matched
  against the cards, but it is not proof by itself.
- A card is checked before it is shown: each object has to be there and
  shown to the user, and the user has to be allowed to send commands
  about it. Otherwise there is no card, and the model is told why. For a
  site reached through its nuthatch, that site decides when the card is
  applied.
- A card is about 1 to 20 objects on one backend; a downtime lasts 1
  to 168 hours (7 days); an answer has at most 5 cards. Checks or
  notifications off, check results, deleting and config are not
  proposed: the assistant says where they are.
- A card is applied once. Clear takes all of them away.
- The model test and MCP propose nothing: there, the assistant only
  reads.

## What leaves the machine

Each question, the conversation before it, and what the assistant reads
to answer it go to the model service: host and service names, addresses,
states, plugin output, log lines, numbers. With Ollama or another model
on this machine, nothing leaves it. See
[SECURITY.md](../SECURITY.md#what-leaves-the-machine).

What a monitored host writes reaches the model as data. A host could
write output meant to steer it. The model is told not to follow it, but
the most it can do is a misleading answer, or a card the user is shown in
full and has to apply: read a card before applying it.

## Limits

- One answer at a time per user, of at most 12 requests to the model,
  and at most 5 cards.
- A conversation is kept in the browser while the page is open, up to 40
  turns; nothing of it is kept on the server.
- Each answer is logged with its steps and tokens in the audit log, not
  its text.
- When a Claude model declines a request, the API tries it once more on
  another model (Anthropic's server-side fallback) before saying so;
  for the models that have one (Opus 5 and later, Sonnet 5.5, Fable).
- Each change of the settings is in the audit log: service, address,
  model, and whether a key was set, kept or removed.

## Models that do well

How Ollama models did on the demo site with `dev/assistant-bench`: ten
runs of the Test above each, every other one with a host down and two
services critical that the bench sets itself (busy), the others without
(quiet; the demo site has problems of its own then too). These are the
ratings the list's colours come from, in `server/src/model-ratings.json`:
good is right every run, mixed right in half or more, poor in fewer.
GPU memory is what the model needs to run on the GPU alone; with less,
Ollama runs part of it on the CPU, right as often but slower.

| Model | GPU memory | Right | Busy | Quiet | Time per answer | Rating |
|---|---|---|---|---|---|---|
| `ornith:9b` | 9 GB | 6 of 10 | 3 of 5 | 3 of 5 | about 11 s | mixed |
| `qwen3.5:4b` | 6 GB | 2 of 10 | 1 of 5 | 1 of 5 | about 9 s | poor |
| `qwen3:8b` | 8 GB | 0 of 10 | | | about 3 s | poor: says none are down when some are, miscounts |
| `gemma4:e4b`, `granite4:tiny-h` | 7 to 10 GB | 0 of 10 | | | under 10 s | poor: wrong answers |
| `mistral:7b`, `granite3.3:8b`, `gemma4:e2b` | 7 to 8 GB | 0 of 10 | | | under 10 s | poor: looked nothing up |
| `qwen3-vl:8b` | 9 GB | | | | minutes | poor: too slow |
| `bonsai-2:9b` | 5 GB | 1 of 10 | 0 of 5 | 1 of 5 | about 7 s | poor: says none are down, miscounts |
| `mimo-v2.6:9b` | 10 GB | 0 of 10 | | | about 17 s | poor: says none are down, miscounts |

Tested on 2026-12-01 with an 8 GB GPU, and bonsai-2 and mimo on
2026-12-04 with Ollama 0.40.19. No model that fits 8 GB was right every
time, nor even reliably: for a site with problems, a small local model is
a guess. Larger models (16 GB and more) are not rated yet, nor nimble and
nemotron-3.5, nor Claude; Test rates any of them on a site.

To rate others: `dev/up naemon`, `dev/up checkd`, pull the models, then
`dev/assistant-bench --write MODEL...`.

