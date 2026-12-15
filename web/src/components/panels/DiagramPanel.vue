<script setup lang="ts">
// A draw.io drawing whose shapes take the states of what they show. The
// server draws it, for the one looking, from a list of what a drawing may
// hold (server/src/diagram): no script, no handler, no link out. It is
// looked over once more here before it goes into the page. A click on a
// shape that shows something opens its page.
import { ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useLoader } from '../../stores/live'
import { api } from '../../stores/session'

const props = defineProps<{ dashboard: number; panel: number; drawn: string }>()
const emit = defineEmits<{ worst: [state: number] }>()
const router = useRouter()
const box = ref<HTMLDivElement | null>(null)
const missing = ref<string[]>([])

const { data, error, reload } = useLoader(() => api.diagram(props.dashboard, props.panel), [() => props.dashboard, () => props.panel, () => props.drawn])

// A drawing just chosen is kept a moment later: asked for again, a few
// times, until it is there.
let retrying = false
async function retry(): Promise<void> {
  if (retrying) return
  retrying = true
  for (let n = 0; n < 5 && error.value; n++) {
    await new Promise((done) => setTimeout(done, 1500))
    await reload()
  }
  retrying = false
}
watch(error, (e) => {
  if (e) void retry()
})

const SAFE_HREF = /^data:image\//
/** The SVG as nodes of this page: nothing that runs, and links only to pictures inside it. */
function nodesOf(text: string): Element | null {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
  const svg = doc.documentElement
  if (svg.nodeName !== 'svg' || doc.getElementsByTagName('parsererror').length > 0) return null
  for (const e of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
    if (['script', 'iframe', 'object', 'embed', 'use', 'a'].includes(e.localName)) {
      e.remove()
      continue
    }
    for (const a of Array.from(e.attributes)) {
      const name = a.name.toLowerCase()
      if (name.startsWith('on') || ((name === 'href' || name === 'xlink:href') && !SAFE_HREF.test(a.value))) e.removeAttribute(a.name)
    }
  }
  svg.setAttribute('width', '100%')
  svg.setAttribute('height', '100%')
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
  return document.importNode(svg, true)
}

watch([data, box], ([answer, el]) => {
  if (!answer || !el) return
  emit('worst', answer.worst)
  missing.value = answer.missing
  const svg = nodesOf(answer.svg)
  el.replaceChildren(...(svg ? [svg] : []))
})

function open(event: MouseEvent | KeyboardEvent): void {
  const shape = (event.target as Element | null)?.closest('[data-nh-href]')
  const href = shape?.getAttribute('data-nh-href')
  if (href?.startsWith('/')) void router.push(href)
}
</script>

<template>
  <div class="diagram">
    <p v-if="error && !data" class="none">{{ error }}</p>
    <div ref="box" class="diagram-picture" @click="open" @keydown.enter="open"></div>
    <p v-if="missing.length > 0" class="diagram-missing" :title="missing.join('\n')">Not found: {{ missing.length }}</p>
  </div>
</template>

<style scoped>
.diagram {
  position: relative;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.diagram-picture {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.diagram-picture :deep([data-nh-href]) {
  cursor: pointer;
}
.diagram-picture :deep([data-nh-href]:hover .nh-state) {
  stroke-width: 5;
}
.diagram-missing {
  position: absolute;
  right: 0.25rem;
  bottom: 0;
  margin: 0;
  font-size: 0.75rem;
  color: var(--pending);
}
</style>
