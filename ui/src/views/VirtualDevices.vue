<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, type Bridge } from '../api';
import { useFederation } from '../federation';
import { useLive } from '../live';
import { domainName, registryNames } from '../names';
import { sourceOf, summaryOf } from '../ports';
import { notify } from '../toast';
import ArmButton from '../components/ArmButton.vue';
import EditableName from '../components/EditableName.vue';
import InfoHint from '../components/InfoHint.vue';
import RegistryBrowser from '../components/RegistryBrowser.vue';

/**
 * The virtual devices (bridges, in the code and the API) with their devices as tiles.
 * A tile says what a device holds and how it is doing; its ports live on the device's
 * own page. The registry is only opened to copy from it — here, a whole device 1:1.
 */
const router = useRouter();
const { cfg, bridges, devices, loaded, busy, load, run, quietly, portsFor } = useFederation();
const { refresh } = useLive(load, (type) => type !== 'hello' && type !== 'registry' && type !== 'switch');

const domains = computed(() => cfg.value?.domains ?? []);
const registriesOf = (domainId: string) => (cfg.value?.registries ?? []).filter((r) => r.domainId === domainId);
const devicesOf = (bridgeId: string) => devices.value.filter((d) => d.bridgeId === bridgeId);

/** Where the node appears in one domain: the bridge's listed registries there, or all. */
function sharedIn(b: Bridge, domainId: string): string {
  const listed = b.registries.filter((id) => registriesOf(domainId).some((r) => r.id === id));
  return listed.length ? registryNames(listed) : 'all registries';
}

