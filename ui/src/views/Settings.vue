<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  api,
  registryUrl,
  DEFAULT_REGISTRY_PORT,
  type Config,
  type DiscoveryResult,
  type HostInterface,
  type Issue,
  type RegistryStatus,
  type About,
} from '../api';
import RegistryStatusTable from '../components/RegistryStatusTable.vue';
import InfoHint from '../components/InfoHint.vue';
import ArmButton from '../components/ArmButton.vue';
import { fail, notify } from '../toast';

const cfg = ref<Config | null>(null);
const issues = ref<Issue[]>([]);
const probe = ref<Record<string, string>>({});
const registryStatus = ref<RegistryStatus[]>([]);
const hostInterfaces = ref<HostInterface[]>([]);
const discovery = ref<DiscoveryResult | null>(null);
const discovering = ref(false);
const about = ref<About | null>(null);

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
/** "0.1.0 · build 7ceefd1": the number names the release, the commit the exact build. */
const versionLine = computed(() => {
  const a = about.value;
  if (!a) return '';
  return a.commit ? `Version ${a.version} · build ${a.commit}` : `Version ${a.version}`;
});

/** Addresses this host actually holds — with network_mode: host, the real ones. */
const usable = () => hostInterfaces.value.filter((i) => !i.internal);

/**
 * IDs are opaque keys — devices and registries refer to them, so they must never change
 * once something points at one. New entries get the next free number; the field is not
 * shown at all, because the only thing an operator could do with it is break a reference.
 */
function nextId(existing: string[]): string {
  const used = new Set(existing);
  for (let n = 1; ; n++) if (!used.has(String(n))) return String(n);
}

function slug(label: string, taken: Set<string>, fallback: string): string {
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || fallback;
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) candidate = `${base}-${n++}`;
  return candidate;
}



async function loadRegistryStatus() {
  registryStatus.value = await api.registries().catch(() => []);
}

async function refresh() {
  try {
    cfg.value = await api.config();
    hostInterfaces.value = await api.interfaces().catch(() => []);
    await loadRegistryStatus();
    fail(null);
  } catch (e) {
    fail((e as Error).message);
  }
}

async function save() {
  if (!cfg.value) return;
  try {
    const res = await api.saveConfig(cfg.value);
    issues.value = res.issues;
    notify(res.issues.length ? 'Saved, with remarks.' : 'Saved.');
    fail(null);
    await refresh();
  } catch (e) {
    fail((e as Error).message);
  }
}

async function check() {
  if (!cfg.value) return;
  issues.value = (await api.validateConfig(cfg.value)).issues;
}

function pickInterface(index: number, address: string) {
  const d = cfg.value?.domains[index];
  const iface = hostInterfaces.value.find((i) => i.address === address);
  if (!d || !iface) return;
  d.iface.address = iface.address;
  d.iface.name = iface.name;
}

function addDomain() {
  if (!cfg.value) return;
  // Default to an address this host actually has: typing it by hand is the step most
  // likely to be wrong, and an unreachable node href stays invisible until a controller
  // tries to fetch a transport file.
  const free = usable().find((i) => !cfg.value!.domains.some((d) => d.iface.address === i.address)) ?? usable()[0];
  cfg.value.domains.push({
    id: nextId(cfg.value.domains.map((d) => d.id)),
    label: 'Partner',
    kind: 'external',
    iface: { name: free?.name ?? 'eth1', address: free?.address ?? '' },
    firstLeg: 'red',
    switchInterface: { red: '', blue: '' },
    pool: { base: '239.200.0.0', pairs: 64, sourceNat: null },
    enabled: true,
  });
}

function addRegistry() {
  if (!cfg.value) return;
  cfg.value.registries.push({
    id: nextId(cfg.value.registries.map((r) => r.id)),
    label: 'Registry',
    domainId: cfg.value.domains[0]?.id ?? '',
    mode: 'manual',
    ip: '',
    port: DEFAULT_REGISTRY_PORT,
    tls: false,
    version: 'v1.3',
    enabled: true,
  });
}

