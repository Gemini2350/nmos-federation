<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, type Mirror, type VirtualReceiver } from '../api';
import { useFederation } from '../federation';
import { useLive } from '../live';
import { domainName, registryName } from '../names';
import { isProblem, sourceOf, type Port } from '../ports';
import { fail, notify } from '../toast';
import ArmButton from '../components/ArmButton.vue';
import EditableName from '../components/EditableName.vue';
import InfoHint from '../components/InfoHint.vue';
import RegistryBrowser from '../components/RegistryBrowser.vue';

/**
 * One device: its receivers and senders in a single list. A row says what the port is,
 * what it is connected to, which registries it is shared in — chosen right there — and
 * how it is doing; group and the stream's addresses are in the opened row. Ports are
 * removed by ticking them. The registry opens beside the list to add more.
 */
const props = defineProps<{ id: string }>();
const route = useRoute();
const router = useRouter();
const { cfg, devices, loaded, busy, load, run, quietly, bridgeOf, portsFor } = useFederation();
const { refresh } = useLive(load, (type) => type !== 'hello' && type !== 'registry' && type !== 'switch');

const device = computed(() => devices.value.find((d) => d.id === props.id) ?? null);
const bridge = computed(() => (device.value ? (bridgeOf(device.value) ?? null) : null));
const ports = computed(() => (device.value ? portsFor(device.value) : []));
const grouping = computed(() => bridge.value?.grouping !== false);

// ---- what is shown --------------------------------------------------------
type Filter = 'all' | 'rx' | 'tx' | 'problems';
const filter = ref<Filter>(route.query['filter'] === 'problems' ? 'problems' : 'all');
const search = ref('');
const terms = computed(() => search.value.toLowerCase().split(/\s+/).filter(Boolean));
const counts = computed(() => ({
  all: ports.value.length,
  rx: ports.value.filter((p) => p.kind === 'rx').length,
  tx: ports.value.filter((p) => p.kind === 'tx').length,
  problems: ports.value.filter(isProblem).length,
}));
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'rx', label: 'Receivers' },
  { id: 'tx', label: 'Senders' },
  { id: 'problems', label: 'Problems' },
];
const visible = computed(() =>
  ports.value.filter((p) => {
    if (filter.value === 'problems' ? !isProblem(p) : filter.value !== 'all' && p.kind !== filter.value) return false;
    const text = `${p.name} ${p.origin} ${p.link} ${p.state.word}`.toLowerCase();
    return terms.value.every((t) => text.includes(t));
  }),
);

const open = ref<Set<string>>(new Set());
function flip(set: Set<string>, key: string): Set<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

// ---- several ports at once --------------------------------------------------
const picked = ref<Set<string>>(new Set());
const selection = computed(() => ports.value.filter((p) => picked.value.has(p.key)));
const allVisiblePicked = computed(() => visible.value.length > 0 && visible.value.every((p) => picked.value.has(p.key)));
function pickAll(on: boolean) {
  const next = new Set(picked.value);
  for (const p of visible.value) {
    if (on) next.add(p.key);
    else next.delete(p.key);
  }
  picked.value = next;
}

/** Registries the selected copies could be shared in, with how many of them are. */
const bulkRegistries = computed(() => {
  const copies = selection.value.map((p) => p.mirror).filter((m): m is Mirror => !!m);
  const ids = [...new Set(copies.flatMap((m) => m.registryChoices))];
  return ids.map((id) => {
    const able = copies.filter((m) => m.registryChoices.includes(id));
    const on = able.filter((m) => m.registries.includes(id)).length;
    return { id, all: on === able.length, some: on > 0 && on < able.length };
  });
});

/** A copy has to stay in at least one registry, so the last one is never unticked. */
const shareNext = (m: Mirror, registryId: string, on: boolean) =>
  m.registryChoices.filter((id) => (id === registryId ? on : m.registries.includes(id)));

function toggleShare(m: Mirror, registryId: string, on: boolean) {
  void quietly(() => api.updateMirror(m.id, { registries: shareNext(m, registryId, on) }));
}
const onlyShare = (m: Mirror, registryId: string) => m.registries.length === 1 && m.registries[0] === registryId;
function shareHint(m: Mirror, registryId: string): string {
  const name = registryName(registryId);
  if (onlyShare(m, registryId)) return `Shared in ${name} only — a copy stays in at least one registry.`;
  return m.registries.includes(registryId) ? `Shared in ${name}. Click to take it out.` : `Not shared in ${name}. Click to share it there.`;
}

