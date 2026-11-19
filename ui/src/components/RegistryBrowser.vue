<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { api, type BrowseReceiver, type BrowseSender, type Bridge, type Config, type Device } from '../api';
import { domainName, registryName } from '../names';
import { fail, notify } from '../toast';
import BrowseList from './BrowseList.vue';

/**
 * Browse a registry and copy from it. Opened on demand, from the place the copy goes to,
 * so the target is never in doubt:
 *
 *  - `mode="ports"` with a `target` device: tick senders and receivers, copy them into it.
 *  - `mode="device"`: the registry's devices, each copyable 1:1 into a device of its own
 *    on `bridge`. What the original gains later is copied too.
 *
 * A sender copy is published in the bridge's other domain, a receiver proxy offered
 * there — a copy always runs away from the registry it comes from. Only registries in
 * one of the bridge's two domains are offered.
 */
const props = defineProps<{ cfg: Config | null; mode: 'ports' | 'device'; bridge: Bridge | null; target?: Device | null }>();
const emit = defineEmits<{ changed: [] }>();

const senders = ref<BrowseSender[]>([]);
const receivers = ref<BrowseReceiver[]>([]);
const sourceRegistry = ref('');
const filter = ref('');
const busy = ref(false);
const paging = ref<{ limit: number | null; pages: number; truncated: boolean } | null>(null);
const watchFeeds = ref<{ registryId: string; kind: 'sender' | 'receiver'; state: 'connecting' | 'open' | 'retrying'; error: string | null }[]>([]);

const registries = computed(() =>
  (props.cfg?.registries ?? []).filter((r) => r.enabled && (!props.bridge || props.bridge.domains.includes(r.domainId))),
);

const originDomain = computed(() => registries.value.find((r) => r.id === sourceRegistry.value)?.domainId ?? '');
const otherSide = computed(() =>
  props.bridge ? (props.bridge.domains[0] === originDomain.value ? props.bridge.domains[1] : props.bridge.domains[0]) : '',
);

/** Whether this registry's feed is live: every one of its subscriptions is open. */
const feed = computed(() => {
  const mine = watchFeeds.value.filter((f) => f.registryId === sourceRegistry.value);
  if (!mine.length) return null;
  const broken = mine.find((f) => f.state !== 'open');
  return broken
    ? { live: false, text: broken.state === 'connecting' ? 'Connecting' : 'Reconnecting', title: broken.error ?? '' }
    : { live: true, text: 'Live', title: 'Changes of the originals arrive through this registry\'s feed — nothing is polled.' };
});

/**
 * Search over everything a row is known by: its name, device, node and format. Every
 * word has to match somewhere, in any order — "snp 3 video" finds the third video
 * sender of the SNP without typing its exact label.
 */
const terms = computed(() => filter.value.toLowerCase().split(/\s+/).filter(Boolean));
const searching = computed(() => terms.value.length > 0);
const matches = (...fields: (string | null | undefined)[]) => {
  const text = fields.filter(Boolean).join(' ').toLowerCase();
  return terms.value.every((t) => text.includes(t));
};
const visibleSenders = computed(() => senders.value.filter((s) => matches(s.label, s.deviceLabel, s.nodeLabel, s.flow?.media_type)));
const visibleReceivers = computed(() =>
  receivers.value.filter((r) => matches(r.label, r.deviceLabel, r.nodeLabel, r.format.split(':').pop(), ...(r.caps?.media_types ?? []))),
);