function toggleSourceNat(index: number) {
  const d = cfg.value?.domains[index];
  if (!d) return;
  d.pool.sourceNat = d.pool.sourceNat ? null : { red: '', blue: '' };
}

async function probeSwitch(fabric: 'red' | 'blue') {
  try {
    const r = await api.probeSwitch(fabric);
    probe.value[fabric] = r.reachable ? `reachable — ${r.version ?? ''}` : `unreachable: ${r.error ?? ''}`;
  } catch (e) {
    probe.value[fabric] = (e as Error).message;
  }
}

const cleanupResult = ref<string | null>(null);
const resetPlan = ref<Record<string, number> | null>(null);
const busy = ref(false);

/** Removes what an earlier run left in the registries — see POST /api/cleanup. */
async function runCleanup() {
  busy.value = true;
  try {
    const res = await api.cleanup();
    const total = res.registries.reduce((n, r) => n + r.removed.length, 0);
    cleanupResult.value = total
      ? `Removed ${total}: ${res.registries.filter((r) => r.removed.length).map((r) => `${r.registry} (${r.removed.length})`).join(', ')}`
      : 'Nothing left over — the registries match the configuration.';
    fail(null);
    await loadRegistryStatus();
  } catch (e) {
    fail((e as Error).message);
  } finally {
    busy.value = false;
  }
}

