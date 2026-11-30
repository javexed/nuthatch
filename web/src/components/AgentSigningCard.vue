<script setup lang="ts">
// The key that signs the agent binaries, for config_edit: made here or
// uploaded, and the binaries signed with it; or keys kept away from
// nuthatch (offline), of which it is given the certificates only. Agents
// installed while there are keys take only binaries they signed.
import type { AgentSigning } from '@nuthatch/api'
import { computed, onMounted, ref } from 'vue'
import { api } from '../stores/session'

const state = ref<AgentSigning | null>(null)
const choosing = ref(false)
const uploading = ref(false)
const offline = ref(false)
const cert = ref('')
const key = ref('')
const signingCert = ref('')
const recoveryCert = ref('')
const busy = ref(false)
const error = ref('')

async function run(work: () => Promise<AgentSigning>) {
  busy.value = true
  error.value = ''
  try {
    state.value = await work()
    choosing.value = false
    uploading.value = false
    offline.value = false
    cert.value = ''
    key.value = ''
    signingCert.value = ''
    recoveryCert.value = ''
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}

onMounted(() => run(() => api.agentSigning()))

const LOSE = 'Agents installed with the key there is now take no updates until they are installed again.'
function make() {
  if (state.value?.signer && !confirm(LOSE)) return
  void run(() => api.setAgentSigningKey({ make: true }))
}
function upload() {
  if (state.value?.signer && !confirm(LOSE)) return
  void run(() => api.setAgentSigningKey({ cert: cert.value, key: key.value }))
}
function remove() {
  if (!confirm(state.value?.mode === 'offline' ? 'Agents installed with these keys take no updates until they are installed again.' : LOSE)) return
  void run(() => (state.value?.mode === 'offline' ? api.removeOfflineSigning() : api.removeAgentSigningKey()))
}
function useOffline() {
  if (state.value?.signer && !confirm('nuthatch’s own key hands its agents over to these keys, so that they follow, and is then deleted.')) return
  void run(() => api.setOfflineSigning(signingCert.value, recoveryCert.value))
}
const fields = { cert, key, signingCert, recoveryCert }
async function read(event: Event, into: keyof typeof fields) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (file) fields[into].value = await file.text()
}

const day = (ms: number) => new Date(ms).toLocaleDateString()
const short = (id: string) => id.slice(0, 16).replace(/(.{4})(?!$)/g, '$1 ')
const id = computed(() => short(state.value?.signer?.id ?? ''))
const held = computed(() => !!state.value?.signer || state.value?.mode === 'offline')
</script>

