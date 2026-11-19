import { createApp } from 'vue';
import { createRouter, createWebHashHistory } from 'vue-router';
import './style.css';
import App from './App.vue';
import Status from './views/Status.vue';
import VirtualDevices from './views/VirtualDevices.vue';
import DeviceDetail from './views/DeviceDetail.vue';
import Settings from './views/Settings.vue';

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/status' },
    { path: '/status', component: Status, name: 'Status' },
    // The page was called Channels; old links and bookmarks land on it.
    { path: '/channels', redirect: '/status' },
    { path: '/virtual-devices', component: VirtualDevices, name: 'Virtual Devices' },
    { path: '/virtual-devices/:id', component: DeviceDetail, name: 'Device', props: true },
    // The page was called Bridges, and copying had its own; old links land here.
    { path: '/bridges', redirect: '/virtual-devices' },
    { path: '/copy', redirect: '/virtual-devices' },
    { path: '/settings', component: Settings, name: 'Settings' },
  ],
});

createApp(App).use(router).mount('#app');
