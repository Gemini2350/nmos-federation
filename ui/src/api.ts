/** Thin client for the backend. Endpoints: see server/src/api/rest.ts. */
async function req<T>(path: string, init?: RequestInit): Promise<T> {
  // Only declare JSON when there is JSON. A content-type with an empty body is what the
  // server used to reject with 400 for every bodyless POST.
  const res = await fetch(`/api${path}`, {
    ...(init?.body ? { headers: { 'content-type': 'application/json' } } : {}),
    ...init,
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body as T;
}

export interface Fabric2<T> {
  red: T;
  blue: T;
}

export interface Pool {
  base: string;
  pairs: number;
  sourceNat: Fabric2<string> | null;
}

export interface Domain {
  id: string;
  label: string;
  kind: 'internal' | 'external';
  iface: { name: string; address: string };
  firstLeg: 'red' | 'blue';
  switchInterface: Fabric2<string>;
  pool: Pool;
  enabled: boolean;
}

export interface Registry {
  id: string;
  label: string;
  domainId: string;
  mode: 'dnssd' | 'manual';
  /** IP or hostname, for mode=manual. */
  ip?: string;
  /** Port of the registration API. Defaults to 80; nmos-cpp with a single
   *  http_port typically listens on 8010. */
  port?: number;
  tls?: boolean;
  version: 'v1.3' | 'v1.2';
  enabled: boolean;
}

export const DEFAULT_REGISTRY_PORT = 80;

/** Mirrors the backend: the URL is derived, never typed in by hand. */
export function registryUrl(r: Registry): string | null {
  if (r.mode === 'dnssd') return null;
  if (!r.ip) return null;
  const scheme = r.tls ? 'https' : 'http';
  const port = r.port ?? DEFAULT_REGISTRY_PORT;
  const host = r.ip.includes(':') ? `[${r.ip}]` : r.ip;
  const isDefaultPort = (r.tls && port === 443) || (!r.tls && port === 80);
  return isDefaultPort ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

export interface Switch {
  host: string;
  user: string;
  password: string;
  tls: boolean;
  join: 'igmpStatic' | 'pim' | 'none';
}

/** A bridge ("Virtual Device" in the GUI) between two domains, and the NMOS node everything under it belongs to. */
export interface Bridge {
  id: string;
  label: string;
  /** The two domains it joins; the direction belongs to each port. */
  domains: [string, string];
  /** Per domain: the listed ones, or all of that domain when none is listed. */
  registries: string[];
  nat: boolean;
  /** Natural grouping on this bridge's ports; missing = on. */
  grouping?: boolean;
  enabled: boolean;
  nodeId?: string;
  devices?: number;
  detached?: boolean;
  missing?: { domains: string[]; registries: string[] };
}

/** A group of ports on a bridge — one NMOS device under the bridge's node. */
/** Natural grouping (BCP-002-01): "<group>:<role>[:<scope>]". */
export interface GroupHint {
  group: string;
  role: string;
  scope?: string;
}

/** A device copied 1:1 from a registry: what appears on the original is copied too. */
export interface DeviceFollow {
  registryId: string;
  originDeviceId: string;
  originDeviceLabel: string;
  /** On the original but not copied, with the reason. */
  skipped?: { kind: 'sender' | 'receiver'; label: string; reason: string }[];
}

export interface Device {
  id: string;
  label: string;
  bridgeId: string;
  receiverIds: string[];
  follows?: DeviceFollow;
  receivers?: DeviceReceiver[];
  /** Sender copies on this device: no virtual receiver, but ports on it all the same. */
  senderCopies?: SenderCopy[];
  bridge?: Bridge | null;
  detached?: boolean;
  /** The original device's IS-12 / IS-08, passed through because every port is a copy of it. */
  passthrough?: { from: string; domainId: string; apis: string[] } | null;
}

/** A receiver as the device list carries it: a virtual one, or the proxy of an original. */
export type DeviceReceiver = VirtualReceiver & {
  origin?: { label: string; registryId: string } | null;
  offline?: boolean;
  /** Shown as connected to a controller — with or without a channel of ours. */
  connected?: boolean;
  groupHint?: GroupHint | null;
};

export interface SenderCopy {
  id: string;
  name: string;
  originLabel: string;
  registryId: string;
  from: string | null;
  to: string | null;
  state: string | null;
  error: string | null;
  group: string | null;
  role: string | null;
  groupHint: GroupHint | null;
}

export interface VirtualReceiver {
  id: string;
  label: string;
  deviceId: string;
  format: 'video' | 'audio' | 'data';
  enabled: boolean;
  /** Domain it is offered in; its stream flows to the bridge's other domain. */
  side?: string;
  /** Natural group set by the operator (BCP-002-01). */
  group?: string;
  /** Role within it; empty = the original's, or derived from the format. */
  role?: string;
  /** Set on a receiver proxy: the original it drives, and its copy entry. */
  proxyFor?: { registryId: string; receiverId: string; deviceId: string; mirrorId: string };
}

export interface Config {
  port: number;
  nmosPort: number;
  domains: Domain[];
  registries: Registry[];
  nat: { enabled: boolean; driver: 'arista-eapi' | 'mock'; groupIdRange: [number, number]; switches: Fabric2<Switch> };
  bridges: Bridge[];
  devices: Device[];
  receivers: VirtualReceiver[];
}

export interface BrowseSender {
  id: string;
  label: string;
  device_id: string;
  deviceLabel: string;
  nodeId: string | null;
  nodeLabel: string | null;
  manifest_href: string | null;
  transport: string;
  /** Belongs to one of our own nodes — copying a copy is rarely what you want. */
  ours: boolean;
  copied: boolean;
  /** Its device is copied 1:1 into this device of ours. */
  followedBy?: string | null;
  controllable: boolean;
  /** MXL (host-local shared memory): shown, never copyable. */
  mxl?: boolean;
  /** IS-04 subscription: `active: false` = the sender is switched off. */
  subscription?: { receiver_id: string | null; active: boolean };
  flow: { media_type: string; frame_width?: number; frame_height?: number; grain_rate?: { numerator: number; denominator?: number } } | null;
}

export interface BrowseReceiver {
  id: string;
  label: string;
  device_id: string;
  deviceLabel: string;
  nodeId: string | null;
  nodeLabel: string | null;
  format: string;
  transport: string;
  caps?: { media_types?: string[] };
  subscription?: { sender_id: string | null; active: boolean };
  ours: boolean;
  copied: boolean;
  /** Its device is copied 1:1 into this device of ours. */
  followedBy?: string | null;
  /** Advertises an sr-ctrl control, so it can be driven over IS-05. */
  controllable: boolean;
  /** MXL (host-local shared memory): shown, never copyable. */
  mxl?: boolean;
}

export interface Discovered {
  instance: string;
  url: string;
  /** Host as announced in SRV — may be an unresolvable .local name. */
  host: string;
  address: string | null;
  /** Where the address came from; an instance-name guess is shown as such. */
  addressSource: 'a-record' | 'instance-name' | null;
  port: number;
  proto: 'http' | 'https';
  versions: string[];
  priority: number;
  via: 'unicast' | 'mdns';
  serviceType: string;
  domain: string;
}

export interface DiscoveryResult {
  found: Discovered[];
  /** Every name that was queried — what makes a failure diagnosable. */
  tried: string[];
  notes: string[];
  /** Search domains the host has, i.e. what DHCP handed out. */
  searchDomains: string[];
  usedDomain: string | null;
}

export interface Mirror {
  id: string;
  kind: 'sender' | 'receiver';
  deviceId: string;
  registryId: string;
  originId: string;
  originDeviceId: string;
  originLabel: string;
  label?: string;
  enabled: boolean;
  /** The name the copy carries in the registries. */
  name: string;
  /** Set while the original cannot be found in its registry. */
  originMissing?: { since: string; reason: string };
  /** Where it is shared, and where it could be. */
  registries: string[];
  registryChoices: string[];
  proxyReceiverId: string | null;
  /** `from`/`to`: which way this copy's stream runs. */
  device: { id: string; label: string; from: string | null; to: string | null; nat: boolean } | null;
  channel: Channel | null;
}

export interface Channel {
  id: string;
  receiverId: string;
  deviceId: string;
  sourceDomain: string;
  targetDomain: string;
  state: string;
  originSenderId: string | null;
  /** Name of the sender connected to a receiver, as its registry knows it. */
  originSenderLabel?: string | null;
  legs: { fabric: 'red' | 'blue'; group: string; source: string | null; port: number }[];
  allocation: { index: number; groups: Fabric2<string>; sources: Fabric2<string> | null; natGroupId: number } | null;
  senderSdp: string | null;
  publishedIn: string[];
  mirrorId?: string;
  /** For a sender copy: false while the original sender is switched off. */
  originActive?: boolean;
  /** Registries the connected sender was found in — where a proxy's stream comes from. */
  originRegistries?: string[];
  remoteReceiver?: { registryId: string; receiverId: string; connected: boolean; error: string | null };
  error: string | null;
  updatedAt: string;
}

export type RegistryState = 'ok' | 'degraded' | 'down' | 'unknown' | 'disabled';

export interface RegistryStatus {
  id: string;
  label: string;
  domainId: string;
  mode: 'dnssd' | 'manual';
  version: string;
  /** Resolved base URL, null while it has never been resolved. */
  url: string | null;
  reachable: boolean;
  state: RegistryState;
  error: string | null;
  resources: { total: number; node: number; device: number; source: number; flow: number; sender: number; receiver: number };
  heartbeat: { lastOkAt: string | null; ageSeconds: number | null; failures: number };
  /** Context for an otherwise puzzling state, e.g. reachable but nothing registered. */
  note?: string | null;
  /** For a DNS-SD registry: which mechanism produced the address in use. */
  via?: 'unicast' | 'mdns' | null;
}

export interface Status {
  nat: { enabled: boolean; driver: string };
  switches: Record<string, { reachable: boolean; version?: string; error?: string }>;
  registries: RegistryStatus[];
  pools: Record<string, { free: number; total: number; used: number[] }>;
  bridges: {
    id: string;
    label: string;
    nodeId: string;
    domains: [string, string];
    registries: string[];
    nat: boolean;
    enabled: boolean;
    usable: boolean;
    devices: number;
  }[];
  domains: {
    id: string;
    label: string;
    kind: string;
    address: string;
    /** null when no listener could be started for this domain. */
    nodeApiPort: number | null;
    /** Why the node API is not being served, when it is not. */
    nodeApiError: string | null;
    registries: string[];
  }[];
  channels: number;
}

export interface Issue {
  level: 'error' | 'warning';
  message: string;
}

export interface HostInterface {
  name: string;
  address: string;
  cidr: string | null;
  mac: string | null;
  internal: boolean;
}

/** Which build is running — see GET /api/about. */
export interface About {
  version: string;
  commit: string | null;
  built: string | null;
  started: string;
  host: string;
  node: string;
}

export const api = {
  about: () => req<About>('/about'),
  interfaces: () => req<HostInterface[]>('/interfaces'),
  status: () => req<Status>('/status'),
  config: () => req<Config>('/config'),
  saveConfig: (cfg: Config) => req<{ ok: boolean; issues: Issue[] }>('/config', { method: 'PUT', body: JSON.stringify(cfg) }),
  validateConfig: (cfg: Config) => req<{ issues: Issue[] }>('/config/validate', { method: 'POST', body: JSON.stringify(cfg) }),
  bridges: () => req<Bridge[]>('/bridges'),
  createBridge: (b: Partial<Bridge>) => req<Bridge>('/bridges', { method: 'POST', body: JSON.stringify(b) }),
  updateBridge: (id: string, b: Partial<Bridge>) =>
    req<Bridge & { rebuilt?: number; failed?: { receiverId: string; error: string }[] }>(`/bridges/${id}`, {
      method: 'PUT',
      body: JSON.stringify(b),
    }),
  deleteBridge: (id: string) => req<{ ok: boolean; removedDevices: number; removedReceivers: number }>(`/bridges/${id}`, { method: 'DELETE' }),
  devices: () => req<Device[]>('/devices'),
  createDevice: (d: Partial<Device>) => req<Device>('/devices', { method: 'POST', body: JSON.stringify(d) }),
  updateDevice: (id: string, d: Partial<Device>) =>
    req<Device & { rebuilt?: number; failed?: { receiverId: string; error: string }[] }>(`/devices/${id}`, {
      method: 'PUT',
      body: JSON.stringify(d),
    }),
  deleteDevice: (id: string) => req<{ ok: boolean }>(`/devices/${id}`, { method: 'DELETE' }),
  copyDevice: (body: { bridgeId: string; registryId: string; originDeviceId: string }) =>
    req<{ device: Device; senders: number; receivers: number; skipped: NonNullable<DeviceFollow['skipped']>; failed: { label: string; error: string }[] }>('/devices/copy', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  stopFollowing: (id: string) => req<Device>(`/devices/${id}/follow`, { method: 'DELETE' }),
  addReceivers: (deviceId: string, body: { count: number; pattern: string; format: VirtualReceiver['format']; side?: string }) =>
    req<VirtualReceiver[]>(`/devices/${deviceId}/receivers`, { method: 'POST', body: JSON.stringify(body) }),
  setReceiverGroup: (id: string, change: { group?: string; role?: string }) =>
    req<VirtualReceiver>(`/receivers/${id}`, { method: 'PUT', body: JSON.stringify(change) }),
  renameReceiver: (id: string, label: string) =>
    req<VirtualReceiver>(`/receivers/${id}`, { method: 'PUT', body: JSON.stringify({ label }) }),
  deleteReceiver: (id: string) => req<{ ok: boolean }>(`/receivers/${id}`, { method: 'DELETE' }),
  channels: () => req<Channel[]>('/channels'),
  dropChannel: (receiverId: string) => req<{ ok: boolean }>(`/channels/${receiverId}`, { method: 'DELETE' }),
  retryChannel: (receiverId: string) => req<Channel>(`/channels/${receiverId}/retry`, { method: 'POST' }),
  registries: () => req<RegistryStatus[]>('/registries'),
  probeRegistry: (id: string) =>
    req<{ reachable: boolean; url: string | null; error?: string; status?: number }>(`/registries/${id}/probe`, { method: 'POST' }),
  probeSwitch: (fabric: 'red' | 'blue') => req<{ reachable: boolean; version?: string; error?: string }>(`/switch/${fabric}/probe`, { method: 'POST' }),
  reconcile: () => req<{ ok: boolean }>('/reconcile', { method: 'POST' }),
  cleanup: () => req<{ registries: { registry: string; removed: string[] }[] }>('/cleanup', { method: 'POST' }),
  reset: (confirm: boolean) =>
    req<{
      confirmed: boolean;
      wouldRemove?: Record<string, number>;
      wasRemoved?: Record<string, number>;
      removed?: { registry: string; removed: string[] }[];
    }>('/reset', { method: 'POST', body: JSON.stringify({ confirm }) }),
  discover: () => req<DiscoveryResult>('/discovery'),
  refreshDiscovery: () => req<{ ok: boolean }>('/discovery/refresh', { method: 'POST' }),
  browse: (registryId: string) =>
    req<{ paging: { limit: number | null; pages: number; truncated: boolean }; senders: BrowseSender[]; receivers: BrowseReceiver[] }>(
      `/registries/${registryId}/browse`,
    ),
  mirrors: () => req<Mirror[]>('/mirrors'),
  createMirror: (body: {
    kind: 'sender' | 'receiver';
    deviceId: string;
    registryId: string;
    originId: string;
    originDeviceId: string;
    originLabel: string;
    format?: 'video' | 'audio' | 'data';
  }) => req<Mirror>('/mirrors', { method: 'POST', body: JSON.stringify(body) }),
  refreshMirror: (id: string) => req<Channel>(`/mirrors/${id}/refresh`, { method: 'POST' }),
  updateMirror: (id: string, change: { label?: string; registries?: string[]; group?: string; role?: string }) =>
    req<Mirror>(`/mirrors/${id}`, { method: 'PUT', body: JSON.stringify(change) }),
  mirrorWatch: () => req<{ registryId: string; kind: 'sender' | 'receiver'; state: 'connecting' | 'open' | 'retrying'; error: string | null }[]>('/mirrors/watch'),
  deleteMirror: (id: string) => req<{ ok: boolean }>(`/mirrors/${id}`, { method: 'DELETE' }),
  events: () => new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/events`),
};
