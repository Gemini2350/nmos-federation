<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api, type Channel, type Device, type Mirror, type Status } from '../api';
import { useLive } from '../live';
import { domainName, primeFromStatus, registryNames } from '../names';
import { fail } from '../toast';
import type { Tone } from '../ports';
import ArmButton from '../components/ArmButton.vue';
import RegistryStatusTable from '../components/RegistryStatusTable.vue';

/**
 * How the installation is doing: a line of health, then whatever is wrong, then the
 * registries and the running channels — each channel by the names of what it carries,
 * with its addresses in the opened row.
 */
const status = ref<Status | null>(null);
const channels = ref<Channel[]>([]);
const devices = ref<Device[]>([]);
const mirrors = ref<Mirror[]>([]);

async function load() {
  try {
    [status.value, channels.value, devices.value, mirrors.value] = await Promise.all([api.status(), api.channels(), api.devices(), api.mirrors()]);
    primeFromStatus(status.value);
    fail(null);
  } catch (e) {
    fail((e as Error).message);
  }
}
const { refresh } = useLive(load, (type) => type !== 'hello');
// Events carry every change; the slow poll only keeps "heartbeat 12 s ago" from going stale.
let poll: number | undefined;
onMounted(() => (poll = window.setInterval(refresh, 10_000)));
onBeforeUnmount(() => clearInterval(poll));
const act = (fn: () => Promise<unknown>) => fn().then(refresh).catch((e: Error) => fail(e.message));

// ---- channels, by the names of what they carry --------------------------------
interface Row {
  channel: Channel;
  kind: 'rx' | 'tx';
  port: string;
  source: string;
  deviceId: string;
  word: string;
  tone: Tone;
}
const deviceById = computed(() => new Map(devices.value.map((d) => [d.id, d])));
const rows = computed<Row[]>(() => {
  const mirrorById = new Map(mirrors.value.map((m) => [m.id, m]));
  const receivers = new Map(devices.value.flatMap((d) => (d.receivers ?? []).map((r) => [r.id, r] as const)));
  return channels.value.map((c) => {
    const copy = c.mirrorId ? mirrorById.get(c.mirrorId) : undefined;
    const unconnected = c.state === 'active' && !!c.remoteReceiver && !c.remoteReceiver.connected;
    const inactive = c.state === 'active' && c.originActive === false;
    return {
      channel: c,
      kind: copy ? 'tx' : 'rx',
      port: copy ? copy.name : (receivers.get(c.receiverId)?.label ?? 'Unknown receiver'),
      source: copy ? copy.originLabel : (c.originSenderLabel ?? 'Unknown source'),
      deviceId: c.deviceId,
      word: inactive ? 'Inactive' : unconnected ? 'Not connected' : c.state.charAt(0).toUpperCase() + c.state.slice(1),
      tone: c.state === 'failed' ? 'bad' : inactive ? 'off' : unconnected || c.state !== 'active' ? 'warn' : 'ok',
    };
  });
});