<template>
  <section class="card section agent-signing" aria-label="Agent signing">
    <div class="section-head">
      <h2>Agent signing</h2>
      <div v-if="state" class="row">
        <template v-if="held">
          <button type="button" class="plain" :disabled="busy" @click="remove">Remove</button>
          <button v-if="state.signer" type="button" class="quiet" :disabled="busy" :aria-pressed="choosing" @click="choosing = !choosing">Replace</button>
          <button v-if="state.signer && state.unsigned.length > 0" type="button" :disabled="busy" @click="run(() => api.signAgents())">Sign</button>
        </template>
        <template v-else>
          <button type="button" class="quiet" :disabled="busy" :aria-pressed="offline" @click="offline = !offline">Offline keys</button>
          <button type="button" class="quiet" :disabled="busy" :aria-pressed="uploading" @click="uploading = !uploading">Upload</button>
          <button type="button" :disabled="busy" @click="make">Make a key</button>
        </template>
      </div>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <template v-if="state">
      <template v-if="state.signer">
        <p>
          <strong>{{ state.signer.subject }}</strong> <span class="by">{{ state.signer.algorithm }} · {{ id }} · {{ state.signer.self_signed ? 'self-signed' : `until ${day(state.signer.until)}` }}</span>
        </p>
        <div v-if="choosing" class="row">
          <button type="button" class="quiet" :disabled="busy" :aria-pressed="offline" @click="offline = !offline">Offline keys</button>
          <button type="button" class="quiet" :disabled="busy" :aria-pressed="uploading" @click="uploading = !uploading">Upload</button>
          <button type="button" :disabled="busy" @click="make">Make a key</button>
        </div>
      </template>
      <dl v-if="(!held || choosing) && !uploading && !offline" class="ways" aria-label="Ways to sign">
        <dt>Offline keys</dt>
        <dd>Safest. Two keys made with <code>checkd sign --new-keys</code> and kept in your password manager; nuthatch is given their certificates only, so whoever breaks into it cannot sign agents. Each build is signed with <code>checkd sign</code>.</dd>
        <dt>Make a key</dt>
        <dd>Simplest. nuthatch makes and keeps a key, and signs each build when you press Sign. Whoever can read nuthatch's store can sign agents too.</dd>
        <dt>Upload</dt>
        <dd>A certificate and its private key you already have, from your own certificate authority; nuthatch keeps the key, as with Make a key.</dd>
      </dl>
      <ul v-else-if="state.mode === 'offline'" class="managed in-card" aria-label="Offline keys">
        <li v-for="(s, i) in state.signers ?? []" :key="s.id">
          <div>
            <strong>{{ i === 0 ? 'Signing key' : 'Recovery key' }}</strong> <span class="by">{{ s.algorithm }} · {{ short(s.id) }}</span>
          </div>
        </li>
      </ul>
      <template v-if="held">
        <p v-if="state.keys_at" class="by">Keys handed over · {{ day(state.keys_at) }}</p>
        <p v-if="state.current && state.signed" class="by">Signed{{ state.signed.version ? ` ${state.signed.version}` : '' }} · {{ day(state.signed.at) }}</p>
        <p v-else-if="state.unsigned.length > 0" class="warning-text">Not signed: {{ state.unsigned.join(', ') }}</p>
      </template>
      <form v-if="offline" class="fields" aria-label="Offline keys" @submit.prevent="useOffline">
        <p class="by wide"><code>signing.crt</code> and <code>recovery.crt</code>, from <code>checkd sign --new-keys &lt;dir&gt;</code>.</p>
        <label>
          Signing key certificate
          <textarea v-model="signingCert" name="offline-signing" rows="4" required spellcheck="false"></textarea>
          <input type="file" accept=".pem,.crt,.cer" aria-label="Signing key certificate file" @change="read($event, 'signingCert')" />
        </label>
        <label>
          Recovery key certificate
          <textarea v-model="recoveryCert" name="offline-recovery" rows="4" required spellcheck="false"></textarea>
          <input type="file" accept=".pem,.crt,.cer" aria-label="Recovery key certificate file" @change="read($event, 'recoveryCert')" />
        </label>
        <div class="buttons wide">
          <button type="submit" :disabled="busy || signingCert.trim() === '' || recoveryCert.trim() === ''">Save</button>
        </div>
      </form>
      <form v-if="uploading" class="fields" aria-label="Upload a signing key" @submit.prevent="upload">
        <label>
          Certificate
          <textarea v-model="cert" name="signing-cert" rows="4" required spellcheck="false"></textarea>
          <input type="file" accept=".pem,.crt,.cer" aria-label="Certificate file" @change="read($event, 'cert')" />
        </label>
        <label>
          Private key
          <textarea v-model="key" name="signing-key" rows="4" required spellcheck="false"></textarea>
          <input type="file" accept=".pem,.key" aria-label="Private key file" @change="read($event, 'key')" />
        </label>
        <div class="buttons wide">
          <button type="submit" :disabled="busy || cert.trim() === '' || key.trim() === ''">Save</button>
        </div>
      </form>
    </template>
  </section>
</template>

<style scoped>
.agent-signing .ways {
  margin: 0.25rem 0 0;
}
.agent-signing .ways dt {
  font-weight: 600;
  margin-top: 0.5rem;
}
.agent-signing .ways dd {
  margin: 0.1rem 0 0;
  color: var(--muted, inherit);
}
.agent-signing form.fields {
  grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
}
.agent-signing textarea {
  font-family: var(--mono, monospace);
  font-size: 0.8rem;
}
</style>
