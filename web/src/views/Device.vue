<script setup lang="ts">
// This device: whether the engine's notifications are pushed to it. The
// engine decides what you are notified of, as a contact; here a browser
// is only added to where those notifications go.
import type { PushState } from '@nuthatch/api'
import { ApiError } from '@nuthatch/api'
import { computed, onMounted, ref, watch } from 'vue'
import { ago } from '../lib/format'
import { byHand, install, installable } from '../lib/install'
import { pause, refreshPause, until } from '../lib/pause'
import { THEMES, savedTheme, setTheme } from '../lib/theme'
import { api, useSession } from '../stores/session'
import TokensCard from '../components/TokensCard.vue'

const session = useSession()
const state = ref<PushState | null>(null)
const mine = ref<string | null>(null)
const busy = ref(false)
const notice = ref('')
const error = ref('')

// Every notification, for everybody, held back for a while.
const pausing = ref(false)
const pauseError = ref('')
async function setPause(what?: number | 'resume') {
  pausing.value = true
  pauseError.value = ''
  try {
    pause.value = what === 'resume' ? await api.resumeNotifications() : await api.pauseNotifications(what)
  } catch (err) {
    pauseError.value = err instanceof Error ? err.message : String(err)
  } finally {
    pausing.value = false
  }
}
onMounted(refreshPause)

// On an iPhone or iPad the app is added from Safari's Share menu.
const hand = byHand(navigator.userAgent, navigator.maxTouchPoints, window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true)
const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const blocked = ref(supported && Notification.permission === 'denied')
const here = computed(() => state.value?.devices.some((d) => d.endpoint === mine.value) ?? false)

function fail(err: unknown) {
  error.value = err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Server unreachable'
}

async function load() {
  try {
    state.value = await api.notifications()
    if (supported) mine.value = (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())?.endpoint ?? null
  } catch (err) {
    fail(err)
  }
}
onMounted(load)

/** A name for this browser, for the list. */
function deviceName(): string {
  const agent = navigator.userAgent
  const system = /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iPhone or iPad' : /Mac OS X/.test(agent) ? 'Mac' : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : 'a device'
  const browser = /Firefox\//.test(agent) ? 'Firefox' : /Edg\//.test(agent) ? 'Edge' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'a browser'
  return `${browser} on ${system}`
}

async function turnOn() {
  if (!state.value?.key) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const permission = await Notification.requestPermission()
    blocked.value = permission === 'denied'
    if (permission !== 'granted') return
    const registration = await navigator.serviceWorker.ready
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: state.value.key })
    await api.subscribeNotifications(subscription.toJSON(), deviceName())
    await load()
    notice.value = 'Notifications are on for this device.'
  } catch (err) {
    fail(err)
  } finally {
    busy.value = false
  }
}

async function turnOff(endpoint: string) {
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    if (endpoint === mine.value) await (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())?.unsubscribe()
    await api.removeNotifications(endpoint)
    await load()
  } catch (err) {
    fail(err)
  } finally {
    busy.value = false
  }
}

async function test() {
  busy.value = true
  error.value = ''
  try {
    const counts = await api.testNotifications()
    notice.value = counts.sent > 0 ? `A test was sent to ${counts.sent} device${counts.sent === 1 ? '' : 's'}.` : 'The test could not be sent.'
    if (counts.gone > 0) await load()
  } catch (err) {
    fail(err)
  } finally {
    busy.value = false
  }
}

const theme = ref(savedTheme())
watch(theme, setTheme)
</script>

<template>
  <h1>This device</h1>
  <p class="by">Logged in as <strong>{{ session.session?.user }}</strong><template v-if="session.session?.by_proxy || session.session?.by_tailnet">, by {{ session.session.by_proxy ?? 'Tailscale' }}</template>.</p>
  <section class="card device" aria-label="Notifications">
    <h2>Notifications</h2>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="notice" class="notice" role="status">{{ notice }}</p>
    <template v-if="state">
      <p v-if="!state.enabled" class="none">Off on this server</p>
      <template v-else>
        <p v-if="!supported" class="warning-text">
          Not supported here. On iPhone, add to Home Screen first.
        </p>
        <p v-else-if="blocked" class="warning-text">Blocked in browser settings</p>
        <p v-else-if="!here"><button type="button" :disabled="busy" @click="turnOn">Notify this device</button></p>
        <ul v-if="state.devices.length > 0" class="devices">
          <li v-for="device in state.devices" :key="device.endpoint">
            <span>
              <strong>{{ device.name }}</strong><template v-if="device.endpoint === mine"> (this one)</template>
              <span class="by"> · added {{ ago(device.created) }}</span>
            </span>
            <button type="button" class="plain" :disabled="busy" @click="turnOff(device.endpoint)">Take out</button>
          </li>
        </ul>
        <p v-else class="none">None</p>
        <p v-if="state.devices.length > 0"><button type="button" class="quiet" :disabled="busy" @click="test">Send a test</button></p>
      </template>
    </template>
  </section>
  <section v-if="pause && (pause.paused || pause.may)" class="card device" aria-label="All notifications">
    <h2>All notifications</h2>
    <p v-if="pauseError" class="error" role="alert">{{ pauseError }}</p>
    <p v-if="pause.paused" class="paused">
      <strong>{{ pause.until ? `Paused until ${until(pause.until)}` : 'Paused' }}</strong>
      <button v-if="pause.may" type="button" :disabled="pausing" @click="setPause('resume')">Resume</button>
    </p>
    <p v-else class="pauses">
      Pause for
      <button type="button" class="quiet" :disabled="pausing" @click="setPause(1)">1 hour</button>
      <button type="button" class="quiet" :disabled="pausing" @click="setPause(8)">8 hours</button>
      <button type="button" class="quiet" :disabled="pausing" @click="setPause()">Until resumed</button>
    </p>
  </section>
  <section v-if="installable || hand" class="card device" aria-label="App">
    <h2>App</h2>
    <p v-if="installable"><button type="button" @click="install">Install</button></p>
    <p v-else>Share, then Add to Home Screen</p>
  </section>
  <section class="card device" aria-label="Theme">
    <h2>Theme</h2>
    <div class="themes" role="radiogroup" aria-label="Theme">
      <label v-for="t in THEMES" :key="t.id">
        <input v-model="theme" type="radio" name="theme" :value="t.id" />
        <span class="swatches" aria-hidden="true">
          <span v-for="look in t.id === 'system' ? ['light', 'dark'] : [t.id]" :key="look" class="swatch" :data-swatch="look"><span class="c"></span><span class="a"></span><span class="k"></span></span>
        </span>
        {{ t.name }}
      </label>
    </div>
  </section>
  <TokensCard />
</template>