/** Two steps on purpose: the first only reports what a reset would remove. */
async function askReset() {
  busy.value = true;
  try {
    const res = await api.reset(false);
    resetPlan.value = res.wouldRemove ?? null;
    fail(null);
  } catch (e) {
    fail((e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function doReset() {
  busy.value = true;
  try {
    const res = await api.reset(true);
    const removed = (res.removed ?? []).reduce((n, r) => n + r.removed.length, 0);
    cleanupResult.value = `Reset done — ${removed} registry resource(s) removed.`;
    resetPlan.value = null;
    issues.value = [];
    fail(null);
    await refresh();
  } catch (e) {
    fail((e as Error).message);
  } finally {
    busy.value = false;
  }
}

async function runDiscovery() {
  discovering.value = true;
  try {
    discovery.value = await api.discover();
    fail(null);
  } catch (e) {
    fail((e as Error).message);
  } finally {
    discovering.value = false;
  }
}

function useDiscovered(url: string) {
  if (!cfg.value) return;
  try {
    const parsed = new URL(url);
    const tls = parsed.protocol === 'https:';
    cfg.value.registries.push({
      id: nextId(cfg.value.registries.map((r) => r.id)),
      label: parsed.hostname,
      domainId: cfg.value.domains[0]?.id ?? '',
      mode: 'manual',
      ip: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : tls ? 443 : 80,
      tls,
      version: 'v1.3',
      enabled: true,
    });
    } catch {
    fail(`cannot parse ${url}`);
  }
}

/** One part of the settings at a time; which one is kept in the address, so a reload stays on it. */
const TABS = [
  { id: 'domains', label: 'Domains' },
  { id: 'registries', label: 'Registries' },
  { id: 'nat', label: 'NAT and switches' },
  { id: 'maintenance', label: 'Maintenance' },
  { id: 'about', label: 'About' },
] as const;
type Tab = (typeof TABS)[number]['id'];
const route = useRoute();
const router = useRouter();
const tab = computed<Tab>(() => TABS.find((t) => t.id === route.query['tab'])?.id ?? 'domains');
const show = (id: Tab) => void router.replace({ query: { tab: id } });

onMounted(refresh);
// Apart from the settings: it is worth reading exactly when they do not load.
onMounted(async () => {
  about.value = await api.about().catch(() => null);
});
</script>

<template>
  <div class="head">
    <h2>Settings</h2>
    <span v-if="tab !== 'about'" class="right row">
      <button @click="check">Check</button>
      <button class="primary" @click="save">Save</button>
    </span>
  </div>
  <div class="tabs">
    <button v-for="t in TABS" :key="t.id" :class="['tab', { active: tab === t.id }]" @click="show(t.id)">{{ t.label }}</button>
  </div>
  <div v-if="issues.length" class="card issues">
    <div v-for="(i, n) in issues" :key="n" class="state"><span :class="['led', i.level === 'error' ? 'bad' : 'warn']"></span>{{ i.message }}</div>
  </div>

  <template v-if="cfg">
    <!-- ── Domains: identity and reachability only. Everything NAT-related lives under
         NAT and switches, where the plant is described. ── -->
    <section v-show="tab === 'domains'" class="card">
      <div class="head">
        <h3>
          Domains
          <InfoHint wide>
            A domain is one network with its own registry view. One for your own facility, one per partner.
            Everything about how a domain hangs on the switches — its L3 interfaces, its fabric order and its
            multicast pool — is configured under <strong>NAT and switches</strong>, because that describes the
            plant rather than the domain's identity.
          </InfoHint>
        </h3>
        <button class="right" @click="addDomain">Add domain</button>
      </div>
      <div class="scroll-x"><table class="grid">
        <colgroup>
          <col style="width: 22%" /><col style="width: 15%" /><col style="width: 31%" />
          <col style="width: 16%" /><col style="width: 9%" /><col style="width: 7%" />
        </colgroup>
        <thead>
          <tr>
            <th>Name<InfoHint text="Free to change at any time. What a device refers to is a number assigned behind the scenes, so renaming never detaches anything." /></th>
            <th>
              Role
              <InfoHint>
                Marks which domain is your own house. It only drives the defaults when creating a device, and
                the check that there is exactly one of them — the engine never branches on it. Direction comes
                solely from a device's source and target domain.
              </InfoHint>
            </th>
            <th>
              Our IP in this network
              <InfoHint wide>
                Where this software publishes its own NMOS Node API for this domain. It becomes
                <code>node.href</code> and <code>api.endpoints[].host</code>, so a controller in that network
                fetches our resources and a virtual sender's <code>/transportfile</code> over it — it has to be
                an address this host actually holds there. The list offers the host's own interfaces; physical
                NICs come first, because an address on a container bridge is reachable from nowhere useful.
              </InfoHint>
            </th>
            <th>Interface<InfoHint text="OS interface name. Used for interface_bindings on our resources, and to look up the MAC that IS-04 requires in interfaces[].port_id." /></th>
            <th>Enabled</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(d, i) in cfg.domains" :key="i" :title="`internal key: ${d.id}`">
            <td><input v-model="d.label" /></td>
            <td>
              <select v-model="d.kind">
                <option value="internal">Our own facility</option>
                <option value="external">Partner</option>
              </select>
            </td>
            <td>
              <select :value="d.iface.address" @change="pickInterface(i, ($event.target as HTMLSelectElement).value)">
                <option v-for="h in usable()" :key="h.address" :value="h.address">
                  {{ h.address }} — {{ h.name }}
                </option>
                <option v-if="d.iface.address && !usable().some((h) => h.address === d.iface.address)" :value="d.iface.address">
                  {{ d.iface.address }} (not on this host)
                </option>
              </select>
            </td>
            <td><input v-model="d.iface.name" /></td>
            <td><input type="checkbox" v-model="d.enabled" /></td>
            <td class="end"><button class="plain" title="Remove" @click="cfg.domains.splice(i, 1)">✕</button></td>
          </tr>
        </tbody>
      </table></div>
    </section>

    <!-- ── Registries ── -->
    <template v-if="tab === 'registries'">
      <section class="card">
        <div class="head">
          <h3>
            Registries
            <InfoHint wide>
              Each registry belongs to one domain, and several per domain is the normal case when partners share
              a network. Enter IP and port — the URL is assembled from them and shown in the last column, so a
              typo is visible before saving.
            </InfoHint>
          </h3>
          <button class="right" @click="addRegistry">Add registry</button>
        </div>
        <div class="scroll-x"><table class="grid">
          <colgroup>
            <col style="width: 14%" /><col style="width: 11%" /><col style="width: 11%" /><col style="width: 15%" />
            <col style="width: 7%" /><col style="width: 5%" /><col style="width: 10%" /><col style="width: 8%" />
            <col style="width: 14%" /><col style="width: 5%" />
          </colgroup>
          <thead>
            <tr>
              <th>Name</th>
              <th>Domain</th>
              <th>Mode<InfoHint text="manual: the address below. dnssd: found over DNS-SD, see the DNS-SD block underneath." /></th>
              <th>IP or hostname<InfoHint text="In dnssd mode this is the search domain instead — leave it empty to use the ones the host got from DHCP." /></th>
              <th>Port<InfoHint text="Registration API port. Defaults to 80; nmos-cpp configured with a single http_port typically listens on 8010." /></th>
              <th>TLS</th>
              <th>Version</th>
              <th>Enabled</th>
              <th>Address<InfoHint text="Assembled from IP, port and TLS. A port that matches the scheme's default is left out, because a strict registry rejects a URI that spells it out." /></th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, i) in cfg.registries" :key="i" :title="`internal key: ${r.id}`">
              <td><input v-model="r.label" /></td>
              <td><select v-model="r.domainId"><option v-for="d in cfg.domains" :key="d.id" :value="d.id">{{ d.label }}</option></select></td>
              <td><select v-model="r.mode"><option value="manual">manual</option><option value="dnssd">dnssd</option></select></td>
              <td>
                <input v-if="r.mode === 'manual'" v-model="r.ip" placeholder="192.168.11.100" />
                <small v-else>Found by DNS-SD</small>
              </td>
              <td><input type="number" min="1" max="65535" v-model.number="r.port" :disabled="r.mode === 'dnssd'" :placeholder="String(DEFAULT_REGISTRY_PORT)" /></td>
              <td><input type="checkbox" v-model="r.tls" :disabled="r.mode === 'dnssd'" /></td>
              <td><select v-model="r.version"><option value="v1.3">v1.3</option><option value="v1.2">v1.2</option></select></td>
              <td><input type="checkbox" v-model="r.enabled" /></td>
              <td><small>{{ registryUrl(r) ?? (r.mode === 'dnssd' ? 'Via DNS-SD' : '—') }}</small></td>
              <td class="end"><button class="plain" title="Remove" @click="cfg.registries.splice(i, 1)">✕</button></td>
            </tr>
          </tbody>
        </table></div>
      </section>

      <section class="card">
        <div class="head">
          <h3>
            Current status
            <InfoHint text="Reflects what is actually running, not what is in the form above — save first for a changed address to show up here." />
          </h3>
        </div>
        <RegistryStatusTable :registries="registryStatus" show-test @probed="loadRegistryStatus" />
      </section>

      <section class="card">
        <div class="head">
          <h3>
            DNS-SD
            <InfoHint wide>
              Both unicast DNS-SD and mDNS (<code>.local</code>) are queried, and both the current
              <code>_nmos-register._tcp</code> and the older <code>_nmos-registration._tcp</code> service name.
              The search domains come from the host — under <code>network_mode: host</code> those are the ones
              DHCP handed out, so there is nothing to configure. The result lists every name that was queried,
              so a miss is diagnosable.
            </InfoHint>
          </h3>
          <span class="right row">
            <button :disabled="discovering" @click="runDiscovery">{{ discovering ? 'Searching…' : 'Discover now' }}</button>
            <button :disabled="discovering" title="Drop cached addresses so the next contact resolves again." @click="api.refreshDiscovery().then(loadRegistryStatus)">Re-resolve</button>
          </span>
        </div>
        <template v-if="discovery">
          <p class="sub">Host search domains: {{ discovery.searchDomains.join(', ') || 'none in resolv.conf' }}</p>
          <table v-if="discovery.found.length">
            <thead><tr><th>Instance</th><th>Address</th><th>Versions</th><th>Priority</th><th>Via</th><th></th></tr></thead>
            <tbody>
              <tr v-for="d in discovery.found" :key="d.instance + d.url">
                <td>{{ d.instance }}<small>{{ d.serviceType }} in {{ d.domain }}</small></td>
                <td>
                  {{ d.url }}
                  <small v-if="d.addressSource === 'instance-name'" class="warn">
                    Announced {{ d.host }}, which does not resolve — address taken from the instance name.
                  </small>
                  <small v-else-if="d.address && d.host !== d.address">Announced {{ d.host }}</small>
                </td>
                <td>{{ d.versions.join(', ') || '—' }}</td>
                <td>{{ d.priority }}</td>
                <td>{{ d.via }}</td>
                <td class="end"><button @click="useDiscovered(d.url)">Add as registry</button></td>
              </tr>
            </tbody>
          </table>
          <p v-else class="warn">Nothing found.</p>
          <details v-if="discovery.tried.length || discovery.notes.length">
            <summary>What was queried</summary>
            <ul class="queried">
              <li v-for="(t, n) in discovery.tried" :key="'t' + n">{{ t }}</li>
              <li v-for="(n2, n) in discovery.notes" :key="'n' + n" class="warn">{{ n2 }}</li>
            </ul>
          </details>
        </template>
        <p v-else class="sub">Searches the network for registries and lists what answers.</p>
      </section>
    </template>

    <!-- ── NAT: the plant. How each domain hangs on each switch, and the pools. ── -->
    <template v-if="tab === 'nat'">
      <section class="card">
        <div class="head">
          <h3>
            NAT
            <InfoHint wide>
              This part describes the plant: how each domain hangs on the switches, and which addresses may be
              handed out. The software only configures the switch — the essence never passes through it.
            </InfoHint>
          </h3>
        </div>
        <div class="row">
          <label class="check">
            <input type="checkbox" v-model="cfg.nat.enabled" />
            <span>NAT enabled<InfoHint wide>
              With NAT off, every SDP is copied verbatim and no switch is touched. That is the right mode when
              the address plans of the houses involved do not collide and the networks are already routed.
            </InfoHint></span>
          </label>
          <label>
            <span>Driver<InfoHint text="mock logs the switch commands instead of sending them — the whole federation becomes visible in your controller without touching the network. Start here." /></span>
            <select v-model="cfg.nat.driver"><option value="arista-eapi">arista-eapi</option><option value="mock">mock</option></select>
          </label>
          <label>
            <span>NAT group from<InfoHint text="EOS requires the source and destination rule of one translation to share a group number. They are per switch, not per domain, so this range is the upper bound for simultaneous channels across all domains." /></span>
            <input type="number" v-model.number="cfg.nat.groupIdRange[0]" />
          </label>
          <label><span>to</span><input type="number" v-model.number="cfg.nat.groupIdRange[1]" /></label>
        </div>
      </section>

      <section class="card">
        <div class="head"><h3>Switches</h3></div>
        <div v-for="fabric in (['red', 'blue'] as const)" :key="fabric" class="row switch">
          <span :class="['tag', fabric]">{{ fabric }}</span>
          <label><span>Host</span><input v-model="cfg.nat.switches[fabric].host" /></label>
          <label><span>User</span><input v-model="cfg.nat.switches[fabric].user" /></label>
          <label><span>Password</span><input type="password" v-model="cfg.nat.switches[fabric].password" /></label>
          <label>
            <span>Join<InfoHint text="How the switch is made to pull the original stream and emit the translated one: a static IGMP join on the interfaces, PIM when the switch is last hop anyway, or nothing if the far side joins by itself." /></span>
            <select v-model="cfg.nat.switches[fabric].join">
              <option value="igmpStatic">igmpStatic</option><option value="pim">pim</option><option value="none">none</option>
            </select>
          </label>
          <label class="check"><input type="checkbox" v-model="cfg.nat.switches[fabric].tls" /><span>HTTPS</span></label>
          <button @click="probeSwitch(fabric)">Test</button>
          <small>{{ probe[fabric] ?? '' }}</small>
        </div>
      </section>

      <section class="card">
        <div class="head">
          <h3>
            How each domain hangs on the switches
            <InfoHint wide>
              For a channel, ingress is the <em>source</em> domain's interface and egress the <em>target</em>
              domain's — both on the same switch. That is why the interfaces belong to the domain rather than to
              the switch, and why direction needs no special case.
            </InfoHint>
          </h3>
        </div>
        <div class="scroll-x"><table class="grid">
          <colgroup>
            <col style="width: 16%" /><col style="width: 13%" /><col style="width: 13%" />
            <col style="width: 12%" /><col style="width: 14%" /><col style="width: 9%" /><col style="width: 23%" />
          </colgroup>
          <thead>
            <tr>
              <th>Domain</th>
              <th>L3 on red<InfoHint text="This domain's interface on the red switch — SVI, routed port or port-channel." /></th>
              <th>L3 on blue<InfoHint text="The same on the blue switch." /></th>
              <th>
                First m= line
                <InfoHint wide>
                  Which fabric the first media section of an incoming SDP belongs to; the other leg takes the
                  other fabric. This is configuration, not something read out of the stream — the plant already
                  states where each domain hangs, and guessing it from a source address would only add a way to
                  silently NAT a stream onto the wrong fabric. For a redundant SDP the order comes from the
                  <code>a=mid:</code> values named in <code>a=group:DUP</code>.
                </InfoHint>
              </th>
              <th>
                Pool base
                <InfoHint wide>
                  The range handed out for senders created <em>in</em> this domain. Addresses go out in pairs —
                  even is blue, odd is red — and a pair is reserved even for a single-leg source, so the base
                  address must be even.
                </InfoHint>
              </th>
              <th>Pairs</th>
              <th>
                Source NAT
                <InfoHint wide>
                  Also translates the source address, one per fabric at the same index as the group pair. Usually
                  necessary: with only the group translated, the stream keeps a source IP from the foreign
                  network, which SSM (<code>a=source-filter</code>) and RPF on the far side will not accept.
                </InfoHint>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(d, i) in cfg.domains" :key="i">
              <td class="mid"><strong>{{ d.label }}</strong></td>
              <td><input v-model="d.switchInterface.red" placeholder="Vlan101" /></td>
              <td><input v-model="d.switchInterface.blue" placeholder="Vlan102" /></td>
              <td>
                <select v-model="d.firstLeg"><option value="red">red</option><option value="blue">blue</option></select>
              </td>
              <td><input v-model="d.pool.base" placeholder="239.200.0.0" /></td>
              <td><input type="number" min="1" v-model.number="d.pool.pairs" /></td>
              <td>
                <div class="snat">
                  <label class="check"><input type="checkbox" :checked="!!d.pool.sourceNat" @change="toggleSourceNat(i)" /> On</label>
                  <template v-if="d.pool.sourceNat">
                    <input v-model="d.pool.sourceNat.red" placeholder="Red base" />
                    <input v-model="d.pool.sourceNat.blue" placeholder="Blue base" />
                  </template>
                </div>
              </td>
            </tr>
          </tbody>
        </table></div>
      </section>
    </template>

    <!-- ── Maintenance ── -->
    <section v-show="tab === 'maintenance'" class="card">
      <div class="head">
        <h3>
          Maintenance
          <InfoHint wide>
            <strong>Remove leftovers</strong> asks each registry for everything belonging to our nodes and
            deletes whatever the current configuration does not call for. That is the only way resources from an
            earlier run can be found: the record of what was registered is not kept across a restart, so they
            have to be identified by querying the registry.
          </InfoHint>
        </h3>
      </div>
      <p v-if="cleanupResult" class="state"><span class="led ok"></span>{{ cleanupResult }}</p>
      <div class="row">
        <button :disabled="busy" @click="runCleanup">Remove leftovers from the registries</button>
        <button :disabled="busy" @click="askReset">Factory reset…</button>
      </div>
      <div v-if="resetPlan" class="confirm">
        <p>
          A factory reset tears down every channel, removes everything this installation put into the
          registries, and wipes the configuration and state back to defaults. It cannot be undone.
        </p>
        <p>It would remove: <span v-for="(n, k) in resetPlan" :key="k">{{ k }}: {{ n }}&nbsp;&nbsp;</span></p>
        <div class="row">
          <ArmButton label="Reset everything" confirm="Click again to reset" :disabled="busy" @go="doReset" />
          <button :disabled="busy" @click="resetPlan = null">Cancel</button>
        </div>
      </div>
    </section>
  </template>

  <section v-show="tab === 'about'" class="card about">
    <div class="title">
      <img src="/icon.svg" alt="" width="44" height="44" />
      <div>
        <h2>NMOS Federation</h2>
        <small>{{ versionLine || 'Version unknown — the backend did not answer' }}</small>
      </div>
    </div>
    <p>
      A gateway for exchanging individual signals between separate ST 2110 / NMOS systems. It offers virtual
      receivers in one domain and publishes what is connected to them as virtual senders in another. The essence
      does not pass through this software: it runs over multicast NAT on the switches, which this software
      configures.
    </p>
    <div class="kv">
      <template v-if="about">
        <span>Build</span>
        <span>
          <template v-if="about.commit">{{ about.commit }}</template>
          <template v-if="about.commit && about.built"> · </template>
          <template v-if="about.built">{{ when(about.built) }}</template>
          <template v-if="!about.commit && !about.built">Not recorded — built without BUILD_COMMIT</template>
        </span>
        <span>Running since</span><span>{{ when(about.started) }} on {{ about.host }}</span>
        <span>Runtime</span><span>Node.js {{ about.node }}</span>
      </template>
      <span>NMOS</span>
      <span>IS-04 node and registration, IS-05 connection, IS-13 annotation, BCP-002-01 grouping; IS-12 and IS-08 of an original are passed through</span>
      <span>Licence</span><span>MIT · © 2026 Gemini2350</span>
      <span>Source</span>
      <span><a href="https://github.com/Gemini2350/nmos-federation" target="_blank" rel="noopener">github.com/Gemini2350/nmos-federation</a></span>
      <span>Docker image</span>
      <span><a href="https://hub.docker.com/r/gemini2350/nmos-federation" target="_blank" rel="noopener">gemini2350/nmos-federation</a></span>
      <span>Problems</span>
      <span><a href="https://github.com/Gemini2350/nmos-federation/issues" target="_blank" rel="noopener">Report an issue</a> — with the version and build above</span>
    </div>
  </section>
</template>

<style scoped>
.head .row { align-items: center; }
.tabs { display: flex; gap: 2px; flex-wrap: wrap; margin-bottom: 12px; }
.issues { margin-bottom: 12px; display: flex; flex-direction: column; gap: 4px; }
.issues .state { white-space: normal; }
section.card + section.card { margin-top: 12px; }
.switch { align-items: flex-end; padding: 8px 0; border-bottom: 1px solid var(--line); }
.switch:last-child { border-bottom: 0; }
.switch .tag { align-self: center; min-width: 3.2rem; text-align: center; }
.switch .check, .switch button, .switch small { align-self: center; }
.tag.red { background: var(--bad); }
.tag.blue { background: var(--accent); }
.about { max-width: 46rem; }
.about .title { display: flex; align-items: center; gap: 12px; }
.about p { margin: 12px 0; }
/* Host names and addresses have no spaces to break at. */
.about .kv > * { overflow-wrap: anywhere; }
.about a { color: var(--accent); text-decoration: none; }
.about a:hover { text-decoration: underline; }
.confirm { border: 1px solid var(--bad); border-radius: 10px; padding: 12px 14px; margin-top: 12px; }
/* Fixed layout, or every keystroke reflows the table: with the default auto layout a
   column is sized from its content, so typing a longer name silently moves every field
   in the row — and the name column of the NAT table below with it. */
table.grid { table-layout: fixed; min-width: 860px; }
td input, td select { width: 100%; min-width: 0; }
td input[type='checkbox'] { width: auto; }
td { overflow-wrap: anywhere; vertical-align: middle; }
.end { text-align: right; }
.snat { display: flex; gap: 6px; align-items: center; }
.snat .check { flex: none; white-space: nowrap; }
.snat > input { flex: 1; }
.row > label.check { align-self: flex-end; padding-bottom: 6px; }
.switch > label.check { padding-bottom: 0; }
details { margin-top: 8px; }
summary { cursor: pointer; color: var(--dim); }
.queried { margin: 6px 0 0; padding-left: 18px; color: var(--dim); }
</style>
