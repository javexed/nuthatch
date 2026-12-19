<script setup lang="ts">
// The assistant's settings, for config_edit: on or off, for whom, which
// service it asks, where, which model, and the key. The key is kept on the server, never shown
// again.
import type { AssistantService, AssistantSettings, Hardware, ModelInfo, ModelSize, ModelTest, ProbeAnswer, SetupAnswer, SetupHint } from '@nuthatch/api'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api, useSession } from '../stores/session'

const session = useSession()
const NAMES: Record<AssistantService, string> = { anthropic: 'Anthropic', ollama: 'Ollama', openai: 'OpenAI-compatible' }
const ADDRESS: Record<AssistantService, string> = {
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://127.0.0.1:11434',
  openai: 'https://api.openai.com/v1',
}
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const GUIDE: Partial<Record<AssistantService, string>> = {
  ollama: 'Green did well in tests, yellow was right sometimes or is untested, red did poorly or cannot look things up. Test tries the chosen model on this site.',
  anthropic: 'Opus answers best, Sonnet costs less, Haiku least.',
}

const saved = ref<AssistantSettings | null>(null)
const on = ref(false)
const users = ref('')
const service = ref<AssistantService>('anthropic')
const url = ref('')
const model = ref('')
const effort = ref<AssistantSettings['effort']>('medium')
const context = ref(16384)
const key = ref('')
const models = ref<string[]>([])
const details = ref<ModelInfo[]>([])
const tests = ref<Record<string, ModelTest>>({})
const suggested = ref<{ name: string; gpu_gb?: number }[]>([])
const testing = ref<AbortController | null>(null)
const pullName = ref('')
const pulling = ref<AbortController | null>(null)
const pullStatus = ref('')
const pullTotal = ref(0)
const pullDone = ref(0)
const busy = ref(false)
const error = ref('')
/** Claude, or a model service at an address, found by asking it. */
const where = ref<'claude' | 'address'>('claude')
const address = ref('')
const probed = ref<ProbeAnswer | null>(null)
const probing = ref(false)
const setup = ref<SetupAnswer | null>(null)
const hardware = ref<Hardware | null>(null)
const advice = ref<{ gpu_gb: number; best?: string } | null>(null)
const size = ref<ModelSize | null>(null)

/** The kept key still goes with what the form shows. */
const keyKept = computed(() => {
  const s = saved.value
  return !!s?.key && s.service === service.value && s.url === (url.value.trim().replace(/\/+$/, '') || ADDRESS[service.value])
})

function show(s: AssistantSettings) {
  saved.value = s
  on.value = s.on
  users.value = s.users.join(', ')
  service.value = s.service
  url.value = s.url === ADDRESS[s.service] ? '' : s.url
  where.value = s.service === 'anthropic' && url.value === '' ? 'claude' : 'address'
  address.value = where.value === 'address' ? s.url : ''
  model.value = s.model
  effort.value = s.effort
  context.value = s.context
  key.value = ''
}

async function list() {
  try {
    const got = await api.assistantModels(service.value, url.value.trim(), key.value.trim() || undefined)
    models.value = got.models
    details.value = got.details ?? []
    tests.value = got.tests ?? {}
    suggested.value = got.suggested ?? []
    hardware.value = got.hardware ?? null
    advice.value = got.advice ?? null
  } catch {
    models.value = []
    details.value = []
    tests.value = {}
    suggested.value = []
    hardware.value = null
    advice.value = null
  }
}

/** Asks the address typed what it is, and takes what answers there. */
async function probe() {
  const typed = address.value.trim()
  probed.value = null
  if (typed === '') return
  probing.value = true
  try {
    const got = await api.probeAssistant(typed, key.value.trim() || undefined)
    if (address.value.trim() !== typed) return
    probed.value = got
    if (!got.found) {
      models.value = []
      details.value = []
      hardware.value = null
      advice.value = null
      return
    }
    const before = service.value
    service.value = got.found.service
    url.value = got.found.url
    if (got.found.service !== before) model.value = got.found.service === saved.value?.service ? saved.value.model : ''
    void list()
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    probing.value = false
  }
}

