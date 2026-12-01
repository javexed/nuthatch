# The assistant

A chat beside the pages that reads what the engines say and explains it:
why a service is critical, what changed before an alert, whether several
problems are one. A problem host's or service's page also gets an
**Explain** button. It answers with the model service set on the Config
page: Claude through Anthropic's API, a local model through Ollama, or any
service that speaks OpenAI's chat completions.

It can only read. It acknowledges nothing, sets no downtime and changes
no config; where an action would help, it says which.

## Setting it up

Someone with the role `config_edit` turns it on on the Config page,
under Assistant: tick **On**, name who may use it (login names, or `*`
for everyone who logs in; a paid service costs money per question, so
name people), and pick the service:

| Service | Address (when left empty) | Key |
|---|---|---|
| Anthropic | `https://api.anthropic.com` | needed |
| Ollama | `http://127.0.0.1:11434` | only where a proxy in front asks for one |
| OpenAI-compatible | `https://api.openai.com/v1` | as the service asks |

OpenAI-compatible covers OpenAI, OpenRouter, vLLM, llama.cpp's server,
LM Studio, LocalAI and others: give the address up to and including `/v1`.
The model field suggests the models the service lists.

- **Effort** (Anthropic): `low` to `max`. Higher looks further and costs
  more.
- **Context** (Ollama): how many tokens the model may hold, sent as
  `num_ctx`; 16384 when not changed. Ollama's own default, 4096, is too
  small for the assistant's tool answers. Through Ollama's `/v1` address
  (as OpenAI-compatible) this cannot be set, so use Ollama's own.
- Ollama is asked with thinking off: on small models it takes most of
  an answer's time.
- The model has to call tools. With Ollama, the model list shows each
  model's size and sorts them: **Recommended**, the others that call
  tools, and, greyed out, those that cannot. **Get a model** has Ollama
  fetch one by its name (`qwen3:8b`), with its progress shown; a model is
  gigabytes, and leaving the page stops it.
- Which Ollama model: in a comparison of nine on a demo site (late
  2026, an 8 GB GPU), `qwen3:8b` was the only one that looked things up
  every time and got every fact right, in 5 to 25 seconds. Several others
  called no tools and named hosts that do not exist; vision models
  (`qwen3-vl`) took minutes. The larger `qwen3:14b` and `qwen3:32b` need
  about 12 and 24 GB. Small local models follow the instructions less
  closely than Claude: they may write Markdown, or state a value they did
  not read.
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

## What leaves the machine

Each question, the conversation before it, and what the assistant reads
to answer it go to the model service: host and service names, addresses,
states, plugin output, log lines, numbers. With Ollama or another model
on this machine, nothing leaves it. See
[SECURITY.md](../SECURITY.md#what-leaves-the-machine).

What a monitored host writes reaches the model as data. A host could
write output meant to steer it; with no tool that changes anything, the
most that can do is a misleading answer.

## Limits

- One answer at a time per user, of at most 12 requests to the model.
- A conversation is kept in the browser while the page is open, up to 40
  turns; nothing of it is kept on the server.
- Each answer is logged with its steps and tokens in the audit log, not
  its text.
- When a Claude model declines a request, the API tries it once more on
  another model (Anthropic's server-side fallback) before saying so;
  for the models that have one (Opus 5 and later, Sonnet 5.5, Fable).
- Each change of the settings is in the audit log: service, address,
  model, and whether a key was set, kept or removed.