async function bulkShare(registryId: string, on: boolean) {
  const copies = selection.value.map((p) => p.mirror).filter((m): m is Mirror => !!m && m.registryChoices.includes(registryId) && m.registries.includes(registryId) !== on);
  let kept = 0;
  await run(async () => {
    for (const m of copies) {
      const next = shareNext(m, registryId, on);
      if (!next.length) kept++;
      else await api.updateMirror(m.id, { registries: next });
    }
  });
  const changed = copies.length - kept;
  notify(`${changed} port(s) ${on ? 'now shared in' : 'no longer shared in'} ${registryName(registryId)}${kept ? ` — ${kept} kept, it is their only registry` : ''}.`);
}

const browser = ref<{ browse: (quiet?: boolean) => Promise<void> } | null>(null);
const removeOne = (p: Port) => (p.receiver ? api.deleteReceiver(p.receiver.id) : api.deleteMirror(p.copy!.id));

/** Removing a copy frees its original for copying again — the registry list shows that. */
async function remove(list: Port[]) {
  await run(async () => {
    for (const [i, p] of list.entries()) {
      if (list.length > 1) notify(`Removing ${i + 1} of ${list.length}: ${p.name}…`);
      await removeOne(p);
    }
  });
  if (list.length > 1) notify(`${list.length} ports removed.`);
  picked.value = new Set();
  await browser.value?.browse(true);
}

// ---- one port ---------------------------------------------------------------
const rename = (p: Port, label: string) => quietly(() => (p.receiver ? api.renameReceiver(p.receiver.id, label) : api.updateMirror(p.copy!.id, { label })));
const regroup = (p: Port, change: { group?: string; role?: string }) =>
  quietly(() => (p.receiver ? api.setReceiverGroup(p.receiver.id, change) : api.updateMirror(p.copy!.id, change)));
const groupOf = (p: Port) => ({
  group: (p.receiver ? p.receiver.group : p.copy?.group) ?? '',
  role: (p.receiver ? p.receiver.role : p.copy?.role) ?? '',
  hint: (p.receiver ? p.receiver.groupHint : p.copy?.groupHint) ?? null,
});
/** Each leg of a running channel: where it comes from and what it is translated to. */
function legsOf(p: Port): string[] {
  const c = p.channel;
  if (!c) return [];
  return c.legs.map((l) => `${l.fabric}: ${l.group}:${l.port}${c.allocation ? ` → ${c.allocation.groups[l.fabric]}` : ''}`);
}

// ---- the device ---------------------------------------------------------------
const browsing = ref(false);
// An empty device has one sensible next step: fill it.
watch(loaded, (ok) => ok && !ports.value.length && (browsing.value = true), { once: true });

async function removeDevice() {
  if (await run(() => api.deleteDevice(props.id))) void router.replace('/virtual-devices');
}

const addingVirtual = ref(false);
const rxDraft = ref<{ count: number; pattern: string; format: VirtualReceiver['format']; side: string }>({ count: 1, pattern: '', format: 'video', side: '' });
function startVirtual() {
  rxDraft.value = { count: 1, pattern: `${device.value?.label ?? 'Receiver'} {n}`, format: 'video', side: bridge.value?.domains[0] ?? '' };
  addingVirtual.value = true;
}
const otherDomain = (dom: string) => (bridge.value ? (bridge.value.domains[0] === dom ? bridge.value.domains[1] : bridge.value.domains[0]) : '');
async function addVirtual() {
  if (await run(() => api.addReceivers(props.id, rxDraft.value))) addingVirtual.value = false;
}
watch(() => props.id, () => { picked.value = new Set(); open.value = new Set(); fail(null); });
</script>