/** What answers at the address, in a line. */
const found = computed(() => {
  const f = probed.value?.found
  if (!f) return ''
  return [`${NAMES[f.service]}${f.version ? ` ${f.version}` : ''}`, f.models !== undefined ? `${f.models} model${f.models === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ')
})

/** What is wrong, and what to do: shown only then. */
const hint = computed<{ text: string; code?: string; link?: string } | null>(() => {
  if (where.value !== 'address') return null
  const p = probed.value
  const platform = p?.platform ?? setup.value?.platform ?? ''
  let h: SetupHint | undefined = p?.hint
  // Nothing typed and nothing answers here: what this machine lacks.
  if (!p && address.value.trim() === '' && setup.value && setup.value.local.length === 0) h = setup.value.ollama_installed ? 'start-ollama' : 'install-ollama'
  const port = p?.port ?? 11434
  switch (h) {
    case 'install-ollama':
      return platform === 'linux'
        ? { text: 'Ollama is not installed on this machine. To install it:', code: 'curl -fsSL https://ollama.com/install.sh | sh' }
        : { text: 'Ollama is not installed on this machine:', link: 'https://ollama.com/download' }
    case 'start-ollama':
      return platform === 'linux' ? { text: 'Ollama is installed but not running. To start it:', code: 'sudo systemctl enable --now ollama' } : { text: 'Ollama is installed but not running: start the Ollama app.' }
    case 'listen-remote':
      return { text: `Nothing answers on port ${port} there. If Ollama runs there, it listens only to itself: set OLLAMA_HOST=0.0.0.0 for it, with`, code: 'sudo systemctl edit ollama' }
    case 'firewall':
      return { text: `No answer from port ${port}: a firewall may be in the way.` }
    case 'unknown-host':
      return { text: 'No such host.' }
    case 'tls':
      return { text: `Its certificate is not trusted${p?.detail ? `: ${p.detail}` : '.'}` }
    case 'not-a-model-service':
      return { text: 'Something answers there, but not a model service.' }
    case 'needs-key':
      return { text: p?.detail === 'it needs a key' ? 'It needs an API key.' : `${(p?.detail ?? 'It needs an API key').replace(/^./, (c) => c.toUpperCase())}.` }
    case 'no-models':
      return { text: 'Ollama has no models yet: get one below.' }
    default:
      return null
  }
})

/** This machine's GPUs, for an Ollama on it. */
const gpuLine = computed(() => {
  const hw = hardware.value
  if (!hw || service.value !== 'ollama') return ''
  if (hw.gpus.length === 0) return `No GPU · ${hw.ram_gb} GB memory`
  return hw.gpus.map((g) => `${g.name} · ${g.total_gb} GB${g.free_gb !== undefined ? `, ${g.free_gb} GB free` : ''}`).join('; ')
})
const adviceLine = computed(() => {
  const a = advice.value
  if (!a || service.value !== 'ollama') return ''
  if (a.best) return `Best rated for ${a.gpu_gb} GB: ${a.best}`
  return a.gpu_gb > 0 ? `No rated model does well with ${a.gpu_gb} GB.` : 'No rated model does well without a GPU.'
})

/** Where the model is known: Claude, or a service that answered at the address. */
const known = computed(() => where.value === 'claude' || !!probed.value?.found)

const FITS = { fits: 'fits the GPU', busy: 'fits the GPU, which other programs use now', spills: 'too big for the GPU: slow' } as const
const sizeLine = computed(() => {
  const z = size.value
  if (!z?.bytes) return ''
  return [`${(z.bytes / 1e9).toFixed(1)} GB`, z.fit ? FITS[z.fit] : ''].filter(Boolean).join(' · ')
})
let sizing: ReturnType<typeof setTimeout> | undefined
watch(pullName, (name) => {
  clearTimeout(sizing)
  size.value = null
  if (name.trim() === '') return
  sizing = setTimeout(async () => {
    try {
      const got = await api.modelSize(name.trim(), url.value.trim())
      if (pullName.value === name) size.value = got
    } catch {
      size.value = null
    }
  }, 400)
})

watch(where, (now) => {
  if (saved.value === null) return
  probed.value = null
  error.value = ''
  if (now === 'claude') {
    service.value = 'anthropic'
    url.value = ''
    model.value = saved.value.service === 'anthropic' ? saved.value.model : ''
    void list()
    return
  }
  if (address.value.trim() === '' && setup.value?.local[0]) address.value = setup.value.local[0].url
  void probe()
})

function keyChanged() {
  if (where.value === 'address') void probe()
  else void list()
}

/** Ollama's models, sorted into those to use, those that call tools, and those that cannot. */
const groups = computed(() => {
  const good = details.value.filter((d) => rating(d) === 'good')
  const mixed = details.value.filter((d) => rating(d) === 'mixed')
  const tools = details.value.filter((d) => rating(d) === 'untested')
  const poor = details.value.filter((d) => rating(d) === 'poor')
  const without = details.value.filter((d) => rating(d) === 'none')
  return { good, mixed, tools, poor, without }
})
/** A test on this site goes first, then nuthatch's own rating. */
function rating(d: ModelInfo): 'good' | 'mixed' | 'untested' | 'poor' | 'none' {
  if (d.tools === false) return 'none'
  const here = tests.value[d.name]
  if (here) return here.ok ? 'good' : 'poor'
  return d.rating ?? 'untested'
}
const tested = computed(() => tests.value[model.value])

async function test() {
  const name = model.value.trim()
  if (name === '' || testing.value) return
  const stop = new AbortController()
  testing.value = stop
  error.value = ''
  try {
    const result = await api.testModel(service.value, url.value.trim(), name, key.value.trim() || undefined, stop.signal)
    tests.value = { ...tests.value, [name]: result }
  } catch (err) {
    if (!stop.signal.aborted) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    testing.value = null
  }
}
const chosen = computed(() => details.value.find((d) => d.name === model.value))
const offerList = computed(() => service.value === 'ollama' && details.value.length > 0)
const missing = computed(() => (offerList.value && model.value !== '' && !details.value.some((d) => d.name === model.value) ? model.value : ''))
const shown = (d: ModelInfo) => [d.name, d.size, tests.value[d.name] ? 'tested here' : ''].filter(Boolean).join(' · ')

async function pull() {
  const name = pullName.value.trim()
  if (name === '' || pulling.value) return
  const stop = new AbortController()
  pulling.value = stop
  pullStatus.value = ''
  pullTotal.value = 0
  pullDone.value = 0
  error.value = ''
  let finished = false
  try {
    await api.pullModel(
      url.value.trim(),
      name,
      (e) => {
        if (e.kind === 'progress') {
          pullStatus.value = e.status
          pullTotal.value = e.total ?? 0
          pullDone.value = e.completed ?? 0
        } else if (e.kind === 'done') finished = true
        else error.value = e.error
      },
      stop.signal,
      key.value.trim() || undefined,
    )
    // A stream that ends without done or an error: not fetched.
    if (!finished && !error.value && !stop.signal.aborted) error.value = 'the model was not fetched'
    if (finished) {
      await list()
      if (model.value === '' || !details.value.some((d) => d.name === model.value)) model.value = name
      pullName.value = ''
    }
  } catch (err) {
    if (!stop.signal.aborted) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    pulling.value = null
    pullStatus.value = ''
  }
}

onBeforeUnmount(() => {
  clearTimeout(sizing)
  pulling.value?.abort()
  testing.value?.abort()
})

async function save(removeKey = false) {
  busy.value = true
  error.value = ''
  try {
    const typed = key.value.trim()
    const who = users.value.split(',').map((u) => u.trim()).filter(Boolean)
    show(
      await api.setAssistantSettings({
        on: on.value,
        users: who,
        service: service.value,
        url: url.value.trim(),
        model: model.value.trim(),
        effort: effort.value,
        context: context.value,
        ...(removeKey ? { key: '' } : typed !== '' ? { key: typed } : {}),
      }),
    )
    await session.load()
    void list()
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  try {
    const s = await api.assistantSettings()
    show(s)
    try {
      setup.value = await api.assistantSetup()
    } catch {
      setup.value = null
    }
    // Not set up yet, and a model service answers here: that one.
    const local = setup.value?.local[0]
    if (s.model === '' && local) {
      where.value = 'address'
      address.value = local.url
    }
    if (where.value === 'address') void probe()
    else void list()
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  }
})

// Turned on with nobody named: the one turning it on.
watch(on, (now) => {
  if (now && users.value.trim() === '') users.value = session.session?.user ?? ''
  if (now && models.value.length === 0) void list()
})
</script>

<template>
  <form class="card section assistant-key" aria-label="Assistant" @submit.prevent="save()">
    <div class="section-head">
      <h2>Assistant</h2>
      <label class="check"><input v-model="on" type="checkbox" role="switch" class="switch" name="assistant-on" /> On</label>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="on" class="fields">
    <label class="wide">
      Who may use it
      <input v-model="users" name="assistant-users" autocomplete="off" required placeholder="names, or * for everyone" />
    </label>
    <fieldset class="wide where">
      <legend>Model service</legend>
      <label class="check"><input v-model="where" type="radio" name="assistant-where" value="claude" :disabled="busy" /> Claude</label>
      <label class="check"><input v-model="where" type="radio" name="assistant-where" value="address" :disabled="busy" /> At an address</label>
    </fieldset>
    <label v-if="where === 'address'" class="wide">
      Address
      <input v-model="address" name="assistant-address" autocomplete="off" placeholder="127.0.0.1:11434" aria-describedby="assistant-found" @change="probe" />
    </label>
    <p v-if="where === 'address' && (probing || found)" id="assistant-found" class="wide found" role="status">{{ probing ? '…' : found }}</p>
    <p v-if="hint" class="wide hint">
      {{ hint.text }}
      <code v-if="hint.code">{{ hint.code }}</code>
      <a v-if="hint.link" :href="hint.link" target="_blank" rel="noopener">{{ hint.link }}</a>
    </p>
    <p v-if="gpuLine" class="wide guide">{{ gpuLine }}<template v-if="adviceLine"> · {{ adviceLine }}</template></p>
    <template v-if="known">
    <label>
      Model
      <span v-if="offerList" class="rated">
      <span v-if="chosen" class="dot" :class="rating(chosen)" aria-hidden="true"></span>
      <select v-model="model" name="assistant-model" required>
        <option value="" disabled>choose</option>
        <option v-if="missing" :value="missing">{{ missing }} (not on Ollama)</option>
        <optgroup v-if="groups.good.length" label="Recommended">
          <option v-for="d in groups.good" :key="d.name" :value="d.name" class="good">{{ shown(d) }}</option>
        </optgroup>
        <optgroup v-if="groups.mixed.length" label="Right sometimes">
          <option v-for="d in groups.mixed" :key="d.name" :value="d.name" class="mixed">{{ shown(d) }}</option>
        </optgroup>
        <optgroup v-if="groups.tools.length" label="Untested">
          <option v-for="d in groups.tools" :key="d.name" :value="d.name" class="untested">{{ shown(d) }}</option>
        </optgroup>
        <optgroup v-if="groups.poor.length" label="Poor">
          <option v-for="d in groups.poor" :key="d.name" :value="d.name" class="poor">{{ shown(d) }}</option>
        </optgroup>
        <optgroup v-if="groups.without.length" label="Without tools">
          <option v-for="d in groups.without" :key="d.name" :value="d.name" class="poor" disabled>{{ shown(d) }}</option>
        </optgroup>
      </select>
      </span>
      <input v-else v-model="model" name="assistant-model" autocomplete="off" required list="assistant-models" @focus="models.length === 0 && list()" />
      <datalist id="assistant-models">
        <option v-for="m in models" :key="m" :value="m" />
      </datalist>
    </label>
    <label v-if="service === 'anthropic'">
      Effort
      <select v-model="effort" name="assistant-effort">
        <option v-for="e in EFFORTS" :key="e" :value="e">{{ e }}</option>
      </select>
    </label>
    <label v-if="service === 'ollama'">
      Context
      <input v-model.number="context" name="assistant-context" type="number" min="2048" max="262144" step="1024" required />
    </label>
    <div v-if="model.trim() !== ''" class="wide test">
      <button v-if="!testing" type="button" class="plain" :disabled="busy" @click="test">Test</button>
      <button v-else type="button" class="plain" @click="testing.abort()">Stop</button>
      <span v-if="testing" role="status">Testing {{ model }}…</span>
      <span v-else-if="tested" role="status" :class="tested.ok ? 'right' : 'wrong'">
        {{ tested.ok ? 'Right' : 'Wrong' }}, {{ tested.seconds }} s an answer<template v-for="c in tested.checks.filter((c) => !c.ok)" :key="c.question">; {{ c.question }}: {{ c.why }}</template>
      </span>
    </div>
    <p v-if="GUIDE[service]" class="wide guide">{{ GUIDE[service] }}</p>
    <div v-if="service === 'ollama'" class="wide pull">
      <label>
        Get a model
        <input v-model="pullName" name="assistant-pull" autocomplete="off" list="assistant-suggested" :placeholder="suggested[0]?.name ?? ''" :disabled="!!pulling" @keydown.enter.prevent="pull" />
        <datalist id="assistant-suggested">
          <option v-for="r in suggested" :key="r.name" :value="r.name">{{ r.gpu_gb ? `${r.gpu_gb} GB` : '' }}</option>
        </datalist>
      </label>
      <span v-if="sizeLine && !pulling" class="size">{{ sizeLine }}</span>
      <button v-if="!pulling" type="button" :disabled="pullName.trim() === ''" @click="pull">Get</button>
      <button v-else type="button" class="plain" @click="pulling.abort()">Stop</button>
      <span v-if="pulling" class="progress">
        <progress v-bind="pullTotal > 0 ? { max: pullTotal, value: pullDone } : {}" :aria-label="pullStatus || 'getting'"></progress>
        {{ pullStatus }}<template v-if="pullTotal > 0"> {{ Math.floor((pullDone / pullTotal) * 100) }}%</template>
      </span>
    </div>
    </template>
    <label>
      API key
      <input v-model="key" name="assistant-key" type="password" autocomplete="off" :required="service === 'anthropic' && !keyKept" :placeholder="keyKept ? 'kept' : ''" @change="keyChanged" />
    </label>
    </div>
    <div v-if="on || on !== saved?.on" class="buttons">
      <button v-if="on && keyKept" type="button" class="plain" :disabled="busy" @click="save(true)">Remove key</button>
      <button type="submit" :disabled="busy || (on && model.trim() === '') || on === saved?.on && !on">Save</button>
    </div>
  </form>
</template>

<style scoped>
.rated {
  display: flex;
  gap: 0.45rem;
  align-items: center;
}
.rated select {
  flex: 1;
  min-width: 0;
}
.dot {
  width: 0.7rem;
  height: 0.7rem;
  border-radius: 50%;
  flex: none;
}
.dot.good, option.good { --rated: var(--ok); }
.dot.mixed, option.mixed, .dot.untested, option.untested { --rated: var(--warning); }
.dot.poor, .dot.none, option.poor { --rated: var(--critical); }
.dot { background: var(--rated); }
option.good, option.mixed, option.untested, option.poor { color: var(--rated); }
.test {
  display: flex;
  gap: 0.6rem;
  align-items: center;
  flex-wrap: wrap;
  font-size: 0.9rem;
}
.test .right { color: var(--ok); }
.test .wrong { color: var(--critical); }
.guide {
  margin: 0;
  color: var(--muted);
  font-size: 0.9rem;
}
.pull {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: end;
}
.pull label {
  flex: 1 1 14rem;
}
.pull .progress {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  flex: 1 1 100%;
  color: var(--muted);
  font-size: 0.9rem;
}
.pull progress {
  flex: 0 1 12rem;
}
.pull .size,
.found {
  margin: 0;
  color: var(--muted);
  font-size: 0.9rem;
}
.where {
  display: flex;
  gap: 1rem;
  flex-wrap: wrap;
  border: 0;
  margin: 0;
  padding: 0;
}
.where legend {
  padding: 0;
  margin-bottom: 0.3rem;
  color: var(--muted);
  font-size: 0.9rem;
}
.hint {
  margin: 0;
  font-size: 0.9rem;
}
.hint code {
  display: block;
  margin-top: 0.3rem;
  padding: 0.35rem 0.5rem;
  background: var(--bg);
  border-radius: 0.3rem;
  overflow-wrap: anywhere;
  user-select: all;
}
</style>