/** The registry's devices, for copying one as a whole. */
interface OriginDevice {
  key: string;
  label: string;
  node: string;
  senders: number;
  receivers: number;
  ours: boolean;
  followedBy: string | null;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const originDevices = computed(() => {
  const by = new Map<string, OriginDevice>();
  const add = (row: BrowseSender | BrowseReceiver, kind: 'senders' | 'receivers') => {
    const d = by.get(row.device_id) ?? { key: row.device_id, label: row.deviceLabel, node: row.nodeLabel ?? 'Unknown node', senders: 0, receivers: 0, ours: row.ours, followedBy: null };
    d[kind]++;
    d.followedBy ??= row.followedBy ?? null;
    by.set(row.device_id, d);
  };
  for (const s of senders.value) add(s, 'senders');
  for (const r of receivers.value) add(r, 'receivers');
  const nodes = new Map<string, OriginDevice[]>();
  for (const d of by.values()) {
    if (!matches(d.label, d.node)) continue;
    nodes.set(d.node, [...(nodes.get(d.node) ?? []), d]);
  }
  return [...nodes]
    .map(([node, devices]) => ({ node, devices: devices.sort((a, b) => collator.compare(a.label, b.label)) }))
    .sort((a, b) => collator.compare(a.node, b.node));
});
const countsOf = (d: OriginDevice) =>
  [d.senders ? `${d.senders} sender${d.senders === 1 ? '' : 's'}` : '', d.receivers ? `${d.receivers} receiver${d.receivers === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');

/** What a receiver is subscribed to, by the sender's name where this registry knows it. */
const senderNames = computed(() => new Map(senders.value.map((s) => [s.id, s.label])));
function currently(r: BrowseReceiver): string {
  const sub = r.subscription;
  if (!sub?.active) return 'Idle';
  if (!sub.sender_id) return 'Active, manual SDP';
  return senderNames.value.get(sub.sender_id) ?? 'A sender not in this registry';
}

const senderList = ref<{ expandAll: (open: boolean) => void } | null>(null);
const receiverList = ref<{ expandAll: (open: boolean) => void } | null>(null);
function expandAll(open: boolean) {
  senderList.value?.expandAll(open);
  receiverList.value?.expandAll(open);
}

/**
 * `quiet` re-reads after a copy without emptying the lists first. Emptying them made the
 * tables vanish and come back, and the page jumped under the pointer every time.
 */
async function browse(quiet = false) {
  if (!sourceRegistry.value) return;
  if (!quiet) {
    busy.value = true;
    senders.value = [];
    receivers.value = [];
    selected.sender.clear();
    selected.receiver.clear();
  }
  try {
    const [res, w] = await Promise.all([api.browse(sourceRegistry.value), api.mirrorWatch().catch(() => [])]);
    senders.value = res.senders;
    receivers.value = res.receivers;
    paging.value = res.paging;
    watchFeeds.value = w;
    fail(null);
  } catch (e) {
    fail((e as Error).message);
  } finally {
    if (!quiet) busy.value = false;
  }
}
defineExpose({ browse });

const formatOf = (format: string): 'video' | 'audio' | 'data' =>
  format.endsWith(':audio') ? 'audio' : format.endsWith(':data') ? 'data' : 'video';

/** Rows ticked for copying, per list. Cleared when another registry is browsed. */
const selected = reactive({ sender: new Set<string>(), receiver: new Set<string>() });
// MXL is shared memory on one host — nothing to NAT, no SDP: never copyable.
const copyableSender = (s: BrowseSender) => !s.copied && !s.ours && !s.mxl && !!s.manifest_href;
const copyableReceiver = (r: BrowseReceiver) => !r.copied && !r.ours && !r.mxl && r.controllable;
const MXL_TITLE = 'MXL is host-local shared memory: no multicast to NAT, no SDP — it cannot be federated into another network.';

function toggle(kind: 'sender' | 'receiver', ids: string[], on: boolean) {
  for (const id of ids) {
    if (on) selected[kind].add(id);
    else selected[kind].delete(id);
  }
}

/** The whole device, 1:1 — into a device of its own, and what it gains later follows. */
async function copyDevice(device: OriginDevice) {
  const bridge = props.bridge;
  if (!bridge) return;
  busy.value = true;
  notify(`Copying ${device.label}…`);
  try {
    const res = await api.copyDevice({ bridgeId: bridge.id, registryId: sourceRegistry.value, originDeviceId: device.key });
    const parts = [`${res.senders} sender(s)`, `${res.receivers} receiver(s)`];
    if (res.skipped.length) parts.push(`${res.skipped.length} not copied`);
    notify(`${device.label} copied 1:1 into ${bridge.label}: ${parts.join(', ')}`);
    fail(res.failed.length ? res.failed.map((f) => `${f.label}: ${f.error}`).join(' · ') : null);
    emit('changed');
  } catch (e) {
    fail((e as Error).message);
  } finally {
    busy.value = false;
  }
  await browse(true);
}

async function copySelected(kind: 'sender' | 'receiver') {
  const target = props.target;
  if (!target) return;
  const rows = (kind === 'sender' ? senders.value : receivers.value).filter((r) => selected[kind].has(r.id));
  busy.value = true;
  const failed: string[] = [];
  let done = 0;
  for (const item of rows) {
    notify(`${kind === 'sender' ? 'Copying' : 'Proxying'} ${done + 1} of ${rows.length}: ${item.label}…`);
    try {
      await api.createMirror({
        kind,
        deviceId: target.id,
        registryId: sourceRegistry.value,
        originId: item.id,
        originDeviceId: item.device_id,
        originLabel: item.label,
        ...(kind === 'receiver' ? { format: formatOf((item as BrowseReceiver).format) } : {}),
      });
      // Marked in place, so the row changes its last cell and nothing else moves.
      item.copied = true;
      selected[kind].delete(item.id);
      done++;
    } catch (e) {
      failed.push(`${item.label}: ${(e as Error).message}`);
    }
  }
  busy.value = false;
  fail(failed.length ? failed.join(' · ') : null);
  if (done) {
    notify(kind === 'sender' ? `${done} sender(s) copied into ${target.label}` : `${done} receiver(s) proxied into ${target.label}`);
    emit('changed');
  }
  await browse(true);
}

// Last, because it browses at once when the configuration is already there — and
// browse() touches everything declared above.
watch(
  registries,
  (regs) => {
    if (regs.some((r) => r.id === sourceRegistry.value)) return;
    sourceRegistry.value = regs[0]?.id ?? '';
    if (sourceRegistry.value) void browse();
  },
  { immediate: true },
);
</script>

<template>
  <div class="browser">
    <div class="row source-pick">
      <label class="grow">Registry
        <select v-model="sourceRegistry" @change="browse()">
          <option v-for="r in registries" :key="r.id" :value="r.id">{{ r.label }} — {{ domainName(r.domainId) }}</option>
        </select>
      </label>
      <span v-if="feed" class="state sub" :title="feed.title"><span class="led" :class="feed.live ? 'ok' : 'warn'"></span>{{ feed.text }}</span>
      <button :disabled="busy || !sourceRegistry" @click="browse()">{{ busy ? 'Loading…' : 'Reload' }}</button>
    </div>
    <p v-if="!registries.length" class="warn">No enabled registry in {{ bridge ? `${domainName(bridge.domains[0])} or ${domainName(bridge.domains[1])}` : 'a domain of this virtual device' }}.</p>
    <p v-if="paging?.truncated" class="warn">The registry returned more pages than are followed — the list may be incomplete.</p>

    <div class="toolbar">
      <input v-model="filter" type="search" class="grow" :placeholder="mode === 'device' ? 'Search device or node' : 'Search name, device, node or format'" @keydown.esc="filter = ''" />
      <template v-if="mode === 'ports'">
        <button class="plain" :disabled="searching" title="Expand all" @click="expandAll(true)">▾</button>
        <button class="plain" :disabled="searching" title="Collapse all" @click="expandAll(false)">▸</button>
      </template>
    </div>

    <!-- ── A whole device, 1:1 ── -->
    <template v-if="mode === 'device'">
      <table class="devices">
        <tbody v-for="n in originDevices" :key="n.node">
          <tr class="node"><td colspan="2"><strong>{{ n.node }}</strong></td></tr>
          <tr v-for="d in n.devices" :key="d.key">
            <td class="dev">{{ d.label }}<small>{{ countsOf(d) }}</small></td>
            <td class="act">
              <span v-if="d.followedBy" class="state sub"><span class="led ok"></span>1:1 in {{ d.followedBy }}</span>
              <small v-else-if="d.ours" title="Copying our own copy would loop.">One of ours</small>
              <button v-else :disabled="busy || !bridge" @click="copyDevice(d)">Copy 1:1</button>
            </td>
          </tr>
        </tbody>
        <tbody v-if="!originDevices.length">
          <tr><td colspan="2" class="muted">{{ busy ? 'Loading…' : searching ? 'Nothing matches the search.' : 'No devices in this registry.' }}</td></tr>
        </tbody>
      </table>
    </template>

    <!-- ── Single senders and receivers into the target device ── -->
    <template v-else>
      <div class="list-head">
        <h3>Senders</h3>
        <small>{{ visibleSenders.length }}<template v-if="searching"> of {{ senders.length }}</template> · copied into {{ domainName(otherSide) }}</small>
        <button class="right" :class="{ primary: selected.sender.size }" :disabled="busy || !target || !selected.sender.size" @click="copySelected('sender')">
          Copy {{ selected.sender.size || '' }}
        </button>
      </div>
      <BrowseList
        ref="senderList"
        :rows="visibleSenders"
        :selected="selected.sender"
        :copyable="copyableSender"
        :searching="searching"
        :busy="busy"
        noun="sender"
        :col-classes="['c-ess']"
        :inactive="(s) => s.subscription?.active === false || !!s.mxl"
        @toggle="(ids, on) => toggle('sender', ids, on)"
      >
        <template #head><th>Essence</th></template>
        <template #device="{ device: d }">
          <small v-if="d.rows[0]?.followedBy" class="follow">1:1 in {{ d.rows[0].followedBy }}</small>
        </template>
        <template #cells="{ row: s }">
          <td>
            <template v-if="s.flow">{{ s.flow.media_type }}<small v-if="s.flow.frame_width">{{ s.flow.frame_width }}×{{ s.flow.frame_height }}</small></template>
            <small v-else>Unknown</small>
          </td>
        </template>
        <template #status="{ row: s }">
          <small v-if="s.mxl" :title="MXL_TITLE">MXL, host-local</small>
          <span v-else-if="s.copied" class="state sub"><span class="led ok"></span>Copied</span>
          <small v-else-if="s.subscription?.active === false" title="Switched off at the device.">Inactive</small>
          <small v-else-if="s.ours" title="Copying our own copy would loop.">One of ours</small>
          <small v-else-if="!s.manifest_href" title="No manifest_href, so there is no SDP to read.">No manifest</small>
        </template>
      </BrowseList>

      <div class="list-head">
        <h3>Receivers</h3>
        <small>{{ visibleReceivers.length }}<template v-if="searching"> of {{ receivers.length }}</template> · proxied into {{ domainName(otherSide) }}</small>
        <button class="right" :class="{ primary: selected.receiver.size }" :disabled="busy || !target || !selected.receiver.size" @click="copySelected('receiver')">
          Proxy {{ selected.receiver.size || '' }}
        </button>
      </div>
      <BrowseList
        ref="receiverList"
        :rows="visibleReceivers"
        :selected="selected.receiver"
        :copyable="copyableReceiver"
        :searching="searching"
        :busy="busy"
        noun="receiver"
        :col-classes="['c-ess', 'c-cur']"
        :inactive="(r) => !!r.mxl"
        @toggle="(ids, on) => toggle('receiver', ids, on)"
      >
        <template #head><th>Accepts</th><th>Currently</th></template>
        <template #device="{ device: d }">
          <small v-if="d.rows[0]?.followedBy" class="follow">1:1 in {{ d.rows[0].followedBy }}</small>
        </template>
        <template #cells="{ row: r }">
          <td>{{ (r.caps?.media_types ?? []).join(', ') || '—' }}</td>
          <td><small>{{ currently(r) }}</small></td>
        </template>
        <template #status="{ row: r }">
          <small v-if="r.mxl" :title="MXL_TITLE">MXL, host-local</small>
          <span v-else-if="r.copied" class="state sub"><span class="led ok"></span>Proxied</span>
          <small v-else-if="r.ours">One of ours</small>
          <small v-else-if="!r.controllable" title="Advertises no sr-ctrl control, so it cannot be driven over IS-05.">Not controllable</small>
        </template>
      </BrowseList>
    </template>
  </div>
</template>

<style scoped>
.grow { flex: 1 1 12rem; min-width: 0; }
.source-pick { align-items: center; }
.source-pick label { flex-direction: row; align-items: center; gap: 8px; }
.source-pick select { flex: 1; min-width: 0; }
.toolbar { position: sticky; top: -14px; z-index: 5; display: flex; align-items: center; gap: 6px; padding: 10px 0; background: var(--panel); }
.list-head { display: flex; align-items: baseline; gap: 8px; margin: 14px 0 6px; }
.follow { display: inline; margin-left: 8px; color: var(--ok); }
.devices tr.node > td { background: var(--panel2); }
.devices .dev { padding-left: 20px; }
.devices .act { width: 11rem; text-align: right; vertical-align: middle; }
</style>
