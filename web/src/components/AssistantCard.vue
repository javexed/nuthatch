<script setup lang="ts">
// An action the assistant proposes: shown in full, applied only by the
// user, through the same command endpoint as the pages' buttons.
import { computed, onUnmounted, ref } from 'vue'
import { targetName } from '../lib/commands'
import { type Card, targets, useAssistant } from '../stores/assistant'

const props = defineProps<{ card: Card }>()
const assistant = useAssistant()

const VERBS = { acknowledge: 'Acknowledge', downtime: 'Downtime', recheck: 'Recheck', comment: 'Comment' } as const
const verb = computed(() => VERBS[props.card.action.action])
const names = computed(() => targets(props.card.action).map(targetName))
const commented = computed(() => props.card.action.action !== 'recheck')
const downtime = computed(() => props.card.action.action === 'downtime')
const hoursOk = computed(() => Number.isInteger(props.card.hours) && props.card.hours >= 1 && props.card.hours <= 168)
// A downtime starts when it is applied: its end moves with the clock.
const now = ref(Date.now())
const tick = setInterval(() => (now.value = Date.now()), 30_000)
onUnmounted(() => clearInterval(tick))
const until = computed(() => (hoursOk.value ? new Date(now.value + props.card.hours * 3_600_000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''))
const ready = computed(() => props.card.state === 'ready')
const valid = computed(() => (!commented.value || props.card.comment.trim() !== '') && (!downtime.value || hoursOk.value))
</script>

<template>
  <div class="assistant-card" role="group" :aria-label="`${verb}: ${names.join(', ')}`">
    <p class="what"><strong>{{ verb }}</strong> <span class="by">{{ card.action.backend }}</span></p>
    <ul class="targets">
      <li v-for="name in names" :key="name">{{ name }}</li>
    </ul>
    <label v-if="commented">
      Comment
      <input v-model="card.comment" type="text" maxlength="500" :disabled="!ready" />
    </label>
    <label v-if="downtime">
      Hours
      <input v-model.number="card.hours" type="number" min="1" max="168" step="1" :disabled="!ready" />
      <span v-if="until" class="by">until {{ until }}</span>
    </label>
    <p v-for="e in card.errors" :key="e" class="error" role="alert">{{ e }}</p>
    <div v-if="ready" class="buttons">
      <button type="button" class="quiet" @click="card.state = 'dismissed'">Dismiss</button>
      <button type="button" :disabled="!valid" @click="assistant.apply(card)">Apply</button>
    </div>
    <p v-else-if="card.state === 'sending'" class="by">…</p>
    <p v-else-if="card.state === 'sent'" class="by">Sent</p>
  </div>
</template>
