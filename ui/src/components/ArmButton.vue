<script setup lang="ts">
import { ref } from 'vue';

/**
 * A button for something that cannot be undone: the first click arms it and changes its
 * label, the second one acts. Moving away disarms it. A dialog would do the same, but
 * confirm() is suppressed in embedded browsers and makes the button look dead there.
 */
defineProps<{ label: string; confirm?: string; disabled?: boolean }>();
const emit = defineEmits<{ go: [] }>();
const armed = ref(false);

function click() {
  if (!armed.value) {
    armed.value = true;
    return;
  }
  armed.value = false;
  emit('go');
}
</script>

<template>
  <button :class="{ danger: armed }" :disabled="disabled" @click.stop="click" @mouseleave="armed = false" @blur="armed = false">
    {{ armed ? (confirm ?? 'Click again to confirm') : label }}
  </button>
</template>