const onlyProblems = ref(false);
const search = ref('');
const terms = computed(() => search.value.toLowerCase().split(/\s+/).filter(Boolean));
const troubled = (r: Row) => r.tone === 'bad' || r.tone === 'warn';
const groups = computed(() => {
  const by = new Map<string, Row[]>();
  for (const r of rows.value) {
    if (onlyProblems.value && !troubled(r)) continue;
    const device = deviceById.value.get(r.deviceId)?.label ?? '';
    const text = `${r.port} ${r.source} ${device} ${r.word}`.toLowerCase();
    if (!terms.value.every((t) => text.includes(t))) continue;
    by.set(r.deviceId, [...(by.get(r.deviceId) ?? []), r]);
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return [...by].map(([deviceId, list]) => ({
    deviceId,
    label: deviceById.value.get(deviceId)?.label ?? 'Unknown device',
    rows: list.sort((a, b) => collator.compare(a.port, b.port)),
  }));
});
const open = ref<Set<string>>(new Set());
function flip(id: string) {
  const next = new Set(open.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  open.value = next;
}

// ---- health and problems ---------------------------------------------------------
interface Problem {
  tone: 'bad' | 'warn';
  text: string;
  sub: string;
  to?: string;
}
const problems = computed<Problem[]>(() => {
  const s = status.value;
  if (!s) return [];
  const list: Problem[] = [];
  for (const d of s.domains.filter((x) => x.nodeApiError)) {
    list.push({ tone: 'bad', text: `No node API in ${d.label}`, sub: `${d.nodeApiError} — its resources are registered, but nothing answers at ${d.address}.` });
  }
  for (const b of s.bridges.filter((x) => x.enabled && !x.usable)) {
    list.push({ tone: 'bad', text: `Virtual device ${b.label} registers nothing`, sub: 'One of its domains does not exist.', to: '/virtual-devices' });
  }
  for (const r of s.registries.filter((x) => x.state === 'down' || x.state === 'degraded')) {
    list.push({ tone: r.state === 'down' ? 'bad' : 'warn', text: `Registry ${r.label} ${r.state === 'down' ? 'is unreachable' : 'is degraded'}`, sub: r.error ?? r.note ?? '' });
  }
  if (s.nat.enabled) {
    for (const [fabric, sw] of Object.entries(s.switches).filter(([, x]) => !x.reachable)) {
      list.push({ tone: 'bad', text: `Switch ${fabric} is unreachable`, sub: sw.error ?? '' });
    }
  }
  // Per device, not per port: 75 proxies of one box that is switched off are one problem.
  const offline = new Map<string, number>();
  for (const m of mirrors.value.filter((x) => x.originMissing)) offline.set(m.deviceId, (offline.get(m.deviceId) ?? 0) + 1);
  for (const [deviceId, n] of offline) {
    const total = mirrors.value.filter((m) => m.deviceId === deviceId).length;
    list.push({
      tone: 'bad',
      text: `${deviceById.value.get(deviceId)?.label ?? 'A device'}: ${n === total ? `all ${n}` : `${n} of ${total}`} original${n === 1 ? '' : 's'} offline`,
      sub: 'They are not in their registry. The copies keep their ids and come back with them.',
      to: `/virtual-devices/${deviceId}?filter=problems`,
    });
  }
  for (const r of rows.value.filter(troubled)) {
    list.push({
      tone: r.tone as 'bad' | 'warn',
      text: `${r.port}: ${r.word.toLowerCase()}`,
      sub: r.channel.error ?? r.channel.remoteReceiver?.error ?? '',
      to: `/virtual-devices/${r.deviceId}?filter=problems`,
    });
  }
  return list;
});

const health = computed(() => {
  const s = status.value;
  if (!s) return [];
  const used = s.registries.filter((r) => r.state !== 'disabled');
  const good = used.filter((r) => r.state === 'ok').length;
  const failed = rows.value.filter((r) => r.tone === 'bad').length;
  const cards: { label: string; value: string; tone: Tone }[] = [
    { label: 'Registries', value: `${good} of ${used.length} ok`, tone: good === used.length ? 'ok' : used.some((r) => r.state === 'down') ? 'bad' : 'warn' },
    { label: 'Channels', value: failed ? `${rows.value.length - failed} running, ${failed} failed` : `${rows.value.length} running`, tone: failed ? 'bad' : rows.value.length ? 'ok' : 'off' },
  ];
  if (!s.nat.enabled) cards.push({ label: 'NAT', value: 'Off, SDPs copied verbatim', tone: 'off' });
  for (const [fabric, sw] of Object.entries(s.switches)) {
    cards.push({ label: `Switch ${fabric}`, value: sw.reachable ? sw.version || 'Reachable' : 'Unreachable', tone: sw.reachable ? 'ok' : s.nat.enabled ? 'bad' : 'off' });
  }
  for (const [domainId, pool] of Object.entries(s.pools)) {
    cards.push({ label: `Pool ${domainName(domainId)}`, value: `${pool.free} of ${pool.total} pairs free`, tone: pool.free ? 'ok' : 'warn' });
  }
  return cards;
});
</script>

<template>
  <div class="head">
    <h2>Status</h2>
    <button class="right" @click="act(api.reconcile)">Reconcile now</button>
  </div>

  <template v-if="status">
    <section class="health">
      <div v-for="c in health" :key="c.label" class="card">
        <small>{{ c.label }}</small>
        <div class="state"><span :class="['led', c.tone]"></span>{{ c.value }}</div>
      </div>
    </section>

    <section class="card">
      <h3>Problems</h3>
      <p v-if="!problems.length" class="state muted"><span class="led ok"></span>Nothing is wrong.</p>
      <table v-else>
        <tbody>
          <tr v-for="(p, i) in problems" :key="i">
            <td><span class="state"><span :class="['led', p.tone]"></span><strong>{{ p.text }}</strong></span><small class="indent">{{ p.sub }}</small></td>
            <td class="go"><RouterLink v-if="p.to" :to="p.to">Open</RouterLink></td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card">
      <h3>Registries</h3>
      <RegistryStatusTable :registries="status.registries" show-test @probed="refresh" />
    </section>

    <section class="card">
      <div class="toolbar">
        <h3>Channels</h3>
        <div class="chips">
          <button :class="['chip', { on: !onlyProblems }]" @click="onlyProblems = false">All {{ rows.length }}</button>
          <button :class="['chip', { on: onlyProblems }]" @click="onlyProblems = true">Problems {{ rows.filter(troubled).length }}</button>
        </div>
        <input v-model="search" type="search" class="search" placeholder="Search port, source or device" @keydown.esc="search = ''" />
      </div>
      <p v-if="!rows.length" class="muted">No channel is running. Connect a source to a receiver of a virtual device in your controller.</p>
      <div v-else class="scroll-x">
      <table class="channels">
        <colgroup><col style="width: 46px" /><col /><col style="width: 28%" /><col style="width: 20%" /><col style="width: 9rem" /><col style="width: 30px" /></colgroup>
        <thead><tr><th></th><th>Port</th><th>Source</th><th>Direction</th><th>State</th><th></th></tr></thead>
        <tbody v-for="g in groups" :key="g.deviceId">
          <tr class="group">
            <td colspan="6"><RouterLink :to="`/virtual-devices/${g.deviceId}`"><strong>{{ g.label }}</strong></RouterLink> <small class="inline">{{ g.rows.length }} channel{{ g.rows.length === 1 ? '' : 's' }}</small></td>
          </tr>
          <template v-for="r in g.rows" :key="r.channel.id">
            <tr :class="['chan', { open: open.has(r.channel.id) }]" @click="flip(r.channel.id)">
              <td><span :class="['tag', r.kind]">{{ r.kind === 'rx' ? 'RX' : 'TX' }}</span></td>
              <td><strong>{{ r.port }}</strong></td>
              <td>{{ r.source }}<small v-if="r.channel.originRegistries?.length">{{ registryNames(r.channel.originRegistries) }}</small></td>
              <td>{{ domainName(r.channel.sourceDomain) }} → {{ domainName(r.channel.targetDomain) }}</td>
              <td><span :class="['state', { [r.tone]: troubled(r) }]"><span :class="['led', r.tone]"></span>{{ r.word }}</span></td>
              <td class="muted">{{ open.has(r.channel.id) ? '▾' : '▸' }}</td>
            </tr>
            <tr v-if="open.has(r.channel.id)" class="detail">
              <td></td>
              <td colspan="5">
                <div class="kv">
                  <template v-if="r.channel.error || r.channel.remoteReceiver?.error"><span>Error</span><span class="bad">{{ r.channel.error || r.channel.remoteReceiver?.error }}</span></template>
                  <span>Source stream</span>
                  <span><div v-for="leg in r.channel.legs" :key="leg.fabric">{{ leg.fabric }}: {{ leg.group }}:{{ leg.port }}<template v-if="leg.source"> from {{ leg.source }}</template></div></span>
                  <span>Federation stream</span>
                  <span v-if="r.channel.allocation">red: {{ r.channel.allocation.groups.red }} · blue: {{ r.channel.allocation.groups.blue }} · NAT group {{ r.channel.allocation.natGroupId }}</span>
                  <span v-else>NAT off — the SDP is copied verbatim.</span>
                  <span>Published in</span><span>{{ registryNames(r.channel.publishedIn) || '—' }}</span>
                </div>
                <div class="row actions">
                  <button v-if="r.channel.state === 'failed'" @click="act(() => api.retryChannel(r.channel.receiverId))">Retry</button>
                  <ArmButton label="Tear down" @go="act(() => api.dropChannel(r.channel.receiverId))" />
                </div>
              </td>
            </tr>
          </template>
        </tbody>
        <tbody v-if="!groups.length"><tr><td colspan="6" class="muted">Nothing matches.</td></tr></tbody>
      </table>
      </div>
    </section>
  </template>
</template>

<style scoped>
.health { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 12px; }
.health .card { margin: 0; padding: 10px 14px; }
.health small { display: block; margin-bottom: 2px; }
section.card { margin-top: 12px; }
section.card > h3 { margin-bottom: 8px; }
.toolbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
.search { margin-left: auto; width: 16rem; max-width: 100%; }
.indent { padding-left: 14px; }
.inline { display: inline; margin-left: 6px; }
.go { width: 4rem; text-align: right; vertical-align: middle; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.channels { table-layout: fixed; }
.channels td { overflow-wrap: anywhere; }
tr.group > td { background: var(--panel2); }
tr.group a { color: var(--text); }
tr.chan { cursor: pointer; }
tr.chan:hover, tr.chan.open, tr.detail { background: var(--panel2); }
tr.chan.open > td { border-bottom-color: transparent; }
.state.bad, .state.warn { font-weight: 600; }
.detail .actions { margin: 12px 0 4px; }
</style>