<template>
  <template v-if="device">
    <div class="head">
      <button @click="router.push('/virtual-devices')">← Virtual devices</button>
      <h2><EditableName :value="device.label" @save="(label) => quietly(() => api.updateDevice(device!.id, { label }))" /></h2>
      <span :class="['tag', { off: !device.follows }]" :title="device.follows ? 'Every sender and receiver of the original is copied here, and what it gains later follows. Removing a copy keeps it removed; a copy whose original disappears goes offline and stays until you remove it.' : ''">
        {{ device.follows ? '1:1' : 'Manual' }}
      </span>
      <span class="sub">{{ sourceOf(device, ports) }}<template v-if="bridge"> · on {{ bridge.label }}</template></span>
      <span class="right row">
        <button v-if="device.follows" :disabled="busy" title="New ports of the original are no longer copied. The copies stay." @click="run(() => api.stopFollowing(device!.id))">Stop following</button>
        <ArmButton label="Remove device" confirm="Remove it with all its ports?" :disabled="busy" @go="removeDevice" />
        <button :class="{ primary: !browsing }" @click="browsing = !browsing">{{ browsing ? 'Close registry' : 'Add from registry' }}</button>
      </span>
    </div>
    <p v-if="device.passthrough" class="sub" title="Every port of this device is a copy of one original device, so its control APIs are offered here too — through this software, with ids translated to the copies'.">
      Passes through {{ device.passthrough.apis.join(' and ') }} of {{ device.passthrough.from }} in {{ domainName(device.passthrough.domainId) }}.
    </p>
    <p v-if="device.follows?.skipped?.length" class="sub" :title="device.follows.skipped.map((x) => `${x.label}: ${x.reason}`).join('\n')">
      {{ device.follows.skipped.length }} port(s) of the original are not copied: {{ device.follows.skipped.slice(0, 3).map((x) => x.label).join(', ') }}{{ device.follows.skipped.length > 3 ? ' …' : '' }}
    </p>

    <div :class="['layout', { split: browsing }]">
      <div class="card">
        <div class="toolbar">
          <div class="chips">
            <button v-for="f in FILTERS" :key="f.id" :class="['chip', { on: filter === f.id }]" @click="filter = f.id">{{ f.label }} {{ counts[f.id] }}</button>
          </div>
          <input v-model="search" type="search" class="search" placeholder="Search name, original or state" @keydown.esc="search = ''" />
        </div>

        <div v-if="ports.length" class="scroll-x">
        <table class="ports">
          <colgroup><col style="width: 30px" /><col style="width: 46px" /><col /><col style="width: 30%" /><col style="width: 9rem" /><col style="width: 30px" /></colgroup>
          <thead>
            <tr>
              <th><input type="checkbox" :checked="allVisiblePicked" :disabled="!visible.length" title="All that are shown" @change="pickAll(($event.target as HTMLInputElement).checked)" /></th>
              <th></th><th>Name</th><th>Connection</th><th>State</th><th></th>
            </tr>
          </thead>
          <tbody v-for="p in visible" :key="p.key">
            <tr :class="['port', { open: open.has(p.key), picked: picked.has(p.key) }]" @click="open = flip(open, p.key)">
              <td @click.stop><input type="checkbox" :checked="picked.has(p.key)" @change="picked = flip(picked, p.key)" /></td>
              <td><span :class="['tag', p.kind]">{{ p.kind === 'rx' ? 'RX' : 'TX' }}</span></td>
              <td>
                <strong @click.stop><EditableName :value="p.name" @save="(label) => rename(p, label)" /></strong>
                <small>{{ p.origin }}</small>
              </td>
              <td>
                <template v-if="p.link">{{ p.link }}<small v-if="p.linkSub && !(p.kind === 'tx' && p.mirror?.registryChoices.length)">{{ p.linkSub }}</small></template>
                <span v-else-if="!p.mirror?.registryChoices.length" class="muted">—</span>
                <!-- Where the copy is shared, chosen without opening the row. -->
                <div v-if="p.mirror?.registryChoices.length" class="chips share" @click.stop>
                  <small v-if="p.kind === 'rx'">Shared in</small>
                  <button
                    v-for="id in p.mirror.registryChoices"
                    :key="id"
                    :class="['chip', { on: p.mirror.registries.includes(id) }]"
                    :disabled="onlyShare(p.mirror, id)"
                    :title="shareHint(p.mirror, id)"
                    :aria-pressed="p.mirror.registries.includes(id)"
                    @click="toggleShare(p.mirror, id, !p.mirror.registries.includes(id))"
                  >{{ registryName(id) }}</button>
                </div>
              </td>
              <td><span :class="['state', { [p.state.tone]: p.state.tone === 'bad' || p.state.tone === 'warn' }]" :title="p.state.detail"><span :class="['led', p.state.tone]"></span>{{ p.state.word }}</span></td>
              <td class="muted">{{ open.has(p.key) ? '▾' : '▸' }}</td>
            </tr>
            <tr v-if="open.has(p.key)" class="detail">
              <td colspan="2"></td>
              <td colspan="4">
                <div class="kv">
                  <template v-if="p.state.detail"><span>Note</span><span>{{ p.state.detail }}</span></template>
                  <span>Direction</span><span>{{ p.direction || '—' }}</span>
                  <template v-if="grouping">
                    <span>Group<InfoHint text="Natural grouping (BCP-002-01): controllers show ports of one group together. Empty puts the port in the group of its virtual device, named like it; the role is then the original's, or the port's name. A device copied 1:1 keeps the groups of its original." /></span>
                    <span class="row group">
                      <EditableName :value="groupOf(p).group" allow-empty chain="group" :placeholder="groupOf(p).hint?.group ?? 'No group'" @save="(group) => regroup(p, { group })" />
                      <EditableName :value="groupOf(p).role" allow-empty chain="role" :placeholder="groupOf(p).hint?.role ?? 'Role'" @save="(role) => regroup(p, { role })" />
                    </span>
                  </template>
                  <template v-if="p.channel?.legs.length">
                    <span>Stream</span>
                    <span><div v-for="leg in legsOf(p)" :key="leg">{{ leg }}</div><small v-if="!p.channel.allocation">NAT off — the SDP is copied verbatim.</small></span>
                  </template>
                </div>
              </td>
            </tr>
          </tbody>
          <tbody v-if="!visible.length">
            <tr><td colspan="6" class="muted">Nothing matches.</td></tr>
          </tbody>
        </table>
        </div>
        <p v-else class="muted">No ports yet. Add senders and receivers from a registry, or add virtual receivers.</p>

        <!-- Below the list and stuck to the window's edge: it appears without moving a row. -->
        <div v-if="selection.length" class="bulk">
          <strong>{{ selection.length }} selected</strong>
          <template v-if="bulkRegistries.length">
            <span class="sub">Shared in</span>
            <label v-for="r in bulkRegistries" :key="r.id" class="check">
              <input type="checkbox" :checked="r.all" :indeterminate="r.some" :disabled="busy" @change="bulkShare(r.id, ($event.target as HTMLInputElement).checked)" />
              {{ registryName(r.id) }}
            </label>
          </template>
          <span class="right row">
            <ArmButton :label="`Remove ${selection.length}`" :confirm="`Really remove ${selection.length}?`" :disabled="busy" @go="remove(selection)" />
            <button class="plain" @click="picked = new Set()">Clear</button>
          </span>
        </div>

        <div class="foot">
          <button v-if="!addingVirtual" @click="startVirtual">Add virtual receivers</button>
          <div v-else class="row">
            <label><span>Count</span><input type="number" min="1" max="256" v-model.number="rxDraft.count" /></label>
            <label><span>Name pattern</span><input v-model="rxDraft.pattern" /></label>
            <label><span>Direction <InfoHint text="The receivers appear in the domain on the left. A stream connected to one flows to the domain on the right, where its sender is published." /></span>
              <select v-model="rxDraft.side">
                <option v-for="dom in bridge?.domains ?? []" :key="dom" :value="dom">{{ domainName(dom) }} → {{ domainName(otherDomain(dom)) }}</option>
              </select>
            </label>
            <label><span>Format</span>
              <select v-model="rxDraft.format"><option value="video">video</option><option value="audio">audio</option><option value="data">data</option></select>
            </label>
            <button class="primary" :disabled="busy" @click="addVirtual">Add</button>
            <button @click="addingVirtual = false">Cancel</button>
          </div>
        </div>
      </div>

      <aside v-if="browsing" class="card panel">
        <div class="head">
          <h3>Add to {{ device.label }}</h3>
          <button class="plain right" title="Close" @click="browsing = false">✕</button>
        </div>
        <RegistryBrowser ref="browser" :cfg="cfg" mode="ports" :bridge="bridge" :target="device" @changed="refresh" />
      </aside>
    </div>
  </template>

  <template v-else-if="loaded">
    <div class="head"><button @click="router.push('/virtual-devices')">← Virtual devices</button><h2>Device not found</h2></div>
    <p class="muted">It may have been removed.</p>
  </template>
