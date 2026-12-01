<script setup lang="ts">
// Machines that join by a code, for config_edit: codes made here (the
// command shown once), and the machines waiting to join, approved under
// a name or refused. Nothing is installed before someone approves it.
import type { Joins } from '@nuthatch/api'
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from '../stores/session'

const props = defineProps<{ backend: string }>()

const state = ref<Joins | null>(null)
const making = ref(false)
const hours = ref(24)
const uses = ref(1)
const made = ref<{ command: string; until: number } | null>(null)
const copied = ref(false)
const names = ref<Record<string, string>>({})
const busy = ref(false)
const error = ref('')

async function run(work: () => Promise<Joins>) {
  busy.value = true
  error.value = ''
  try {
    state.value = await work()
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}

const load = () => run(() => api.joins(props.backend))
async function make() {
  busy.value = true
  error.value = ''
  try {
    made.value = await api.makeJoin(props.backend, hours.value, uses.value)
    making.value = false
    state.value = await api.joins(props.backend)
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = true
    setTimeout(() => (copied.value = false), 2000)
  } catch {
    // Copied by hand.
  }
}
const nameOf = (w: Joins['waiting'][number]) => names.value[w.id] ?? w.name
// A host the engine has already: approved again, after saying so.
async function approve(w: Joins['waiting'][number]) {
  busy.value = true
  error.value = ''
  try {
    state.value = await api.answerJoin(props.backend, w.id, true, nameOf(w))
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    if (text.includes('is in the engine already') && confirm(text.replace(/: approve again.*/, ': its checks would then run on this machine. Approve?'))) {
      try {
        state.value = await api.answerJoin(props.backend, w.id, true, nameOf(w), true)
      } catch (again) {
        error.value = again instanceof Error ? again.message : String(again)
      }
    } else if (!text.includes('is in the engine already')) {
      error.value = text
    }
  } finally {
    busy.value = false
  }
}
const when = (ms: number) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

// Machines come to wait while the page is open.
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void load()
  timer = setInterval(() => {
    if (!busy.value) void api.joins(props.backend).then((s) => (state.value = s), () => undefined)
  }, 5000)
})
onUnmounted(() => clearInterval(timer))
watch(() => props.backend, () => {
  made.value = null
  void load()
})
</script>

<template>
  <section class="card section join" aria-label="Join">
    <div class="section-head">
      <h2>Join</h2>
      <div class="row">
        <button type="button" class="quiet" :disabled="busy" :aria-pressed="making" @click="making = !making">Make a code</button>
      </div>
    </div>
    <p class="by">A machine runs the command as root, and waits here until you approve it.</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <form v-if="making" class="fields" aria-label="Make a join code" @submit.prevent="make">
      <label>
        Hours
        <input v-model.number="hours" name="join-hours" type="number" min="1" max="720" required />
      </label>
      <label>
        Machines
        <input v-model.number="uses" name="join-uses" type="number" min="1" max="1000" required />
      </label>
      <div class="buttons wide">
        <button type="submit" :disabled="busy">Make</button>
      </div>
    </form>
    <div v-if="made" class="made">
      <pre class="call"><code>{{ made.command }}</code></pre>
      <button type="button" class="quiet" @click="copy(made.command)">{{ copied ? 'Copied' : 'Copy' }}</button>
      <span class="by">Until {{ when(made.until) }}; shown once.</span>
    </div>
    <template v-if="state">
      <ul v-if="state.waiting.length > 0" class="managed in-card" aria-label="Waiting to join">
        <li v-for="w in state.waiting" :key="w.id">
          <div>
            <strong>{{ w.name }}</strong> <span class="from">{{ w.from }}</span> <span class="by">{{ [w.os, w.arch].filter(Boolean).join(' · ') }} · {{ when(w.at) }}</span>
          </div>
          <div class="actions">
            <input :value="nameOf(w)" name="join-name" aria-label="Host name" size="14" @input="names[w.id] = ($event.target as HTMLInputElement).value" />
            <button type="button" :disabled="busy" @click="approve(w)">Approve</button>
            <button type="button" class="plain" :disabled="busy" @click="run(() => api.answerJoin(backend, w.id, false))">Refuse</button>
          </div>
        </li>
      </ul>
      <ul v-if="state.codes.length > 0" class="managed in-card" aria-label="Join codes">
        <li v-for="c in state.codes" :key="c.id">
          <div>
            <strong>Until {{ when(c.until) }}</strong> <span class="by">{{ c.used }} of {{ c.uses }} used · {{ c.by }}</span>
          </div>
          <div class="actions">
            <button type="button" class="plain" :disabled="busy" @click="run(() => api.revokeJoin(backend, c.id))">Take back</button>
          </div>
        </li>
      </ul>
    </template>
  </section>
</template>

<style scoped>
.join .made {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
}
.join .from {
  font-family: var(--mono, monospace);
}
.join .made pre {
  flex: 1 1 100%;
  overflow-x: auto;
  margin: 0;
}
</style>