/** The bridge a whole device is being copied into; opens the registry beside the tiles. */
const copyInto = ref<string | null>(null);
const copyBridge = computed(() => bridges.value.find((b) => b.id === copyInto.value) ?? null);
const options = ref<Set<string>>(new Set());
function flipOptions(id: string) {
  const next = new Set(options.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  options.value = next;
}

/**
 * Direction, target registries and NAT shape every channel on a bridge, so changing one
 * rebuilds them. The backend does that; here we only report what happened.
 */
async function patchBridge(bridge: Bridge, change: Partial<Bridge>) {
  await run(async () => {
    const res = await api.updateBridge(bridge.id, change);
    if (res.rebuilt) {
      const failed = res.failed?.length ?? 0;
      notify(failed ? `${res.rebuilt} channel(s) rebuilt, ${failed} failed: ${res.failed!.map((f) => f.error).join('; ')}` : `${res.rebuilt} channel(s) rebuilt.`);
    }
  });
}

/** The "add" tile turns into a name field; the new device opens, since ports come next. */
const adding = ref<string | null>(null);
const newName = ref('');
const nameField = ref<HTMLInputElement[]>([]);
async function startAdding(bridgeId: string) {
  adding.value = bridgeId;
  newName.value = '';
  await nextTick();
  nameField.value[0]?.focus();
}
async function addDevice(bridgeId: string) {
  let id = '';
  const ok = await run(async () => {
    id = (await api.createDevice({ bridgeId, label: newName.value.trim() || 'Device' })).id;
  });
  adding.value = null;
  if (ok && id) void router.push(`/virtual-devices/${id}`);
}

const creating = ref(false);
const draft = ref({ label: 'NMOS Federation', domains: ['', ''] as [string, string], registries: [] as string[], nat: true, grouping: true });
function startCreating() {
  if (!draft.value.domains[0]) {
    draft.value.domains = [domains.value.find((d) => d.kind === 'internal')?.id ?? '', domains.value.find((d) => d.kind === 'external')?.id ?? ''];
  }
  creating.value = true;
}
async function createBridge() {
  if (await run(() => api.createBridge(draft.value))) creating.value = false;
}
</script>

<template>
  <div class="head">
    <h2>Virtual devices</h2>
    <InfoHint wide>
      A virtual device joins two domains and <strong>is</strong> an NMOS node: every registry in either domain
      shows it under its name. It carries streams both ways. Registries and NAT belong to it; a device is a
      group of ports on it. <strong>Copy device 1:1</strong> takes a whole device from a registry, and what
      that device gains later is copied too.
    </InfoHint>
    <button class="right" @click="startCreating">New virtual device</button>
  </div>

  <div v-if="creating || (loaded && !bridges.length)" class="card create">
    <h3>New virtual device</h3>
    <p v-if="domains.length < 2" class="warn">A virtual device needs two domains — add a second one under Settings first.</p>
    <div class="row">
      <label><span>Name <InfoHint text="The NMOS node's label, as every registry will show it. Name it after what it connects; it can be renamed any time." /></span><input v-model="draft.label" placeholder="NMOS Federation" /></label>
      <label><span>Domain</span>
        <select v-model="draft.domains[0]"><option v-for="d in domains" :key="d.id" :value="d.id">{{ d.label }}</option></select>
      </label>
      <label><span>Domain</span>
        <select v-model="draft.domains[1]"><option v-for="d in domains" :key="d.id" :value="d.id">{{ d.label }}</option></select>
      </label>
      <label class="check"><input type="checkbox" v-model="draft.nat" /><span>NAT<InfoHint text="Off copies every SDP verbatim and touches no switch — right when the address plans do not collide." /></span></label>
      <label class="check"><input type="checkbox" v-model="draft.grouping" /><span>Grouping<InfoHint text="Natural grouping (BCP-002-01): ports carry group hints so controllers show video, audio and ancillary of one source together." /></span></label>
    </div>
    <div v-for="dom in draft.domains.filter((x, i) => x && draft.domains.indexOf(x) === i)" v-show="registriesOf(dom).length" :key="dom" class="row regs">
      <small>Registries in {{ domainName(dom) }} (none ticked = all enabled ones)</small>
      <label v-for="r in registriesOf(dom)" :key="r.id" class="check"><input type="checkbox" :value="r.id" v-model="draft.registries" /> {{ r.label }}</label>
    </div>
    <div class="row actions">
      <button class="primary" :disabled="busy || domains.length < 2" @click="createBridge">Create</button>
      <button v-if="bridges.length" @click="creating = false">Cancel</button>
    </div>
  </div>

  <div :class="['layout', { split: copyBridge }]">
    <div class="bridges">
      <section v-for="b in bridges" :key="b.id" class="bridge">
        <div class="sec-head">
          <h2><EditableName :value="b.label" fallback="NMOS Federation" @save="(label) => quietly(() => api.updateBridge(b.id, { label }))" /></h2>
          <span class="tag">{{ devicesOf(b.id).length }} device{{ devicesOf(b.id).length === 1 ? '' : 's' }}</span>
          <span v-if="b.detached" class="tag bad">Detached</span>
          <span class="sub">{{ domainName(b.domains[0]) }} ⇄ {{ domainName(b.domains[1]) }}</span>
          <span class="right row">
            <button class="plain" @click="flipOptions(b.id)">Options {{ options.has(b.id) ? '▾' : '▸' }}</button>
            <button :class="{ primary: copyInto !== b.id }" @click="copyInto = copyInto === b.id ? null : b.id">
              {{ copyInto === b.id ? 'Close registry' : 'Copy device 1:1' }}
            </button>
          </span>
        </div>
        <p v-if="b.detached" class="bad">
          Points at {{ (b.missing?.domains ?? []).map(domainName).join(' and ') }}, which does not exist — this virtual device registers nothing.
        </p>

        <div v-if="options.has(b.id)" class="card options">
          <div class="kv">
            <span>Shown in {{ domainName(b.domains[0]) }}</span><span>{{ sharedIn(b, b.domains[0]) }}</span>
            <span>Shown in {{ domainName(b.domains[1]) }}</span><span>{{ sharedIn(b, b.domains[1]) }}</span>
            <span>Streams</span>
            <span class="row">
              <label class="check" title="Rebuilds this virtual device's channels."><input type="checkbox" :checked="b.nat" :disabled="busy" @change="patchBridge(b, { nat: ($event.target as HTMLInputElement).checked })" /> NAT</label>
              <label class="check" title="Natural grouping (BCP-002-01). Off publishes no group hints; the groups set stay stored."><input type="checkbox" :checked="b.grouping !== false" :disabled="busy" @change="patchBridge(b, { grouping: ($event.target as HTMLInputElement).checked })" /> Grouping</label>
            </span>
            <span>Remove</span>
            <span><ArmButton label="Delete virtual device" confirm="Delete it with all its devices?" :disabled="busy" @go="run(() => api.deleteBridge(b.id))" /></span>
          </div>
        </div>

        <div class="tiles">
          <div v-for="d in devicesOf(b.id)" :key="d.id" :class="['tile', 'link', `tone-${summaryOf(portsFor(d)).tone}`]" @click="router.push(`/virtual-devices/${d.id}`)">
            <div class="tile-head">
              <span :class="['tag', { off: !d.follows }]">{{ d.follows ? '1:1' : 'Manual' }}</span>
              <strong>{{ d.label }}</strong>
            </div>
            <div>{{ summaryOf(portsFor(d)).counts }}</div>
            <div class="sub">{{ sourceOf(d, portsFor(d)) }}</div>
            <div :class="['state', 'sub', summaryOf(portsFor(d)).tone]"><span :class="['led', summaryOf(portsFor(d)).tone]"></span>{{ summaryOf(portsFor(d)).state }}</div>
            <div class="tile-actions"><button>Details</button></div>
          </div>

          <div v-if="adding === b.id" class="tile">
            <strong>New device</strong>
            <input ref="nameField" v-model="newName" placeholder="Device name" @keydown.enter="addDevice(b.id)" @keydown.esc="adding = null" />
            <div class="tile-actions row">
              <button class="primary" :disabled="busy" @click="addDevice(b.id)">Add</button>
              <button @click="adding = null">Cancel</button>
            </div>
          </div>
          <button v-else class="tile add" @click="startAdding(b.id)"><span class="plus">+</span>Add device</button>
        </div>
      </section>
    </div>

    <aside v-if="copyBridge" class="card panel">
      <div class="head">
        <h3>Copy a device 1:1 into {{ copyBridge.label }}</h3>
        <button class="plain right" title="Close" @click="copyInto = null">✕</button>
      </div>
      <RegistryBrowser :cfg="cfg" mode="device" :bridge="copyBridge" @changed="refresh" />
    </aside>
  </div>
</template>

<style scoped>
.layout.split { display: grid; grid-template-columns: minmax(0, 7fr) minmax(22rem, 5fr); gap: 16px; align-items: start; }
.panel { position: sticky; top: 0; max-height: calc(100vh - 90px); overflow: auto; }
@media (max-width: 1000px) {
  .layout.split { grid-template-columns: 1fr; }
  .panel { position: static; max-height: none; order: -1; }
}
.bridge { margin-bottom: 26px; }
.sec-head { display: flex; align-items: center; gap: 10px; margin: 0 2px 10px; flex-wrap: wrap; }
.sec-head .row { align-items: center; }
.options { margin-bottom: 12px; }
.create { margin-bottom: 18px; }
.create .row { margin-top: 10px; }
.create .regs { align-items: center; }
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 12px; }
.tile {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  box-shadow: var(--shadow);
  min-height: 148px;
  color: inherit;
  text-decoration: none;
  text-align: left;
  font: inherit;
  white-space: normal;
}
.tile.link { cursor: pointer; }
.tile.link:hover { border-color: var(--accent); }
.tile.tone-bad, .tile.link.tone-bad:hover { border-color: var(--bad); }
.tile-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.tile-head strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tile .state.bad, .tile .state.warn { font-weight: 600; }
.tile .state.ok, .tile .state.off { color: var(--dim); }
.tile-actions { margin-top: auto; padding-top: 4px; }
.tile.add { border: 2px dashed var(--line-strong); background: transparent; box-shadow: none; align-items: center; justify-content: center; color: var(--dim); font-weight: 600; cursor: pointer; gap: 2px; }
.tile.add .plus { font-size: 17px; line-height: 1; }
.tile.add:hover { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
</style>