</template>

<style scoped>
.head .row { align-items: center; }
.layout { margin-top: 12px; }
.layout.split { display: grid; grid-template-columns: minmax(0, 7fr) minmax(24rem, 5fr); gap: 16px; align-items: start; }
.layout.split > .card + .card { margin-top: 0; }
.panel { position: sticky; top: 0; max-height: calc(100vh - 90px); overflow: auto; }
@media (max-width: 1100px) {
  .layout.split { grid-template-columns: 1fr; }
  .panel { position: static; max-height: none; }
}
.toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
.search { margin-left: auto; width: 16rem; max-width: 100%; }
.bulk { position: sticky; bottom: 0; z-index: 4; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 8px 10px; margin-top: 8px; background: var(--accent-soft); border: 1px solid var(--accent); border-radius: 8px; }
.bulk .row { align-items: center; }
.ports { table-layout: fixed; }
.ports td { overflow-wrap: anywhere; }
tr.port { cursor: pointer; }
tr.port:hover, tr.port.open, tr.detail { background: var(--panel2); }
tr.port.picked { background: var(--accent-soft); }
tr.port.open > td { border-bottom-color: transparent; }
tr.port .state.bad, tr.port .state.warn { font-weight: 600; }
.share { gap: 4px; margin-top: 3px; }
.share small { display: inline; margin-right: 2px; }
/* On a row that is itself grey when hovered, a chip needs an outline to stay a button. */
.share .chip { background: var(--panel); border-color: var(--line); color: var(--dim); padding: 1px 8px; }
.share .chip:hover:not(:disabled) { border-color: var(--accent); }
.share .chip.on { background: var(--accent-soft); border-color: transparent; color: var(--accent); }
/* The one registry a copy cannot leave: not a choice, but still what the row says. */
.share .chip:disabled { cursor: default; opacity: 1; }
.group { gap: 14px; align-items: center; }
.kv .row { align-items: center; }
.foot { margin-top: 12px; }
</style>
