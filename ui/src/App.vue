<script setup lang="ts">
import { RouterLink, RouterView, useRoute } from 'vue-router';
import { failure, notice } from './toast';

// A device's own page belongs to the same tab as the list it was opened from.
const route = useRoute();
</script>

<template>
  <header id="nav">
    <span class="brand"><img src="/icon.svg" alt="" width="22" height="22" /><span>NMOS Federation</span></span>
    <RouterLink class="tab" to="/status">Status</RouterLink>
    <RouterLink class="tab" :class="{ active: route.path.startsWith('/virtual-devices/') }" to="/virtual-devices">Virtual devices</RouterLink>
    <RouterLink class="tab" to="/settings">Settings</RouterLink>
  </header>
  <main><div class="page"><RouterView /></div></main>
  <div class="toasts" aria-live="polite">
    <p v-if="failure" class="toast bad" title="Click to dismiss" @click="failure = null">{{ failure }}</p>
    <p v-if="notice" class="toast">{{ notice }}</p>
  </div>
</template>
