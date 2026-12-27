<script setup lang="ts">
const props = withDefaults(defineProps<{ name: string; size?: number }>(), { size: 18 })

const paths: Record<string, string[]> = {
  map: ['M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20Z', 'M9 4v13.5', 'M15 6.5V20'],
  pin: ['M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z', 'M12 10a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z'],
  layers: ['m12 3 9 5-9 5-9-5 9-5Z', 'm3 12 9 5 9-5', 'm3 16 9 5 9-5'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  alert: ['M12 3 2.8 20h18.4L12 3Z', 'M12 9v5', 'M12 17.2h.01'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 11v5', 'M12 7.5h.01'],
  x: ['m6 6 12 12', 'm18 6-12 12'],
  refresh: ['M20 7v5h-5', 'M4 17v-5h5', 'M6.1 8.1A7 7 0 0 1 19.5 10', 'M17.9 15.9A7 7 0 0 1 4.5 14'],
  download: ['M12 3v12', 'm7 10 5 5 5-5', 'M4 20h16'],
  folder: ['M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5Z'],
  lock: ['M6 10h12v10H6Z', 'M8.5 10V7.5a3.5 3.5 0 0 1 7 0V10', 'M12 14v2.5'],
  shield: ['M12 3 5 6v5.5c0 4.4 2.8 7.8 7 9.5 4.2-1.7 7-5.1 7-9.5V6l-7-3Z', 'm8.8 12 2.2 2.2 4.3-4.6'],
  file: ['M6 3h8l4 4v14H6Z', 'M14 3v4h4', 'M9 12h6', 'M9 16h6'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  compass: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'm15.5 8.5-2.2 4.8-4.8 2.2 2.2-4.8Z'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'm6.5 7 .8 13h9.4l.8-13', 'M10 11v5', 'M14 11v5'],
  copy: ['M8 8h12v12H8Z', 'M4 16V4h12'],
  logout: ['M10 4H5v16h5', 'M14 8l4 4-4 4', 'M8 12h10'],
  history: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 4v4h4', 'M12 7.5V12l3 2'],
  diagnostics: ['M4 5h16v14H4Z', 'M8 9h2', 'M12 9h4', 'M8 13h2', 'M12 13h4', 'M8 17h8'],
  chevronRight: ['m9 5 7 7-7 7'],
  chevronDown: ['m5 9 7 7 7-7'],
  arrowRight: ['M4 12h15', 'm14 7 5 5-5 5'],
  arrowLeft: ['M20 12H5', 'm10 7-5 5 5 5'],
  sparkle: ['m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z'],
  key: ['M14.5 9.5a4 4 0 1 0-3.1 3.9L4 21h4v-3h3v-3h2.5l1.9-1.9', 'M16.5 6.5h.01'],
  wifiOff: ['m3 3 18 18', 'M8.5 8.5a12 12 0 0 1 11 1', 'M5 12a10 10 0 0 1 1.2-.8', 'M8.5 15.5a5 5 0 0 1 7 0', 'M12 19h.01'],
  timer: ['M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z', 'M12 9v4l2.5 1.5', 'M9 3h6'],
  move: ['M12 3v18', 'M3 12h18', 'm9 6 3-3 3 3', 'm9 18 3 3 3-3', 'm6 9-3 3 3 3', 'm18 9 3 3-3 3'],
  sun: ['M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M12 2v2', 'M12 20v2', 'm4.9 4.9 1.4 1.4', 'm17.7 17.7 1.4 1.4', 'M2 12h2', 'M20 12h2', 'm4.9 19.1 1.4-1.4', 'm17.7 6.3 1.4-1.4'],
  moon: ['M20.5 14.2A8.6 8.6 0 0 1 9.8 3.5a8.6 8.6 0 1 0 10.7 10.7Z'],
}
</script>

<template>
  <svg
    :width="props.size"
    :height="props.size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    class="shrink-0"
  >
    <path v-for="(d, index) in paths[props.name] ?? paths.info" :key="index" :d="d" />
  </svg>
</template>
