import type { Bridge, Channel, Device, DeviceReceiver, Mirror, SenderCopy } from './api';
import { domainName, registryName, registryNames } from './names';

/**
 * A device's ports as one list. Virtual receivers, receiver proxies and sender copies
 * are three things in the configuration, but to an operator they are the inputs and
 * outputs of one device — so every page shows them through this one shape.
 */
export type Tone = 'ok' | 'warn' | 'bad' | 'off';

export interface PortState {
  word: string;
  tone: Tone;
  /** The whole story, for the tooltip and the opened row. */
  detail: string;
}

export interface Port {
  key: string;
  kind: 'rx' | 'tx';
  type: 'virtual' | 'proxy' | 'copy';
  name: string;
  /** Where it came from, in a line. */
  origin: string;
  /** What it is connected to, and a second line about it. */
  link: string;
  linkSub: string;
  direction: string;
  state: PortState;
  channel: Channel | null;
  mirror: Mirror | null;
  receiver: DeviceReceiver | null;
  copy: SenderCopy | null;
}

const other = (b: Bridge | undefined, domainId: string) => (b ? (b.domains[0] === domainId ? b.domains[1] : b.domains[0]) : '');
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Multicast addresses of a running channel, as "239.1.1.1 / 239.1.1.2". */
export function streamOf(c: Channel | null): string {
  if (!c) return '';
  const groups = c.allocation ? c.legs.map((l) => c.allocation!.groups[l.fabric]) : c.legs.map((l) => l.group);
  return groups.join(' / ');
}

function stateOf(kind: 'rx' | 'tx', mirror: Mirror | null, channel: Channel | null, connected: boolean): PortState {
  if (channel?.state === 'active' && channel.originActive === false) {
    return { word: 'Inactive', tone: 'off', detail: 'The original sender is switched off; the copy follows it.' };
  }
  if (mirror?.originMissing) {
    return { word: 'Offline', tone: 'bad', detail: `Original ${mirror.originMissing.reason} (since ${new Date(mirror.originMissing.since).toLocaleString()}).` };
  }
  if (!channel) {
    if (kind === 'tx') return { word: 'Not built', tone: 'warn', detail: 'The copy has no channel yet.' };
    return connected
      ? { word: 'Connected', tone: 'ok', detail: 'Switched at its origin — the proxy shows what its original receives.' }
      : { word: 'Idle', tone: 'off', detail: 'Nothing is connected.' };
  }
  if (channel.state !== 'active') {
    return { word: capital(channel.state), tone: channel.state === 'failed' ? 'bad' : 'warn', detail: channel.error ?? '' };
  }
  if (channel.remoteReceiver && !channel.remoteReceiver.connected) {
    return { word: 'Not connected', tone: 'warn', detail: `The stream runs, but the original receiver did not take it: ${channel.remoteReceiver.error ?? 'no reason given'}` };
  }
  return { word: kind === 'tx' ? 'Running' : 'Connected', tone: 'ok', detail: '' };
}

export function portsOf(device: Device, bridge: Bridge | undefined, mirrors: Map<string, Mirror>, channels: Map<string, Channel>): Port[] {
  const ports: Port[] = [];
  for (const vrx of device.receivers ?? []) {
    const mirror = (vrx.proxyFor && mirrors.get(vrx.proxyFor.mirrorId)) || null;
    const channel = mirror?.channel ?? channels.get(vrx.id) ?? null;
    const side = vrx.side && bridge?.domains.includes(vrx.side) ? vrx.side : (bridge?.domains[0] ?? '');
    const state = stateOf('rx', mirror, channel, !!vrx.connected);
    ports.push({
      key: `rx-${vrx.id}`,
      kind: 'rx',
      type: vrx.proxyFor ? 'proxy' : 'virtual',
      name: vrx.label,
      origin: vrx.origin ? `Proxy of ${vrx.origin.label} · ${registryName(vrx.origin.registryId)}` : `Virtual receiver · ${vrx.format}`,
      link: channel ? (channel.originSenderLabel ?? 'Unknown source') : vrx.connected ? 'Another source' : '',
      linkSub: channel ? (channel.originRegistries?.length ? registryNames(channel.originRegistries) : domainName(channel.sourceDomain)) : vrx.connected ? 'switched at its origin' : '',
      direction: `${domainName(side)} → ${domainName(other(bridge, side))}`,
      state,
      channel,
      mirror,
      receiver: vrx,
      copy: null,
    });
  }
  for (const copy of device.senderCopies ?? []) {
    const mirror = mirrors.get(copy.id) ?? null;
    const channel = mirror?.channel ?? channels.get(`mirror-${copy.id}`) ?? null;
    ports.push({
      key: `tx-${copy.id}`,
      kind: 'tx',
      type: 'copy',
      name: copy.name,
      origin: `Copy of ${copy.originLabel} · ${registryName(copy.registryId)}`,
      link: copy.to ? `Published in ${domainName(copy.to)}` : '',
      linkSub: mirror?.registries.length ? registryNames(mirror.registries) : '',
      direction: copy.from ? `${domainName(copy.from)} → ${domainName(copy.to ?? '')}` : '',
      state: stateOf('tx', mirror, channel, false),
      channel,
      mirror,
      receiver: null,
      copy,
    });
  }
  return ports;
}

export const isProblem = (p: Port) => p.state.tone === 'bad' || p.state.tone === 'warn';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a device tile says: how many ports, and how they are doing. */
export function summaryOf(ports: Port[]): { counts: string; state: string; tone: Tone } {
  const rx = ports.filter((p) => p.kind === 'rx').length;
  const tx = ports.length - rx;
  const counts = [rx ? plural(rx, 'receiver') : '', tx ? plural(tx, 'sender') : ''].filter(Boolean).join(' · ') || 'No ports yet';

  const byWord = new Map<string, number>();
  for (const p of ports.filter(isProblem)) byWord.set(p.state.word, (byWord.get(p.state.word) ?? 0) + 1);
  const active = ports.filter((p) => p.state.tone === 'ok').length;
  const parts = [active ? `${active} active` : '', ...[...byWord].map(([word, n]) => `${n} ${word.toLowerCase()}`)].filter(Boolean);
  const tone: Tone = ports.some((p) => p.state.tone === 'bad') ? 'bad' : ports.some((p) => p.state.tone === 'warn') ? 'warn' : active ? 'ok' : 'off';
  return { counts, state: parts.join(' · ') || (ports.length ? 'Idle' : 'Empty'), tone };
}

/** Where a device's ports come from, in a line for its tile and its header. */
export function sourceOf(device: Device, ports: Port[]): string {
  if (device.follows) return `Follows ${device.follows.originDeviceLabel} in ${registryName(device.follows.registryId)}`;
  const from = new Set(ports.map((p) => p.mirror?.registryId).filter((id): id is string => !!id));
  if (from.size) return `From ${registryNames([...from])}`;
  return ports.length ? 'Virtual receivers' : 'Add ports from a registry';
}
