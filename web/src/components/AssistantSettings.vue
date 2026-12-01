<script setup lang="ts">
// The assistant's settings, for config_edit: on or off, for whom, which
// service it asks, where, which model, and the key. The key is kept on the server, never shown
// again.
import type { AssistantService, AssistantSettings, ModelInfo } from '@nuthatch/api'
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
// From a comparison of Ollama models on a demo site (2026-11-30): qwen3:8b
// looked things up every time and got the facts right; these did not
// (wrong answers, made-up hosts, or minutes per answer). The rest are
// untested.
const RECOMMENDED = ['qwen3:8b']
const POOR = ['qwen3.5:4b', 'gemma4:e4b', 'gemma4:e2b', 'granite4:tiny-h', 'granite3.3:8b', 'mistral:7b', 'qwen3-vl:4b', 'qwen3-vl:8b', 's1-mini']
const GUIDE: Partial<Record<AssistantService, string>> = {
  ollama: 'Green answered well in our tests, yellow is untested, red answered poorly or cannot look things up.',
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
const pullName = ref('')
const pulling = ref<AbortController | null>(null)
const pullStatus = ref('')
const pullTotal = ref(0)
const pullDone = ref(0)
const busy = ref(false)
const error = ref('')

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
  } catch {
    models.value = []
    details.value = []
  }
}

/** Ollama's models, sorted into those to use, those that call tools, and those that cannot. */
const groups = computed(() => {
  const good = details.value.filter((d) => rating(d) === 'good')
  const tools = details.value.filter((d) => rating(d) === 'untested')
  const poor = details.value.filter((d) => rating(d) === 'poor')
  const without = details.value.filter((d) => rating(d) === 'none')
  return { good, tools, poor, without }
})
/** A model's name as tested: no :latest, no -ctx12k of a copy with another context. */
const base = (name: string) => name.replace(/:latest$/, '').replace(/-ctx\d+k$/, '')
function rating(d: ModelInfo): 'good' | 'untested' | 'poor' | 'none' {
  if (d.tools === false) return 'none'
  if (RECOMMENDED.includes(base(d.name))) return 'good'
  if (POOR.includes(base(d.name))) return 'poor'
  return 'untested'
}
const chosen = computed(() => details.value.find((d) => d.name === model.value))
const offerList = computed(() => service.value === 'ollama' && details.value.length > 0)
const missing = computed(() => (offerList.value && model.value !== '' && !details.value.some((d) => d.name === model.value) ? model.value : ''))
const notHere = computed(() => RECOMMENDED.filter((r) => !details.value.some((d) => d.name === r)))
const shown = (d: ModelInfo) => (d.size ? `${d.name} · ${d.size}` : d.name)

async function pull() {
  const name = pullName.value.trim()
  if (name === '' || pulling.value) return
  const stop = new AbortController()
  pulling.value = stop
  pullStatus.value = ''
  pullTotal.value = 0
  pullDone.value = 0
  error.value = ''
  try {
    await api.pullModel(url.value.trim(), name, (e) => {
      if (e.kind === 'progress') {
        pullStatus.value = e.status
        pullTotal.value = e.total ?? 0
        pullDone.value = e.completed ?? 0
      } else if (e.kind === 'error') error.value = e.error
    }, stop.signal)
    if (!error.value) {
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

onBeforeUnmount(() => pulling.value?.abort())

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
    show(await api.assistantSettings())
    void list()
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  }
})

watch(service, (now, before) => {
  if (saved.value === null || now === before) return
  url.value = ''
  model.value = now === saved.value.service ? saved.value.model : ''
  void list()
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
    <label>
      Service
      <select v-model="service" name="assistant-service" :disabled="busy">
        <option v-for="(name, s) in NAMES" :key="s" :value="s">{{ name }}</option>
      </select>
    </label>
    <label>
      Address
      <input v-model="url" name="assistant-url" type="url" autocomplete="off" :placeholder="ADDRESS[service]" @change="list" />
    </label>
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
    <p v-if="GUIDE[service]" class="wide guide">{{ GUIDE[service] }}</p>
    <div v-if="service === 'ollama'" class="wide pull">
      <label>
        Get a model
        <input v-model="pullName" name="assistant-pull" autocomplete="off" list="assistant-suggested" :placeholder="notHere[0] ?? 'qwen3:8b'" :disabled="!!pulling" @keydown.enter.prevent="pull" />
        <datalist id="assistant-suggested">
          <option v-for="r in notHere" :key="r" :value="r" />
        </datalist>
      </label>
      <button v-if="!pulling" type="button" :disabled="pullName.trim() === ''" @click="pull">Get</button>
      <button v-else type="button" class="plain" @click="pulling.abort()">Stop</button>
      <span v-if="pulling" class="progress">
        <progress v-bind="pullTotal > 0 ? { max: pullTotal, value: pullDone } : {}" :aria-label="pullStatus || 'getting'"></progress>
        {{ pullStatus }}<template v-if="pullTotal > 0"> {{ Math.floor((pullDone / pullTotal) * 100) }}%</template>
      </span>
    </div>
    <label>
      API key
      <input v-model="key" name="assistant-key" type="password" autocomplete="off" :required="service === 'anthropic' && !keyKept" :placeholder="keyKept ? 'kept' : ''" @change="list" />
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
.dot.untested, option.untested { --rated: var(--warning); }
.dot.poor, .dot.none, option.poor { --rated: var(--critical); }
.dot { background: var(--rated); }
option.good, option.untested, option.poor { color: var(--rated); }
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
</style>
