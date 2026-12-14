import type { AppConfig, DomainConfig } from '../config/schema.js';
import { bridgeOf, domainById, legOrder, otherDomain, registriesOf } from '../config/schema.js';
import { groupHints, grouphintTags, type GroupHint, type Port } from './grouping.js';
import { OriginWatcher, type WatchTarget } from './origin-watch.js';
import { ipToInt } from './pool.js';
import { PASSTHROUGH, type Passthrough } from './passthrough.js';

/** On a sender that is the same stream as others — see Engine.aliasOf. */
export const ALIAS_TAG = 'urn:x-nmos-federation:alias-of';
import { RegistryClient, REGISTER_ORDER, type ResourceType } from '../nmos/registry-client.js';
import { QueryClient } from '../nmos/query-client.js';
import { discoverRegistries, hostSearchDomains } from '../nmos/discovery.js';
import { Is05Client } from '../nmos/is05-client.js';
import {
  MEDIA_TYPES,
  buildDevice,
  buildFlow,
  buildNode,
  buildReceiver,
  buildSender,
  buildSource,
  canonicalUrl,
  essenceFromSdp,
  nmosVersion,
  resolveInterface,
  uuidv5,
  type EssenceParams,
} from '../nmos/resources.js';
import { ANNOTATION_SERVICE, type AnnotationKind } from '../nmos/annotation.js';
import { assignFabrics, essenceCount, parseSdp, rewriteSdp } from '../nmos/sdp.js';
import { programChannel, unprogramChannel, type SwitchDriver } from '../switch/driver.js';
import type { Channel, FederationDevice, VirtualReceiver } from '../types.js';
import type { MirrorEntry } from '../config/schema.js';
import type { Bridge } from '../types.js';
import { createHash } from 'node:crypto';
import { buildChannelPlan } from './channel.js';
import type { PoolManager } from './pools.js';
import { emptyConnection, type ConnectionState, type StateStore } from './state.js';
import { log } from '../util/log.js';

export interface EngineEvent {
  type: 'channel' | 'registry' | 'switch' | 'origin-gone' | 'origin-back' | 'origin-changed' | 'origin-added' | 'devices';
  [key: string]: unknown;
}

export interface EngineDeps {
  /** A provider, not a snapshot: saving settings replaces the config object, and
   *  both engine and node API must see the new one afterwards. */
  config: () => AppConfig;
  state: StateStore;
  pools: PoolManager;
  drivers: Record<string, SwitchDriver>;
}

interface Resource {
  type: ResourceType;
  data: { id: string };
}

/**
 * Orchestrator: owns the registry clients, builds the per-domain resource tree and
 * brings channels up and down.
 *
 * Core idea for everything registry-related: there is exactly one function that
 * establishes a registry's desired state (`syncRegistry`). Initial registration,
 * re-registration after a heartbeat 404, publishing a new sender, unregistering on
 * teardown and reconciliation are all the same code path.
 */
export class Engine {
  readonly registries = new Map<string, RegistryClient>();
  private readonly queries = new Map<string, QueryClient>();
  private readonly is05 = new Map<string, Is05Client>();
  private readonly listeners = new Set<(e: EngineEvent) => void>();
  private reconcileTimer: NodeJS.Timeout | null = null;
  /** Node API port actually bound per domain — may differ from the configured one
   *  when two domains share an IP. The hrefs must reflect that. */
  private readonly domainPorts = new Map<string, number>();
  /** id -> the content hash and the version stamped for it, see stamp(). */
  private readonly versions = new Map<string, { hash: string; version: string }>();
  /** Domains whose node API could not be served, with why. */
  private readonly nodeApiErrors = new Map<string, string>();

  /** Watches the originals of sender copies through the registries' query APIs. */
  private readonly watcher: OriginWatcher;
  /** Sender copies being brought up to date — one at a time per copy. */
  private readonly following = new Map<string, Promise<Channel>>();
  /** Last origin version a follow was started for, so a failing one is not retried on every message. */
  private readonly attempted = new Map<string, string>();

  constructor(private deps: EngineDeps) {
    this.watcher = new OriginWatcher({
      targets: () => this.watchTargets(),
      subscribe: async (registryId, kind) => {
        const query = this.queries.get(registryId);
        if (!query) throw new Error(`registry ${registryId} is not enabled`);
        return query.subscribe(kind === 'sender' ? '/senders' : '/receivers');
      },
      onChange: (target, version) => {
        for (const m of this.cfg.mirrors) {
          if (m.kind !== 'sender' || !m.enabled || m.registryId !== target.registryId || m.originId !== target.originId) continue;
          if (this.attempted.get(m.id) === version) continue;
          this.attempted.set(m.id, version);
          log.info({ mirror: m.id, origin: m.originLabel, version }, 'original changed — updating its copy');
          this.followOrigin(m.id).catch((e) => log.warn({ mirror: m.id, err: String(e) }, 'copy not updated'));
        }
      },
      onGone: (target) => this.emit({ type: 'origin-gone', registryId: target.registryId, originId: target.originId }),
      onModified: (target) => this.emit({ type: 'origin-changed', registryId: target.registryId, originId: target.originId }),
      onReceiverState: (target, sub) =>
        void this.followOriginReceiver(target.registryId, target.originId, sub).catch((e) =>
          log.warn({ origin: target.originId, err: String(e) }, 'proxy did not follow its original receiver'),
        ),
      onBack: (registryId) => this.emit({ type: 'origin-back', registryId }),
      followed: () =>
        this.cfg.devices.flatMap((d) => (d.follows && this.queries.has(d.follows.registryId) ? [{ registryId: d.follows.registryId, deviceId: d.follows.originDeviceId }] : [])),
      onAdded: (registryId) => this.emit({ type: 'origin-added', registryId }),
    });
  }

  /** The originals worth watching: enabled sender copies on enabled registries. */
  /** The originals worth watching: of enabled sender copies and of receiver proxies. */
  private watchTargets(): WatchTarget[] {
    return this.cfg.mirrors
      .filter((m) => m.enabled && this.queries.has(m.registryId))
      .map((m) => ({
        registryId: m.registryId,
        kind: m.kind,
        originId: m.originId,
        ...(m.kind === 'sender' ? { version: this.deps.state.channelFor(Engine.mirrorKey(m.id))?.originVersion } : {}),
        missing: !!m.originMissing,
      }));
  }

  watchStatus() {
    return this.watcher.status();
  }

  private get cfg(): AppConfig {
    return this.deps.config();
  }

  /** For the node API and REST: always the current version. */
  get config(): AppConfig {
    return this.cfg;
  }

  /** Pools depend on the domain configurations and must be rebuilt after a
   *  settings change. */
  setPools(pools: PoolManager): void {
    this.deps.pools = pools;
  }

  setDrivers(drivers: Record<string, SwitchDriver>): void {
    this.deps.drivers = drivers;
  }

  private get seed(): string {
    return this.deps.state.current.seed;
  }

  // -- IDs -----------------------------------------------------------------
  /**
   * One node for the whole installation.
   *
   * There used to be one per domain, because `node.href` has to be reachable from the
   * domain it is published in. That is solved without a second identity: a registry only
   * ever receives resources of its own domain, so the same node is registered in each
   * one carrying *that* domain's address. Same id everywhere, correct address locally,
   * and a single entry in the registry instead of one per domain.
   */
  /** A bridge is a node: one per pair of domains, named by the operator. */
  nodeId(bridgeId: string): string {
    return uuidv5(this.seed, `node:${bridgeId}`);
  }
  /** The bridge a device hangs on, or undefined when it points at nothing. */
  bridgeFor(device: FederationDevice): Bridge | undefined {
    return bridgeOf(this.cfg, device);
  }
  bridgeOfReceiver(vrxId: string): Bridge | undefined {
    const device = this.cfg.devices.find((d) => d.receiverIds.includes(vrxId) || this.receiversOf(d).some((r) => r.id === vrxId));
    return device ? this.bridgeFor(device) : undefined;
  }
  deviceId(devId: string): string {
    return uuidv5(this.seed, `device:${devId}`);
  }
  receiverNmosId(vrxId: string): string {
    return uuidv5(this.seed, `receiver:${vrxId}`);
  }
  senderNmosId(vrxId: string): string {
    return uuidv5(this.seed, `sender:${vrxId}`);
  }
  sourceNmosId(vrxId: string): string {
    return uuidv5(this.seed, `source:${vrxId}`);
  }
  flowNmosId(vrxId: string): string {
    return uuidv5(this.seed, `flow:${vrxId}`);
  }

  setDomainPort(domainId: string, port: number): void {
    this.domainPorts.set(domainId, port);
    // A bind can succeed late (address appeared after start) — the old error is stale.
    this.nodeApiErrors.delete(domainId);
  }

  /** Its listener is closed: hrefs fall back to the default port until it is bound again. */
  clearDomainPort(domainId: string): void {
    this.domainPorts.delete(domainId);
    this.nodeApiErrors.delete(domainId);
  }

  /**
   * A domain whose address is not on this host gets no listener, and until now that was
   * only a line in the log — the registry still held a node whose href answered nothing,
   * which is a deployment that looks configured and quietly does not work.
   */
  markNodeApiUnavailable(domainId: string, reason: string): void {
    this.nodeApiErrors.set(domainId, reason);
  }

  private portOf(domainId: string): number {
    return this.domainPorts.get(domainId) ?? this.cfg.nmosPort;
  }

  // -- Events --------------------------------------------------------------
  /** Ports appeared without anyone asking the GUI to: it should read the devices again. */
  announceDevicesChanged(): void {
    this.emit({ type: 'devices' });
  }
  on(fn: (e: EngineEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(e: EngineEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        /* ein kaputter Listener darf die Engine nicht anhalten */
      }
    }
  }

  // -- Resource tree -------------------------------------------------------
  /**
   * The device's `controls[].href`. Ends in a slash, as the IS-04 examples and other
   * implementations do: a controller appends `single/receivers/…` to it, and without the
   * slash that produced ".../v1.1single/…".
   */
  private controlHref(domain: DomainConfig): string {
    return `${this.connectionBase(domain)}/`;
  }

  private connectionBase(domain: DomainConfig): string {
    // Canonical form — a strict registry rejects a control href that spells out the
    // default port.
    return canonicalUrl('http', domain.iface.address, this.portOf(domain.id), '/x-nmos/connection/v1.1');
  }

  /**
   * The node for a bridge, as seen from one of its two domains.
   *
   * A bridge is the node, so its address depends on which side is asking: the same id is
   * registered in each domain's registries carrying that domain's address, because a
   * registry only ever receives resources of its own domain.
   */
  private nodeResource(bridge: Bridge, domain: DomainConfig) {
    const port = this.portOf(domain.id);
    // The OS interface that actually carries this address, for its real MAC — IS-04
    // requires an EUI-48 in interfaces[].port_id.
    const iface = resolveInterface(domain.iface.address, domain.iface.name);
    const node = Engine.annotated(
      buildNode(
        {
          id: this.nodeId(bridge.id),
          href: canonicalUrl('http', domain.iface.address, port, '/'),
          address: domain.iface.address,
          port,
          interfaceName: domain.iface.name,
          mac: iface.mac,
        },
        bridge.label,
        { refclk: null },
      ),
      bridge,
    );
    // IS-13: controllers rename what this node offers through it (see nmos/annotation.ts).
    node.services = [{ href: this.annotationHref(domain, bridge.id), type: ANNOTATION_SERVICE }];
    return this.stamp(
      node,
      // Keyed by side: one id, two addresses, and a single cache entry would make them
      // overwrite each other's version on every build.
      `node:${bridge.id}:${domain.id}`,
    );
  }

  /**
   * The bridge's Annotation API base. Per node, because several bridges can share one
   * domain's node API and `node/self` has to know which of them it is.
   */
  annotationHref(domain: DomainConfig, bridgeId: string): string {
    return canonicalUrl('http', domain.iface.address, this.portOf(domain.id), `/x-nmos-bridge/${this.nodeId(bridgeId)}/x-nmos/annotation/v1.0/`);
  }

  /**
   * An IS-13 annotation on top of what was built: its description replaces the default
   * (the label), its tags join ours — ours win, a controller cannot overwrite a group
   * hint or an alias this way.
   */
  static annotated<T extends { description: string; tags: Record<string, string[]> }>(
    res: T,
    ann?: { description?: string; tags?: Record<string, string[]> },
  ): T {
    if (!ann || (ann.description === undefined && !ann.tags)) return res;
    return { ...res, description: ann.description ?? res.description, tags: { ...(ann.tags ?? {}), ...res.tags } };
  }

  /**
   * What an IS-13 PATCH on one of our resources changes in the configuration.
   *
   * Only names an operator could also give in the GUI. Resources whose name is derived
   * are refused with the reason — renaming them here would be overwritten on the next
   * rebuild, or would quietly rename something else.
   */
  annotationTarget(
    kind: AnnotationKind,
    nmosId: string,
  ): { type: 'bridge' | 'device' | 'receiver' | 'mirror'; id: string } | { refused: string } | undefined {
    const id = nmosId.toLowerCase();
    if (kind === 'node') {
      const b = this.cfg.bridges.find((x) => this.nodeId(x.id) === id);
      return b && { type: 'bridge', id: b.id };
    }
    if (kind === 'device') {
      const d = this.cfg.devices.find((x) => this.deviceId(x.id) === id);
      if (d) return { type: 'device', id: d.id };
      const arrival = this.cfg.bridges.some((b) => b.domains.some((dom) => this.arrivalsOf(b, dom).some((a) => a.devId === id)));
      return arrival ? { refused: 'this device is named after the registry of the switched sender and follows it' } : undefined;
    }
    if (kind === 'receiver') {
      const r = this.cfg.receivers.find((x) => this.receiverNmosId(x.id) === id);
      return r && { type: 'receiver', id: r.id };
    }
    const m = this.cfg.mirrors.find((x) => x.kind === 'sender' && this.senderNmosId(Engine.mirrorKey(x.id)) === id);
    if (m) return { type: 'mirror', id: m.id };
    const channel = this.activeChannels().find((c) => this.senderNmosId(c.receiverId) === id);
    if (!channel) return undefined;
    if (this.isArrival(channel)) return { refused: 'this sender is named after its source and follows it' };
    const vrx = this.cfg.receivers.find((x) => x.id === channel.receiverId);
    return { refused: `this sender is named after its receiver${vrx ? ` "${vrx.label}"` : ''} — rename that one` };
  }

  /**
   * Gives a resource a version that only changes when its content does.
   *
   * The builders stamp the current time by default, so every rebuild produced a new
   * version and the whole tree was re-POSTed on every reconcile. A registry also rejects
   * a re-POST that carries the same version with different content, so the two have to
   * move together.
   */
  /**
   * `extra` is content the resource does not show but whose change must still give it a
   * new version — a sender's SDP: an updated transport file behind an unchanged
   * manifest_href would otherwise go unnoticed by every controller.
   */
  private stamp<T extends { id: string; version: string }>(res: T, cacheKey = res.id, extra = ''): T {
    const { version: _ignored, ...content } = res;
    const hash = createHash('sha1').update(JSON.stringify(content) + extra).digest('hex');
    const prev = this.versions.get(cacheKey);
    if (prev?.hash === hash) return { ...res, version: prev.version };
    const version = nmosVersion();
    this.versions.set(cacheKey, { hash, version });
    return { ...res, version };
  }

  /**
   * Whether a device still hangs on a bridge whose domains exist. A removal or a rename
   * leaves devices pointing at nothing; they are skipped rather than allowed to throw,
   * or one stale reference takes the whole registration pass — and startup — with it.
   */
  isAttached(device: FederationDevice): boolean {
    const bridge = this.bridgeFor(device);
    if (!bridge) return false;
    const ids = new Set(this.cfg.domains.map((d) => d.id));
    return bridge.domains.every((d) => ids.has(d));
  }

  /** Bridges that are switched on and whose two domains both exist. */
  usableBridges(): Bridge[] {
    const ids = new Set(this.cfg.domains.filter((d) => d.enabled).map((d) => d.id));
    return this.cfg.bridges.filter((b) => b.enabled && b.domains[0] !== b.domains[1] && b.domains.every((d) => ids.has(d)));
  }

  devicesOf(bridge: Bridge): FederationDevice[] {
    return this.cfg.devices.filter((d) => d.bridgeId === bridge.id);
  }

  receiversOf(device: FederationDevice): VirtualReceiver[] {
    return this.cfg.receivers.filter((r) => r.deviceId === device.id);
  }

  /** Domain a virtual receiver is offered in; its stream flows to the bridge's other one. */
  sideOf(vrx: VirtualReceiver, bridge: Bridge): string {
    return vrx.side && bridge.domains.includes(vrx.side) ? vrx.side : bridge.domains[0];
  }

  /**
   * The bridge's registries in one of its domains: the ones listed on the bridge there,
   * or every enabled registry of that domain when the bridge lists none of them.
   */
  registriesOn(bridge: Bridge, domainId: string): string[] {
    const all = registriesOf(this.cfg, domainId).map((r) => r.id);
    const listed = bridge.registries.filter((id) => all.includes(id));
    return listed.length ? listed : all;
  }

  /**
   * Which way a copy runs. `origin` is the domain it was copied from — where the
   * original sender or receiver lives — and `other` the domain the copy appears in: a
   * sender copy is published there, a receiver proxy offered there. Null when the
   * origin registry is in neither of the bridge's domains.
   */
  mirrorDirection(mirror: MirrorEntry): { bridge: Bridge; origin: string; other: string } | null {
    const device = this.cfg.devices.find((d) => d.id === mirror.deviceId);
    const bridge = device ? this.bridgeFor(device) : undefined;
    const origin = this.cfg.registries.find((r) => r.id === mirror.registryId)?.domainId;
    const other = bridge && origin ? otherDomain(bridge, origin) : undefined;
    return bridge && origin && other ? { bridge, origin, other } : null;
  }

  /** Only active channels carry a published sender. */
  private activeChannels(): Channel[] {
    return this.deps.state.current.channels.filter((c) => c.state === 'active');
  }

  private essenceOf(channel: Channel): EssenceParams | null {
    if (!channel.originSdp) return null;
    try {
      return essenceFromSdp(channel.originSdp);
    } catch (e) {
      log.warn({ channel: channel.id, err: String(e) }, 'cannot derive essence');
      return null;
    }
  }

  /** The original's caps for a copy, when read — published on the copy unchanged. */
  private originCapsOf(mirrorId: string | undefined): Record<string, unknown> | undefined {
    const caps = mirrorId ? this.cfg.mirrors.find((m) => m.id === mirrorId)?.originCaps : undefined;
    return caps ?? undefined;
  }

  /** The copy's original cannot be found in its registry — see federation/rebind.ts. */
  private originOffline(mirrorId: string | undefined): boolean {
    return !!mirrorId && !!this.cfg.mirrors.find((m) => m.id === mirrorId)?.originMissing;
  }

  /**
   * Natural group per port of a device (BCP-002-01): its virtual receivers, proxies
   * included, and its sender copies. Keyed like channels — a receiver's id, or
   * `mirror-<id>` for a sender copy — so the sender a channel publishes carries the same
   * group as the port it came from.
   */
  groupHintsOf(device: FederationDevice): Map<string, GroupHint> {
    // A device copied 1:1 is its original on the other side: that original's ports keep its hints.
    const origin = (m: MirrorEntry) => ({
      hint: m.originGroupHint,
      deviceId: m.originDeviceId,
      deviceLabel: m.originDeviceLabel,
      ...(device.follows?.registryId === m.registryId && device.follows.originDeviceId === m.originDeviceId ? { kept: true } : {}),
    });
    const ports: Port[] = this.receiversOf(device).map((vrx) => {
      const mirror = vrx.proxyFor && this.cfg.mirrors.find((m) => m.id === vrx.proxyFor!.mirrorId);
      return {
        key: vrx.id,
        format: vrx.format,
        label: vrx.label,
        group: vrx.group,
        role: vrx.role,
        ...(mirror ? { origin: origin(mirror) } : {}),
      };
    });
    for (const m of this.cfg.mirrors.filter((x) => x.kind === 'sender' && x.deviceId === device.id)) {
      const key = Engine.mirrorKey(m.id);
      const channel = this.deps.state.channelFor(key);
      const essence = channel ? this.essenceOf(channel) : null;
      const format = essence?.format.endsWith(':audio') ? 'audio' : essence?.format.endsWith(':data') ? 'data' : 'video';
      ports.push({
        key,
        format,
        label: m.label || m.originLabel,
        group: m.group,
        role: m.role,
        origin: origin(m),
      });
    }
    // Ports nobody grouped share the group of their node, named like it.
    return groupHints(ports, this.bridgeFor(device)?.label);
  }

  /**
   * The original device a federation device mirrors, when it mirrors exactly one:
   * every port a copy (proxy or sender copy) of the same original device, from the same
   * registry, and that device offering IS-12 or IS-08. Its controls are then passed
   * through on our device in the domain the copies appear in, see passthrough.ts.
   * A free virtual receiver among the ports breaks the condition — its status is not
   * the original's to report.
   */
  passthroughOf(device: FederationDevice): Passthrough | null {
    const vrxs = this.receiversOf(device);
    const senderCopies = this.cfg.mirrors.filter((m) => m.kind === 'sender' && m.deviceId === device.id);
    if (vrxs.some((v) => !v.proxyFor)) return null;
    const proxies = vrxs.map((v) => ({ vrx: v, mirror: this.cfg.mirrors.find((m) => m.id === v.proxyFor!.mirrorId) }));
    if (proxies.some((p) => !p.mirror)) return null;
    const copies = [...proxies.map((p) => p.mirror!), ...senderCopies];
    const first = copies[0];
    if (!first) return null;
    if (copies.some((m) => m.originDeviceId !== first.originDeviceId || m.registryId !== first.registryId)) return null;
    const controls = copies.map((m) => m.originControls ?? []).find((c) => c.length) ?? [];
    const dir = this.mirrorDirection(first);
    if (!controls.length || !dir) return null;

    const toOurs = new Map<string, string>([[first.originDeviceId.toLowerCase(), this.deviceId(device.id)]]);
    for (const { vrx, mirror } of proxies) toOurs.set(mirror!.originId.toLowerCase(), this.receiverNmosId(vrx.id));
    for (const m of senderCopies) {
      const key = Engine.mirrorKey(m.id);
      toOurs.set(m.originId.toLowerCase(), this.senderNmosId(key));
      if (m.originSourceId) toOurs.set(m.originSourceId.toLowerCase(), this.sourceNmosId(key));
    }
    return {
      domainId: dir.other,
      originDeviceId: first.originDeviceId,
      originDeviceLabel: first.originDeviceLabel ?? null,
      controls,
      toOurs,
      toOrigin: new Map([...toOurs].map(([a, b]) => [b.toLowerCase(), a])),
    };
  }

  /** Our device by its NMOS id, with what it passes through — for the node API's proxy. */
  passthroughByNmosId(nmosDeviceId: string, domainId: string): Passthrough | null {
    const device = this.cfg.devices.find((d) => this.deviceId(d.id) === nmosDeviceId);
    const pt = device ? this.passthroughOf(device) : null;
    return pt && pt.domainId === domainId ? pt : null;
  }

  /** Where a passed-through control is reached on our side: the node API's proxy. */
  private passthroughHref(domain: DomainConfig, devId: string, type: string): string {
    const kind = PASSTHROUGH[type]!.kind;
    const path = `/x-nmos-proxy/${devId}/${kind}${kind === 'cm' ? '/' : ''}`;
    return canonicalUrl(kind === 'ncp' ? 'ws' : 'http', domain.iface.address, this.portOf(domain.id), path);
  }

  /** Every resource of a domain — exactly what the node API serves there. */
  domainResources(domainId: string) {
    const domain = domainById(this.cfg, domainId);
    const nodes: ReturnType<typeof buildNode>[] = [];
    const devices: ReturnType<typeof buildDevice>[] = [];
    const receivers: ReturnType<typeof buildReceiver>[] = [];
    const senders: ReturnType<typeof buildSender>[] = [];
    const sources: ReturnType<typeof buildSource>[] = [];
    const flows: ReturnType<typeof buildFlow>[] = [];
    const active = this.activeChannels();

    /** Source, flow and sender of one channel, under the device given. */
    const publish = (
      channel: Channel,
      devId: string,
      label: string,
      groupTags: Record<string, string[]>,
      ann?: { description?: string; tags?: Record<string, string[]> },
    ): boolean => {
      const essence = this.essenceOf(channel);
      if (!essence) return false;
      const alias = this.aliasOf(channel);
      const tags = alias.length ? { ...groupTags, [ALIAS_TAG]: alias } : groupTags;
      const key = channel.receiverId;
      const sourceId = this.sourceNmosId(key);
      const flowId = this.flowNmosId(key);
      const senderId = this.senderNmosId(key);
      sources.push(this.stamp(buildSource(sourceId, devId, label, essence)));
      flows.push(this.stamp(buildFlow(flowId, sourceId, devId, label, essence)));
      senders.push(
        this.stamp(
          Engine.annotated(
            buildSender(
              senderId,
              flowId,
              devId,
              label,
              `${this.connectionBase(domain)}/single/senders/${senderId}/transportfile`,
              [domain.iface.name],
              essence,
              tags,
              Engine.senderActive(channel),
              this.originCapsOf(channel.mirrorId) ?? {},
            ),
            ann,
          ),
          senderId,
          channel.senderSdp ?? '',
        ),
      );
      return true;
    };

    for (const bridge of this.usableBridges()) {
      if (!bridge.domains.includes(domainId)) continue;

      nodes.push(this.nodeResource(bridge, domain));

      for (const device of this.devicesOf(bridge)) {
        const devId = this.deviceId(device.id);
        // A receiver lives in the domain it is offered in, the sender its stream becomes
        // in the other one. The same device appears in both, carrying whatever exists
        // there — receivers of one direction next to senders of the other.
        // A copy whose original is offline is offline too: not published, and not listed
        // on its device. Its channel and addresses stay, so it returns unchanged.
        const vrxList = this.receiversOf(device).filter((v) => this.sideOf(v, bridge) === domainId && !this.originOffline(v.proxyFor?.mirrorId));
        // Off: no hints at all, the stored groups simply wait.
        const hints = bridge.grouping === false ? new Map<string, GroupHint>() : this.groupHintsOf(device);
        {
          for (const vrx of vrxList) {
            const conn = this.deps.state.connection(vrx.id).active;
            const caps = MEDIA_TYPES[vrx.format];
            receivers.push(
              this.stamp(
                Engine.annotated(
                  buildReceiver(
                    this.receiverNmosId(vrx.id),
                    devId,
                    vrx.label,
                    caps.format,
                    caps.mediaTypes,
                    [domain.iface.name],
                    { sender_id: conn.sender_id, active: conn.master_enable },
                    grouphintTags(hints.get(vrx.id)),
                    // A proxy takes what its original can take — its caps, constraint sets
                    // included, so a controller checks a connection against the real thing.
                    this.originCapsOf(vrx.proxyFor?.mirrorId),
                  ),
                  vrx,
                ),
              ),
            );
          }
        }

        // Arrivals through proxies live in their studio's device, below.
        const mine = active.filter(
          (c) => c.deviceId === device.id && c.targetDomain === domainId && !this.originOffline(c.mirrorId) && !this.cfg.receivers.find((r) => r.id === c.receiverId)?.proxyFor,
        );
        for (const channel of mine) {
          const vrxId = channel.receiverId;
          const label =
            this.cfg.receivers.find((r) => r.id === vrxId)?.label ??
            this.mirrorOf(vrxId)?.label ??
            this.mirrorOf(vrxId)?.originLabel ??
            this.essenceOf(channel)?.label ??
            vrxId;
          publish(channel, devId, label, grouphintTags(hints.get(vrxId)), this.mirrorOf(vrxId));
        }

        const pt = this.passthroughOf(device);
        const passed = pt && pt.domainId === domainId ? pt.controls.map((c) => ({ type: c.type, href: this.passthroughHref(domain, devId, c.type) })) : [];
        devices.push(
          this.stamp(
            Engine.annotated(
              buildDevice(
                devId,
                this.nodeId(bridge.id),
                device.label,
                this.controlHref(domain),
                mine.map((c) => this.senderNmosId(c.receiverId)),
                vrxList.map((v) => this.receiverNmosId(v.id)),
                passed,
              ),
              device,
            ),
            `device:${domainId}:${devId}`,
          ),
        );
      }

      // One device per studio for what arrives through proxies, each sender named after
      // its feeding sender.
      const byWho = new Map<string, { who: string; devId: string; channels: Channel[] }>();
      for (const a of this.arrivalsOf(bridge, domainId)) {
        const group = byWho.get(a.devId) ?? { who: a.who, devId: a.devId, channels: [] };
        group.channels.push(a.channel);
        byWho.set(a.devId, group);
      }
      for (const { who, devId, channels } of byWho.values()) {
        const published = channels.filter((c) => publish(c, devId, c.originSenderLabel || 'unknown source', {}));
        devices.push(
          this.stamp(
            buildDevice(devId, this.nodeId(bridge.id), who, this.controlHref(domain), published.map((c) => this.senderNmosId(c.receiverId)), []),
            `device:${domainId}:${devId}`,
          ),
        );
      }
    }

    return { nodes, devices, receivers, senders, sources, flows };
  }

  /**
   * Where a copy is shared, and what it could be shared in: registries of the domain
   * the copy appears in. Registries that were chosen and have since been disabled drop
   * out; if none is left, the default applies rather than the copy silently vanishing
   * from every registry.
   */
  mirrorRegistries(mirror: MirrorEntry): { chosen: string[]; choices: string[] } {
    const dir = this.mirrorDirection(mirror);
    if (!dir) return { chosen: [], choices: [] };
    const choices = registriesOf(this.cfg, dir.other).map((r) => r.id);
    const picked = (mirror.registries ?? []).filter((id) => choices.includes(id));
    return { chosen: picked.length ? picked : this.registriesOn(dir.bridge, dir.other), choices };
  }

  /** Registries a channel's sender is published in: the copy's choice, else the bridge's. */
  private publishTargets(key: string, bridge: Bridge, targetDomain: string): string[] {
    const mirror = this.mirrorOf(key);
    return mirror ? this.mirrorRegistries(mirror).chosen : this.registriesOn(bridge, targetDomain);
  }

  /**
   * After a copy's name or registries changed: republish where it now belongs. The
   * registry clients are kept, not rebuilt — their bookkeeping is what lets a registry
   * that was deselected have the copy removed again.
   */
  async applyMirrorChange(mirrorId: string): Promise<void> {
    const channel = this.deps.state.channelFor(Engine.mirrorKey(mirrorId));
    const mirror = this.cfg.mirrors.find((m) => m.id === mirrorId);
    const device = mirror && this.cfg.devices.find((d) => d.id === mirror.deviceId);
    const bridge = device ? this.bridgeFor(device) : undefined;
    if (channel && bridge && channel.state === 'active') {
      channel.publishedIn = this.publishTargets(channel.receiverId, bridge, channel.targetDomain);
      channel.updatedAt = new Date().toISOString();
      this.deps.state.upsertChannel(channel);
      await this.deps.state.save();
    }
    await this.syncRegistries();
  }

  /**
   * Desired state per registry. Node and devices go to every registry that holds
   * anything of ours; senders only to their device's target registries, or to the ones
   * a sender copy was given; receiver proxies only to the ones they were given.
   */
  registrationPlan(): Map<string, Resource[]> {
    const plan = new Map<string, Resource[]>();
    const add = (registryId: string, res: Resource) => {
      const list = plan.get(registryId) ?? [];
      if (!list.some((r) => r.type === res.type && r.data.id === res.data.id)) list.push(res);
      plan.set(registryId, list);
    };

    for (const bridge of this.usableBridges()) {
      const nodeId = this.nodeId(bridge.id);
      const devices = this.devicesOf(bridge);

      // Both domains alike: each holds the receivers offered there and the senders that
      // streams from the other side became. Every registry of the domain is considered,
      // not just the bridge's: a copy may be shared in one the bridge does not list, and
      // such a registry gets the node and only the devices that have something there.
      for (const domainId of bridge.domains) {
        const res = this.domainResources(domainId);
        const self = res.nodes.find((n) => n.id === nodeId);
        const bridgeWide = this.registriesOn(bridge, domainId);

        for (const registryId of registriesOf(this.cfg, domainId).map((r) => r.id)) {
          const wide = bridgeWide.includes(registryId);
          const held = devices.map((device) => ({
            device,
            receivers: this.receiversOf(device).filter((vrx) => {
              if (this.sideOf(vrx, bridge) !== domainId) return false;
              const mirror = vrx.proxyFor && this.cfg.mirrors.find((m) => m.id === vrx.proxyFor!.mirrorId);
              return mirror ? this.mirrorRegistries(mirror).chosen.includes(registryId) : wide;
            }),
            channels: this.activeChannels().filter(
              (c) =>
                c.deviceId === device.id &&
                c.targetDomain === domainId &&
                !this.cfg.receivers.find((r) => r.id === c.receiverId)?.proxyFor && // arrivals: below
                this.publishTargets(c.receiverId, bridge, domainId).includes(registryId),
            ),
          }));
          const arrivals = this.arrivalsOf(bridge, domainId).filter((a) => this.publishTargets(a.channel.receiverId, bridge, domainId).includes(registryId));
          if (!wide && !arrivals.length && !held.some((h) => h.receivers.length || h.channels.length)) continue;

          if (self) add(registryId, { type: 'node', data: self });
          for (const { device, receivers, channels } of held) {
            if (!wide && !receivers.length && !channels.length) continue;
            const devId = this.deviceId(device.id);
            const dev = res.devices.find((d) => d.id === devId);
            if (dev) add(registryId, { type: 'device', data: dev });
            for (const vrx of receivers) {
              const rx = res.receivers.find((r) => r.id === this.receiverNmosId(vrx.id));
              if (rx) add(registryId, { type: 'receiver', data: rx });
            }
            for (const channel of channels) {
              const vrxId = channel.receiverId;
              const src = res.sources.find((x) => x.id === this.sourceNmosId(vrxId));
              const flow = res.flows.find((f) => f.id === this.flowNmosId(vrxId));
              const sender = res.senders.find((x) => x.id === this.senderNmosId(vrxId));
              if (src) add(registryId, { type: 'source', data: src });
              if (flow) add(registryId, { type: 'flow', data: flow });
              if (sender) add(registryId, { type: 'sender', data: sender });
            }
          }
          // What arrives through proxies: each studio's device, then its streams.
          for (const { channel, devId } of arrivals) {
            const dev = res.devices.find((d) => d.id === devId);
            if (dev) add(registryId, { type: 'device', data: dev });
            const key = channel.receiverId;
            const src = res.sources.find((x) => x.id === this.sourceNmosId(key));
            const flow = res.flows.find((f) => f.id === this.flowNmosId(key));
            const sender = res.senders.find((x) => x.id === this.senderNmosId(key));
            if (src) add(registryId, { type: 'source', data: src });
            if (flow) add(registryId, { type: 'flow', data: flow });
            if (sender) add(registryId, { type: 'sender', data: sender });
          }
        }
      }
    }
    return plan;
  }

  /** Establishes a registry's desired state. Errors are reported, not thrown. */
  async syncRegistry(client: RegistryClient): Promise<void> {
    const desired = this.registrationPlan().get(client.id) ?? [];
    const desiredKeys = new Set(desired.map((r) => `${r.type}:${r.data.id}`));

    // First remove what should no longer be there — children before parents, and
    // the sender first: nobody should connect to a stream we are about to tear down.
    for (const type of [...REGISTER_ORDER].reverse()) {
      for (const key of [...client.registered.keys()]) {
        const [t, id] = key.split(':') as [ResourceType, string];
        if (t === type && !desiredKeys.has(key)) {
          await client.unregister(t, id).catch((e) => log.warn({ registry: client.id, key, err: String(e) }, 'unregister failed'));
        }
      }
    }

    // Then create/update, parents before children.
    for (const type of REGISTER_ORDER) {
      for (const res of desired.filter((r) => r.type === type)) {
        try {
          await client.register(res.type, res.data);
        } catch (e) {
          log.warn({ registry: client.id, type: res.type, id: res.data.id, err: String(e) }, 'register failed');
        }
      }
    }
    this.emit({ type: 'registry', registry: client.id, status: client.status() });
  }

  /**
   * Removes resources that are still in a registry but no longer wanted.
   *
   * `RegistryClient.registered` is in-memory only, so after a restart the software has
   * no record of what it previously put into a registry and `syncRegistry` cannot
   * unregister it — which is why resources from an earlier run used to stay there
   * forever. This finds them the only way that works across a restart: ask the query
   * API for everything belonging to one of our nodes, and delete whatever the current
   * plan does not contain.
   *
   * Only resources under OUR node ids are ever touched. Those ids are derived from the
   * persisted seed, so they survive a restart; if the state file itself is deleted the
   * old ids are unknowable here and the registry's own garbage collection takes care of
   * them once the heartbeat stops.
   */
  async cleanupOrphans(registryIds?: string[]): Promise<{ registry: string; removed: string[] }[]> {
    const ourNodes = new Set(this.cfg.bridges.map((b) => this.nodeId(b.id)));
    const plan = this.registrationPlan();
    const results: { registry: string; removed: string[] }[] = [];

    for (const id of registryIds ?? [...this.registries.keys()]) {
      const client = this.registries.get(id);
      const query = this.queries.get(id);
      if (!client || !query) continue;
      const desired = new Set((plan.get(id) ?? []).map((r) => `${r.type}:${r.data.id}`));
      const removed: string[] = [];

      // Scanning is the expensive half — six collections, each paginated — and the
      // collections are independent, so they are fetched at once. Deleting still happens
      // children before parents, so a registry never sees a dangling reference.
      const scans = await Promise.all(
        REGISTER_ORDER.map(async (type) => {
          try {
            return [type, (await query.getAll<{ id: string; node_id?: string }>(`${type}s`)).items] as const;
          } catch (e) {
            log.debug({ registry: id, type, err: String(e) }, 'orphan scan skipped');
            return [type, [] as { id: string; node_id?: string }[]] as const;
          }
        }),
      );
      const byType = new Map(scans);

      for (const type of [...REGISTER_ORDER].reverse()) {
        for (const item of byType.get(type) ?? []) {
          const mine = type === 'node' ? ourNodes.has(item.id) : !!item.node_id && ourNodes.has(item.node_id);
          if (!mine) continue; // someone else's resource — hands off
          const key = `${type}:${item.id}`;
          if (desired.has(key)) continue;
          await client.unregister(type, item.id).catch((e) => log.warn({ registry: id, key, err: String(e) }, 'orphan removal failed'));
          removed.push(key);
        }
      }
      if (removed.length) log.info({ registry: id, removed }, 'removed resources left over from an earlier run');
      results.push({ registry: id, removed });
    }
    return results;
  }

  /**
   * Removes everything we have in every registry, node included.
   *
   * Needed before the state is wiped: the node ids derive from the persisted seed, so a
   * new seed makes the old node unrecognisable — not ours any more, not cleanable, and
   * left in the registry until its heartbeat lapses. Unregistering has to happen while
   * the ids are still known.
   */
  async unregisterEverything(): Promise<number> {
    let removed = 0;
    for (const client of this.registries.values()) {
      for (const type of [...REGISTER_ORDER].reverse()) {
        for (const key of [...client.registered.keys()]) {
          const [t, id] = key.split(':') as [ResourceType, string];
          if (t !== type) continue;
          await client.unregister(t, id).catch((e) => log.warn({ key, err: String(e) }, 'unregister failed'));
          removed++;
        }
      }
    }
    if (removed) log.info({ removed }, 'unregistered everything');
    return removed;
  }

  /**
   * Probes every registry that holds nothing of ours.
   *
   * A bridge is the node, so a registry whose domain no bridge uses has nothing to
   * register and nothing to heartbeat — and was therefore never contacted at all. Its
   * status sat on "not contacted yet" forever, which says nothing about whether the
   * address is right. A read-only probe answers that.
   */
  async probeIdleRegistries(): Promise<void> {
    await Promise.all(
      [...this.registries.values()]
        .filter((c) => c.registered.size === 0)
        .map((c) => c.probe().catch(() => undefined)),
    );
  }

  /**
   * Registries are independent of each other, so they are synced in parallel — an
   * IS-05 PATCH waits for this, and one registry after the other made a switch with
   * three target registries take three times as long. Order only matters within one
   * registry, which syncRegistry keeps.
   */
  async syncRegistries(registryIds?: string[]): Promise<void> {
    const ids = [...new Set(registryIds ?? this.registries.keys())];
    await Promise.all(
      ids.map((id) => {
        const client = this.registries.get(id);
        return client ? this.syncRegistry(client) : undefined;
      }),
    );
  }

  /**
   * Every registry a channel touches: its sender's target registries, and the source
   * domain's, where the virtual receiver lives. The receiver's `subscription` changes
   * with every activation — leaving those registries to the 30 s reconcile meant a
   * controller reading the connection from the registry saw it up to 30 s late.
   */
  private channelRegistryIds(channel: Pick<Channel, 'publishedIn' | 'sourceDomain'>): string[] {
    return [...channel.publishedIn, ...registriesOf(this.cfg, channel.sourceDomain).map((r) => r.id)];
  }

  // -- Lifecycle -----------------------------------------------------------
  /**
   * Brings the clients in line with the configured registries, keeping every client
   * whose registry settings did not change.
   *
   * Keeping them is what makes removals work. A client's `registered` map is the only
   * record of what this run put into its registry; rebuilding every client on every
   * settings save threw it away, so a receiver deleted in the GUI was never unregistered
   * and stayed in the registry — heartbeated by its node — until the next restart's
   * orphan cleanup. A client whose registry did change starts fresh; what its old
   * registry held is left to the cleanup and the registry's own expiry, as before.
   */
  private buildRegistryClients(): void {
    const wanted = new Map(this.cfg.registries.filter((r) => r.enabled).map((r) => [r.id, r]));
    for (const [id, client] of this.registries) {
      const reg = wanted.get(id);
      if (reg && JSON.stringify(reg) === JSON.stringify(client.cfg)) continue;
      client.stopHeartbeat();
      this.registries.delete(id);
      this.queries.delete(id);
      this.is05.delete(id);
    }
    for (const reg of wanted.values()) {
      if (this.registries.has(reg.id)) continue;
      const client = new RegistryClient(structuredClone(reg), (c) => {
        this.syncRegistry(c).catch(() => {});
      });
      this.registries.set(reg.id, client);
      // The query client borrows the registry client's resolver, so a DNS-SD registry
      // can be browsed at the address discovery found for it.
      const query = new QueryClient(reg, () => client.resolve());
      this.queries.set(reg.id, query);
      this.is05.set(reg.id, new Is05Client(query));
    }
  }

  /** Query API of a registry — for browsing existing resources. */
  queryClient(registryId: string): QueryClient | null {
    return this.queries.get(registryId) ?? null;
  }

  /** Our key for a sender copy's channel; receiver proxies key on their vRX id. */
  static mirrorKey(mirrorId: string): string {
    return `mirror-${mirrorId}`;
  }

  mirrorOf(key: string): MirrorEntry | undefined {
    return this.cfg.mirrors.find((m) => Engine.mirrorKey(m.id) === key);
  }

  /**
   * After a settings change: rebuild the clients and establish the desired state.
   *
   * `cleanup` is off by default and deliberately so. Scanning every collection of every
   * registry costs seconds against a registry that caps pages, and a settings save is
   * the most frequent operation there is — it used to make saving take eight seconds.
   * Removing something is what can orphan a resource, so those paths ask for it.
   */
  async restartRegistries(cleanup = false): Promise<void> {
    this.buildRegistryClients();
    await this.syncRegistries();
    await this.probeIdleRegistries();
    if (cleanup) await this.cleanupOrphans().catch((e) => log.warn({ err: String(e) }, 'orphan cleanup failed'));
    for (const client of this.registries.values()) {
      client.startHeartbeat();
    }
    this.watcher.sync();
  }

  async start(): Promise<void> {
    this.buildRegistryClients();

    // Restore pool reservations from the state before anything new arrives.
    for (const channel of this.deps.state.current.channels) {
      if (channel.allocation) {
        try {
          this.deps.pools.reserve(channel.allocation);
        } catch (e) {
          log.error({ channel: channel.id, err: String(e) }, 'pool recovery failed');
          channel.state = 'failed';
          channel.error = `pool recovery: ${(e as Error).message}`;
        }
      }
    }

    await this.syncRegistries();
    await this.probeIdleRegistries();
    // Anything a previous run left behind is only findable through the query API.
    await this.cleanupOrphans().catch((e) => log.warn({ err: String(e) }, 'orphan cleanup failed'));
    for (const client of this.registries.values()) {
      client.startHeartbeat();
    }
    this.reconcileTimer = setInterval(() => void this.reconcile(), 30_000);
    this.reconcileTimer.unref?.();
    this.watcher.sync();
    void this.fillArrivalLabels();
  }

  /** Proxies connected before their feeding sender's name was recorded get it once. */
  private async fillArrivalLabels(): Promise<void> {
    const pending = this.activeChannels().filter(
      (c) => c.originRegistries === undefined && c.originSenderId && this.cfg.receivers.find((r) => r.id === c.receiverId)?.proxyFor,
    );
    if (!pending.length) return;
    for (const c of pending) {
      const origin = await this.senderOriginIn(c.sourceDomain, c.originSenderId!);
      c.originSenderLabel = origin.label;
      c.originRegistries = origin.registries;
      this.deps.state.upsertChannel(c);
    }
    await this.deps.state.save();
    await this.syncRegistries([...new Set(pending.flatMap((c) => c.publishedIn))]);
  }

  async stop(): Promise<void> {
    this.watcher.stop();
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    for (const client of this.registries.values()) client.stopHeartbeat();
  }

  /**
   * IS-05 activation of a virtual receiver — the trigger for the whole chain.
   */
  async activate(vrxId: string, conn: ConnectionState): Promise<Channel> {
    const vrx = this.cfg.receivers.find((r) => r.id === vrxId);
    if (!vrx) throw new Error(`unknown virtual receiver ${vrxId}`);
    const device = this.cfg.devices.find((d) => d.id === vrx.deviceId);
    if (!device) throw new Error(`receiver ${vrxId} is not attached to a device`);
    const bridge = this.bridgeFor(device);
    if (!bridge || !this.isAttached(device)) {
      throw new Error(`device "${device.label}" is not on a usable bridge`);
    }
    const sdp = conn.transport_file.data;
    if (!sdp) throw new Error('activation without a transport_file');
    const from = this.sideOf(vrx, bridge);
    // A proxy's sender appears next to the real receiver, so it is named after what
    // feeds it; look the connected sender up — briefly, an activation must not wait.
    const origin = vrx.proxyFor && conn.sender_id ? await this.senderOriginIn(from, conn.sender_id) : null;
    return this.runChannel({
      key: vrxId,
      device,
      bridge,
      from,
      to: otherDomain(bridge, from)!,
      sdp,
      originSenderId: conn.sender_id,
      ...(origin ? { originSenderLabel: origin.label, originRegistries: origin.registries } : {}),
      ...(vrx.proxyFor ? { proxy: vrx.proxyFor } : {}),
    });
  }

  /**
   * Streams arriving through a connected proxy — published next to the real receiver
   * the proxy drives. They are grouped by where they come from, not under the proxy's
   * device: one device per registry the switched sender is registered in ("Studio1"),
   * each sender named after the switched sender ("SDI 1", "SDI 2"). Under the proxy's
   * device they read as if the receivers had turned up as senders in their own
   * registry; and the destination is what a crosspoint shows anyway.
   */
  private arrivalsOf(bridge: Bridge, domainId: string): { channel: Channel; who: string; devId: string }[] {
    const deviceIds = new Set(this.devicesOf(bridge).map((d) => d.id));
    return this.activeChannels()
      .filter((c) => deviceIds.has(c.deviceId) && c.targetDomain === domainId && this.isArrival(c))
      .map((channel) => {
        const who = this.arrivalOrigin(channel);
        return { channel, who, devId: uuidv5(this.seed, `arrival:${bridge.id}:${who.toLowerCase()}`) };
      });
  }

  private isArrival(channel: Channel): boolean {
    const vrx = this.cfg.receivers.find((r) => r.id === channel.receiverId);
    return !!vrx?.proxyFor && !this.originOffline(vrx.proxyFor.mirrorId);
  }

  /**
   * The registry the switched sender comes from. Found in exactly one: that one. In
   * several (a copy is registered in every studio): the one the proxy is offered in, if
   * that narrows it to one. Otherwise — or for a sender found nowhere — the domain.
   */
  private arrivalOrigin(channel: Channel): string {
    const regs = channel.originRegistries ?? [];
    let pick = regs.length === 1 ? regs[0] : undefined;
    if (!pick && regs.length > 1) {
      const vrx = this.cfg.receivers.find((r) => r.id === channel.receiverId);
      const mirror = vrx?.proxyFor && this.cfg.mirrors.find((m) => m.id === vrx.proxyFor!.mirrorId);
      const offered = mirror ? this.mirrorRegistries(mirror).chosen : [];
      const both = regs.filter((r) => offered.includes(r));
      if (both.length === 1) pick = both[0];
    }
    return (
      (pick && this.cfg.registries.find((r) => r.id === pick)?.label) ||
      this.cfg.domains.find((d) => d.id === channel.sourceDomain)?.label ||
      channel.sourceDomain
    );
  }

  /** The connected sender's label and the registries of a domain holding it — 1 s at most. */
  private async senderOriginIn(domainId: string, senderId: string): Promise<{ label: string | null; registries: string[] }> {
    const lookups = registriesOf(this.cfg, domainId).map(async (r) => {
      const q = this.queries.get(r.id);
      if (!q) return null;
      const s = await q.sender(senderId).catch(() => null);
      return s?.id === senderId ? { registryId: r.id, label: s.label || null } : null;
    });
    const timeout = new Promise<null[]>((r) => setTimeout(() => r([]), 1000).unref?.());
    const found = ((await Promise.race([Promise.all(lookups), timeout])) as ({ registryId: string; label: string | null } | null)[]).filter(
      (x): x is { registryId: string; label: string | null } => !!x,
    );
    return { label: found.find((f) => f.label)?.label ?? null, registries: found.map((f) => f.registryId) };
  }

  /**
   * The senders a published sender is the same stream as. Without NAT a channel passes
   * its SDP through unchanged, so its sender carries the very multicast of the sender
   * it came from — to a controller that sees both, a duplicate; NMOS-Crosspoint refused
   * to route it ("already in use") and tried to re-address it. The tag says "same
   * stream, not a conflict". Chains are followed: a copy routed back through a proxy
   * names both the copy it came from and that copy's original. With NAT the multicast
   * is the channel's own, and there is nothing to declare.
   */
  private aliasOf(channel: Channel, seen = new Set<string>()): string[] {
    if (channel.allocation || seen.has(channel.receiverId)) return [];
    seen.add(channel.receiverId);
    const direct = channel.mirrorId ? this.cfg.mirrors.find((m) => m.id === channel.mirrorId)?.originId : channel.originSenderId;
    if (!direct) return [];
    // Is that one of ours? Then it is an alias itself — of whatever it came from.
    const upstream = this.activeChannels().find((c) => this.senderNmosId(c.receiverId) === direct);
    return [direct, ...(upstream ? this.aliasOf(upstream, seen) : [])];
  }

  /** A published sender is active while its channel runs and, for a copy, its original is on. */
  static senderActive(channel: Pick<Channel, 'state' | 'originActive'>): boolean {
    return channel.state === 'active' && channel.originActive !== false;
  }

  /** The published SDP: rewritten to the channel's pool pair, or verbatim without NAT. */
  private senderSdpFor(channel: Channel, sdp: string): string {
    if (!channel.allocation) return sdp;
    const byMediaIndex = new Map(
      channel.legs.map((leg, i) => [
        i,
        { group: channel.allocation!.groups[leg.fabric], source: channel.allocation!.sources?.[leg.fabric] ?? null },
      ]),
    );
    return rewriteSdp(sdp, { byMediaIndex });
  }

  /**
   * Brings a sender copy up to date with its original: re-reads the manifest and, if the
   * SDP changed, updates the running copy in place — same pool pair, same NAT group, so
   * the copy's addresses do not move and nothing connected to it has to follow. Only if
   * the original's multicast addresses changed is NAT reprogrammed. A copy that is not
   * running, or an in-place update that fails, gets a full rebuild instead.
   *
   * Used by the origin watcher and by Refresh. One at a time per copy.
   */
  followOrigin(mirrorId: string): Promise<Channel> {
    const running = this.following.get(mirrorId);
    if (running) return running;
    const job = this.doFollow(mirrorId).finally(() => this.following.delete(mirrorId));
    this.following.set(mirrorId, job);
    return job;
  }

  private async doFollow(mirrorId: string): Promise<Channel> {
    const mirror = this.cfg.mirrors.find((m) => m.id === mirrorId && m.kind === 'sender');
    if (!mirror) throw new Error(`unknown sender copy ${mirrorId}`);
    const key = Engine.mirrorKey(mirrorId);
    const channel = this.deps.state.channelFor(key);
    if (!channel || channel.state !== 'active') return this.copySender(mirrorId);

    const query = this.queries.get(mirror.registryId);
    if (!query) throw new Error(`registry ${mirror.registryId} is not enabled`);
    const sender = await query.sender(mirror.originId);

    // Switched on or off: the copy follows. Off is decided before the manifest is read —
    // many devices serve no transport file for a sender that is off.
    const active = sender.subscription?.active !== false;
    const activeChanged = active !== Engine.senderActive(channel);
    if (activeChanged) {
      channel.originActive = active;
      log.info({ channel: channel.id, active }, active ? 'original sender switched on — copy active' : 'original sender switched off — copy inactive');
    }
    if (!active) {
      if (sender.version) channel.originVersion = sender.version;
      this.deps.state.upsertChannel(channel);
      await this.deps.state.save();
      if (activeChanged) {
        await this.syncRegistries(this.channelRegistryIds(channel));
        this.emit({ type: 'channel', channel });
      }
      return channel;
    }
    const sdp = await query.transportFile(sender);

    if (sameSdp(sdp, channel.originSdp)) {
      // A new version without a new SDP (a label, switched back on): note it.
      if (sender.version) channel.originVersion = sender.version;
      this.deps.state.upsertChannel(channel);
      await this.deps.state.save();
      if (activeChanged) {
        await this.syncRegistries(this.channelRegistryIds(channel));
        this.emit({ type: 'channel', channel });
      }
      return channel;
    }
    try {
      return await this.updateChannelSdp(channel, sdp, sender.version);
    } catch (e) {
      log.warn({ mirror: mirrorId, err: String(e) }, 'in-place update failed — rebuilding the copy');
      return this.copySender(mirrorId);
    }
  }

  /**
   * Changes the multicast group a published sender sends to — what an IS-05 PATCH of
   * `destination_ip` on one of our senders asks for. Only possible where the stream is
   * NATted: the new group is simply the NAT's egress, so the switch is reprogrammed and
   * the SDP rewritten, nothing else moves. Without NAT the stream IS the original's, and
   * its group is not ours to change.
   *
   * The pool pair stays reserved; only the published group differs from it. A group
   * inside a federation pool is refused unless it is the channel's own — the pool
   * would otherwise hand it to the next channel as well.
   */
  async setSenderGroups(senderNmosId: string, groups: (string | undefined)[]): Promise<Channel> {
    const channel = this.activeChannels().find((c) => this.senderNmosId(c.receiverId) === senderNmosId);
    if (!channel) throw new SenderChangeError(404, 'no active sender with that id');
    if (!channel.allocation) {
      throw new SenderChangeError(400, 'NAT is off for this sender: it carries the original stream unchanged, its multicast cannot be changed');
    }
    const alloc = channel.allocation;
    const own = new Set(Object.values(alloc.groups));
    const next = { ...alloc.groups };
    channel.legs.forEach((leg, i) => {
      const wanted = groups[i];
      if (!wanted || wanted === alloc.groups[leg.fabric]) return;
      const n = ipToIntSafe(wanted);
      if (n === null || n < 0xe0000000 || n > 0xefffffff) throw new SenderChangeError(400, `${wanted} is not an IPv4 multicast address`);
      for (const d of this.cfg.domains) {
        const base = ipToIntSafe(d.pool.base);
        if (base !== null && n >= base && n < base + 2 * d.pool.pairs && !own.has(wanted)) {
          throw new SenderChangeError(400, `${wanted} lies in the federation pool of ${d.label}; pick an address outside the pools`);
        }
      }
      const taken = this.activeChannels().find(
        (c) => c.id !== channel.id && c.allocation && Object.values(c.allocation.groups).includes(wanted),
      );
      if (taken) throw new SenderChangeError(409, `${wanted} is already used by another federated sender`);
      next[leg.fabric] = wanted;
    });
    if (JSON.stringify(next) === JSON.stringify(alloc.groups)) return channel;

    await unprogramChannel(this.deps.drivers, buildChannelPlan(channel, this.cfg));
    alloc.groups = next;
    await programChannel(this.deps.drivers, buildChannelPlan(channel, this.cfg));
    channel.senderSdp = this.senderSdpFor(channel, channel.originSdp ?? channel.senderSdp ?? '');
    channel.updatedAt = new Date().toISOString();
    this.deps.state.upsertChannel(channel);
    await this.deps.state.save();
    await this.syncRegistries(this.channelRegistryIds(channel));
    log.info({ channel: channel.id, groups: next }, 'sender multicast changed over IS-05');
    this.emit({ type: 'channel', channel });
    return channel;
  }

  private async updateChannelSdp(channel: Channel, sdp: string, originVersion?: string): Promise<Channel> {
    const parsed = parseSdp(sdp);
    const essences = essenceCount(parsed);
    if (essences > 1) throw new Error(`SDP describes ${essences} essences`);
    const legs = assignFabrics(parsed, legOrder(domainById(this.cfg, channel.sourceDomain)));
    if (!legs.length) throw new Error('SDP without a usable multicast group');
    essenceFromSdp(parsed); // still describable, before anything is touched

    const legsChanged = JSON.stringify(legs) !== JSON.stringify(channel.legs);
    if (channel.allocation && legsChanged) {
      // The original moved to other groups: the ingress rules point at the old ones.
      await unprogramChannel(this.deps.drivers, buildChannelPlan(channel, this.cfg));
      channel.legs = legs;
      await programChannel(this.deps.drivers, buildChannelPlan(channel, this.cfg));
    } else {
      channel.legs = legs;
    }
    channel.originSdp = sdp;
    channel.senderSdp = this.senderSdpFor(channel, sdp);
    if (originVersion) channel.originVersion = originVersion;
    channel.updatedAt = new Date().toISOString();
    this.deps.state.upsertChannel(channel);
    await this.deps.state.save();
    // The sender's version follows its SDP (see stamp), so this re-registers it.
    await this.syncRegistries(this.channelRegistryIds(channel));
    log.info({ channel: channel.id, natReprogrammed: !!channel.allocation && legsChanged }, 'copy updated from its original');
    this.emit({ type: 'channel', channel });
    return channel;
  }

  /**
   * Copies an existing sender from one registry into another. Same machinery as an
   * IS-05 activation — the only difference is where the origin SDP comes from: the
   * sender's own manifest instead of a controller's PATCH.
   */
  async copySender(mirrorId: string): Promise<Channel> {
    const mirror = this.cfg.mirrors.find((m) => m.id === mirrorId && m.kind === 'sender');
    if (!mirror) throw new Error(`unknown sender copy ${mirrorId}`);
    const device = this.cfg.devices.find((d) => d.id === mirror.deviceId);
    if (!device) throw new Error(`sender copy ${mirrorId} is not attached to a device`);
    const bridge = this.bridgeFor(device);
    if (!bridge || !this.isAttached(device)) {
      throw new Error(`device "${device.label}" is not on a usable bridge`);
    }
    const dir = this.mirrorDirection(mirror);
    if (!dir) throw new Error(`the copy's registry is in neither domain of bridge "${bridge.label}"`);
    const query = this.queries.get(mirror.registryId);
    if (!query) throw new Error(`registry ${mirror.registryId} is not enabled`);

    const key = Engine.mirrorKey(mirrorId);
    let sender: Awaited<ReturnType<typeof query.sender>>;
    let sdp: string;
    try {
      sender = await query.sender(mirror.originId);
      sdp = await query.transportFile(sender);
    } catch (e) {
      // Reading the origin is the one step that talks to an end device. If it fails
      // before a channel exists, nothing records the failure — and the reconciler, which
      // only skips copies that *have* a channel, would fetch that device's manifest again
      // every 30 seconds for as long as it stays unreachable. Record it as failed so it is
      // left alone until someone presses Retry or Refresh.
      //
      // Only when there is no channel yet: if a working copy exists and a refresh fails,
      // the stream keeps running untouched.
      if (!this.deps.state.channelFor(key)) {
        const failed: Channel = {
          id: `ch-${key}`,
          receiverId: key,
          deviceId: device.id,
          mirrorId,
          sourceDomain: dir.origin,
          targetDomain: dir.other,
          state: 'failed',
          originSdp: null,
          originSenderId: mirror.originId,
          legs: [],
          allocation: null,
          senderSdp: null,
          publishedIn: [],
          error: `cannot read the original sender: ${(e as Error).message}`,
          updatedAt: new Date().toISOString(),
        };
        this.deps.state.upsertChannel(failed);
        await this.deps.state.save();
        this.emit({ type: 'channel', channel: failed });
      }
      throw e;
    }
    log.info({ mirrorId, origin: sender.label, registry: mirror.registryId }, 'copying sender');

    return this.runChannel({
      key,
      device,
      bridge,
      from: dir.origin,
      to: dir.other,
      sdp,
      originSenderId: sender.id,
      ...(sender.version ? { originVersion: sender.version } : {}),
      originActive: sender.subscription?.active !== false,
      mirrorId,
    });
  }

  /**
   * The shared path: parse, allocate, program the switch, rewrite, publish — and for a
   * proxy receiver, drive the original receiver afterwards.
   */
  private async runChannel(opts: {
    key: string;
    device: FederationDevice;
    bridge: Bridge;
    /** Domain the stream comes from and the one its sender is published in. */
    from: string;
    to: string;
    sdp: string;
    originSenderId: string | null;
    originVersion?: string;
    originActive?: boolean;
    originSenderLabel?: string | null;
    originRegistries?: string[];
    mirrorId?: string;
    proxy?: { registryId: string; receiverId: string; deviceId: string; mirrorId: string };
  }): Promise<Channel> {
    const { key, device, bridge, sdp, from, to } = opts;

    await this.deactivate(key); // switching over = tear the old federation down cleanly

    const channel: Channel = {
      id: `ch-${key}`,
      receiverId: key,
      deviceId: device.id,
      ...(opts.mirrorId ? { mirrorId: opts.mirrorId } : {}),
      sourceDomain: from,
      targetDomain: to,
      state: 'allocating',
      originSdp: sdp,
      originSenderId: opts.originSenderId,
      ...(opts.originVersion ? { originVersion: opts.originVersion } : {}),
      ...(opts.originActive === false ? { originActive: false } : {}),
      ...(opts.originSenderLabel ? { originSenderLabel: opts.originSenderLabel } : {}),
      ...(opts.originRegistries ? { originRegistries: opts.originRegistries } : {}),
      legs: [],
      allocation: null,
      senderSdp: null,
      publishedIn: [],
      error: null,
      updatedAt: new Date().toISOString(),
    };

    const source = domainById(this.cfg, from);
    const target = domainById(this.cfg, to);
    let programmed = false;

    try {
      const parsed = parseSdp(sdp);
      // A video+audio SDP is not a redundant pair. Treating its second m= line as the
      // other fabric would NAT an audio group as if it were the video's second path and
      // publish a sender describing only the first essence.
      const essences = essenceCount(parsed);
      if (essences > 1) {
        throw new Error(`SDP describes ${essences} essences — only a single essence, optionally ST 2022-7 redundant, can be federated`);
      }
      channel.legs = assignFabrics(parsed, legOrder(source));
      if (!channel.legs.length) throw new Error('SDP without a usable multicast group');
      essenceFromSdp(parsed); // fail early, before touching the switch

      const useNat = this.cfg.nat.enabled && bridge.nat;
      if (useNat) {
        channel.allocation = this.deps.pools.allocate(to);
        channel.state = 'programming';
        const plan = buildChannelPlan(channel, this.cfg);
        await programChannel(this.deps.drivers, plan);
        programmed = true;
      }
      channel.senderSdp = this.senderSdpFor(channel, sdp);

      channel.state = 'publishing';
      channel.updatedAt = new Date().toISOString();
      this.deps.state.upsertChannel(channel);

      channel.state = 'active';
      channel.publishedIn = this.publishTargets(key, bridge, to);
      channel.updatedAt = new Date().toISOString();
      this.deps.state.upsertChannel(channel);
      await this.deps.state.save();
      await this.syncRegistries(this.channelRegistryIds(channel));

      // A proxy receiver only becomes useful here: the original receiver in the
      // target domain is pointed at the sender we just published.
      if (opts.proxy) {
        const is05 = this.is05.get(opts.proxy.registryId);
        const senderId = this.senderNmosId(key);
        channel.remoteReceiver = {
          registryId: opts.proxy.registryId,
          receiverId: opts.proxy.receiverId,
          connected: false,
          error: null,
        };
        if (!is05) {
          channel.remoteReceiver.error = `registry ${opts.proxy.registryId} is not enabled`;
        } else {
          try {
            await is05.connect(opts.proxy.receiverId, opts.proxy.deviceId, senderId, channel.senderSdp!);
            channel.remoteReceiver.connected = true;
          } catch (e) {
            // The stream exists and is published; only the remote receiver did not
            // take it. That is worth reporting, not worth tearing everything down.
            channel.remoteReceiver.error = (e as Error).message;
            log.warn({ channel: channel.id, err: channel.remoteReceiver.error }, 'remote receiver not connected');
          }
        }
        this.deps.state.upsertChannel(channel);
        await this.deps.state.save();
      }

      log.info(
        {
          channel: channel.id,
          from,
          to,
          groups: channel.allocation?.groups,
          natGroupId: channel.allocation?.natGroupId,
          registries: channel.publishedIn,
          ...(channel.remoteReceiver ? { remoteReceiver: channel.remoteReceiver.connected } : {}),
        },
        'channel active',
      );
      this.emit({ type: 'channel', channel });
      return channel;
    } catch (e) {
      channel.state = 'failed';
      channel.error = (e as Error).message;
      channel.updatedAt = new Date().toISOString();
      if (programmed && channel.allocation) {
        await unprogramChannel(this.deps.drivers, buildChannelPlan(channel, this.cfg)).catch(() => {});
      }
      if (channel.allocation) {
        this.deps.pools.release(channel.allocation);
        channel.allocation = null;
      }
      this.deps.state.upsertChannel(channel);
      await this.deps.state.save();
      log.error({ channel: channel.id, err: channel.error }, 'channel failed');
      this.emit({ type: 'channel', channel });
      throw e;
    }
  }

  /**
   * Teardown. The order is mandatory: unregister the sender first, then clear the
   * switch, then release the pool.
   */
  /**
   * `releaseRemote: false` leaves a proxy's original receiver alone — when it was
   * connected to something else at its origin, releasing it would undo that.
   */
  async deactivate(vrxId: string, opts: { releaseRemote?: boolean } = {}): Promise<void> {
    const channel = this.deps.state.channelFor(vrxId);
    if (!channel) return;

    // A proxied receiver is released before our sender disappears — otherwise it sits
    // subscribed to a stream that is about to stop.
    if (channel.remoteReceiver?.connected && opts.releaseRemote !== false) {
      const is05 = this.is05.get(channel.remoteReceiver.registryId);
      const proxy = this.cfg.receivers.find((r) => r.id === channel.receiverId)?.proxyFor;
      if (is05 && proxy) {
        await is05
          .disconnect(channel.remoteReceiver.receiverId, proxy.deviceId)
          .catch((e) => log.warn({ channel: channel.id, err: String(e) }, 'remote receiver not released'));
      }
    }

    channel.state = 'withdrawing';
    channel.updatedAt = new Date().toISOString();
    this.deps.state.upsertChannel(channel);
    await this.syncRegistries(this.channelRegistryIds(channel));

    if (channel.allocation) {
      channel.state = 'unprogramming';
      this.deps.state.upsertChannel(channel);
      try {
        await unprogramChannel(this.deps.drivers, buildChannelPlan(channel, this.cfg));
      } catch (e) {
        log.warn({ channel: channel.id, err: String(e) }, 'switch teardown incomplete');
      }
      channel.state = 'releasing';
      this.deps.pools.release(channel.allocation);
      channel.allocation = null;
    }

    this.deps.state.removeChannel(channel.id);
    await this.deps.state.save();
    log.info({ channel: channel.id }, 'channel torn down');
    this.emit({ type: 'channel', channel: { ...channel, state: 'idle' } });
  }

  /**
   * A proxy shows what its original receiver does — the state the registry's feed
   * reports, passed on as it arrives, translated into the proxy's domain.
   *
   * The original can be switched at its origin too, by a controller there. Before, the
   * proxy went on claiming its old connection. The original's IS-04 subscription decides:
   *  - our own sender for this proxy (or active without naming one, while our channel
   *    runs into it): the source the proxy was switched to;
   *  - off: off;
   *  - a sender that exists in the proxy's domain too — a copy of it, or the source
   *    behind another proxy: that sender;
   *  - any other: active without a sender, as IS-05 has it for an SDP given by hand.
   *
   * Only a connection to a foreign sender ends the proxy's channel (without releasing
   * the original — the origin decided). Our own switching never produces one: switching
   * a proxy over releases the original and drives it again, and the feed reports "off",
   * then our sender. Both are only shown; the channel is never touched by "off". Nothing
   * is ever patched back to the origin from here.
   */
  async followOriginReceiver(registryId: string, originId: string, sub: { sender_id: string | null; active: boolean }): Promise<void> {
    for (const vrx of this.cfg.receivers) {
      const proxy = vrx.proxyFor;
      if (!proxy || proxy.registryId !== registryId || proxy.receiverId !== originId) continue;
      const channel = this.deps.state.channelFor(vrx.id);
      const running = channel?.state === 'active' && !!channel.remoteReceiver?.connected;
      const ours = sub.active && (sub.sender_id === this.senderNmosId(vrx.id) || (!sub.sender_id && running));
      const foreign = sub.active && !!sub.sender_id && !ours;

      const next = ours ? this.ownState(vrx.id, channel) : this.proxyStateFor(vrx, sub);
      if (!next) continue;
      const conn = this.deps.state.connection(vrx.id);
      const same =
        conn.active.master_enable === next.master_enable &&
        conn.active.sender_id === next.sender_id &&
        conn.active.transport_file.data === next.transport_file.data;
      if (same && !(foreign && channel)) continue;

      log.info({ proxy: vrx.label, origin: originId, sender: sub.sender_id, active: sub.active }, 'original receiver changed — the proxy shows it');
      if (foreign && channel) await this.deactivate(vrx.id, { releaseRemote: false });
      conn.active = next;
      conn.staged = structuredClone(next);
      await this.deps.state.save();
      await this.syncRegistries();
      this.emit({ type: 'devices' });
    }
  }

  /** The source a proxy was switched to, from its running channel; null when none runs. */
  private ownState(vrxId: string, channel: Channel | undefined): ConnectionState | null {
    if (channel?.state !== 'active') return null;
    return {
      ...emptyConnection(),
      sender_id: channel.originSenderId,
      master_enable: true,
      transport_file: { data: channel.originSdp, type: 'application/sdp' },
      transport_params: this.deps.state.connection(vrxId).active.transport_params,
    };
  }

  /**
   * A controller switches a receiver off. A proxy that only shows what its original was
   * switched to at its origin has no channel to tear down — switching it off then
   * releases the original, as switching off any proxy does.
   */
  async switchOff(vrxId: string): Promise<void> {
    if (this.deps.state.channelFor(vrxId)) return this.deactivate(vrxId);
    const proxy = this.cfg.receivers.find((r) => r.id === vrxId)?.proxyFor;
    const is05 = proxy && this.is05.get(proxy.registryId);
    if (!proxy || !is05) return;
    await is05.disconnect(proxy.receiverId, proxy.deviceId).catch((e) => log.warn({ proxy: vrxId, err: String(e) }, 'original receiver not released'));
  }

  /** The IS-05 state a proxy takes when its original receives `sub`. */
  private proxyStateFor(vrx: VirtualReceiver, sub: { sender_id: string | null; active: boolean }): ConnectionState {
    if (!sub.active) return emptyConnection();
    const side = this.bridgeOfReceiver(vrx.id) ? this.sideOf(vrx, this.bridgeOfReceiver(vrx.id)!) : null;
    const connected = (senderId: string, sdp: string | null): ConnectionState => ({
      ...emptyConnection(),
      sender_id: senderId,
      master_enable: true,
      transport_file: sdp ? { data: sdp, type: 'application/sdp' } : { data: null, type: null },
    });
    if (sub.sender_id && side) {
      // A copy of that sender, published where the proxy is.
      for (const m of this.cfg.mirrors) {
        if (m.kind !== 'sender' || m.registryId !== vrx.proxyFor!.registryId || m.originId !== sub.sender_id) continue;
        const ch = this.deps.state.channelFor(Engine.mirrorKey(m.id));
        if (ch?.state === 'active' && ch.targetDomain === side) return connected(this.senderNmosId(Engine.mirrorKey(m.id)), ch.senderSdp ?? null);
      }
      // The stream another proxy brought over: its source, in the proxy's domain.
      for (const other of this.cfg.receivers) {
        if (!other.proxyFor || other.id === vrx.id || this.senderNmosId(other.id) !== sub.sender_id) continue;
        const ch = this.deps.state.channelFor(other.id);
        const src = this.deps.state.connection(other.id).active;
        if (ch?.state === 'active' && ch.sourceDomain === side && src.sender_id) return connected(src.sender_id, src.transport_file.data);
      }
    }
    return { ...emptyConnection(), master_enable: true };
  }

  /** Desired/actual reconciliation: catch registries up, verify switch rules. */
  async reconcile(): Promise<void> {
    await this.syncRegistries();
    await this.probeIdleRegistries();

    // An enabled sender copy with no channel at all has never run, or its channel was
    // lost. Bring it up. A channel in `failed` is left alone — retrying it every
    // interval would just hammer an unreachable registry; that is the Retry button.
    for (const mirror of this.cfg.mirrors) {
      if (mirror.kind !== 'sender' || !mirror.enabled) continue;
      if (this.deps.state.channelFor(Engine.mirrorKey(mirror.id))) continue;
      await this.copySender(mirror.id).catch((e) =>
        log.warn({ mirror: mirror.id, origin: mirror.originLabel, err: String(e) }, 'sender copy failed'),
      );
    }

    for (const [fabric, driver] of Object.entries(this.deps.drivers)) {
      let state;
      try {
        state = await driver.readState();
      } catch (e) {
        this.emit({ type: 'switch', fabric, reachable: false, error: String(e) });
        continue;
      }
      const present = new Set(state.natGroupIds);
      for (const channel of this.activeChannels()) {
        if (!channel.allocation) continue;
        if (!channel.legs.some((l) => l.fabric === fabric)) continue;
        if (!present.has(channel.allocation.natGroupId)) {
          log.warn({ channel: channel.id, fabric, natGroupId: channel.allocation.natGroupId }, 'NAT rule missing, reprogramming');
          const plan = buildChannelPlan(channel, this.cfg);
          const fabricPlan = plan.fabrics.find((f) => f.fabric === fabric);
          if (fabricPlan) await driver.program(fabricPlan, channel.id).catch((e) => log.warn({ err: String(e) }, 'reprogramming failed'));
        }
      }
    }
  }

  // -- Information for the GUI ---------------------------------------------
  /** A virtual receiver's active IS-05 state — for the retry button. */
  connectionOf(vrxId: string): ConnectionState | null {
    return this.deps.state.current.connections[vrxId]?.active ?? null;
  }

  /** On-demand reachability test for one registry — the Test button in the settings. */
  async probeRegistry(id: string) {
    const client = this.registries.get(id);
    if (!client) return null;
    const result = await client.probe();
    this.emit({ type: 'registry', registry: id, status: client.status() });
    return result;
  }

  /**
   * Status of every configured registry. Entries that have no client yet — disabled,
   * or added since the last restart — are reported as such instead of being dropped,
   * so the GUI never silently hides a registry.
   */
  registryStatus() {
    const used = new Set(this.usableBridges().flatMap((b) => b.domains));
    return this.cfg.registries.map((reg) => {
      const client = this.registries.get(reg.id);
      if (client) {
        const st = client.status();
        // Reachable and empty is normal before a bridge exists — say so, rather than
        // leaving the operator to wonder why nothing appears.
        const note =
          st.resources.total === 0 && st.reachable && !used.has(reg.domainId)
            ? 'reachable — no bridge uses this domain yet, so nothing is registered'
            : null;
        return { ...st, note };
      }
      return {
        id: reg.id,
        label: reg.label,
        domainId: reg.domainId,
        mode: reg.mode,
        version: reg.version,
        url: null,
        reachable: false,
        state: reg.enabled ? ('unknown' as const) : ('disabled' as const),
        error: reg.enabled ? 'no client yet' : null,
        resources: { total: 0, node: 0, device: 0, source: 0, flow: 0, sender: 0, receiver: 0 },
        heartbeat: { lastOkAt: null, ageSeconds: null, failures: 0 },
        note: null,
      };
    });
  }

  /**
   * Runs DNS-SD on demand and reports what was found *and* what was queried — a
   * discovery failure is only actionable if you can see the names that were tried and
   * which search domain they came from.
   */
  async discover(opts: { domain?: string; version?: string } = {}) {
    const searchDomains = await hostSearchDomains();
    const result = await discoverRegistries({
      ...(opts.domain ? { domain: opts.domain } : {}),
      ...(opts.version ? { version: opts.version } : {}),
    });
    return { ...result, searchDomains, usedDomain: opts.domain || null };
  }

  /** Drops cached DNS-SD addresses so the next contact resolves again. */
  rediscover(): void {
    for (const client of this.registries.values()) {
      if (client.cfg.mode === 'dnssd') client.forgetAddress();
    }
  }

  async probeSwitch(fabric: string) {
    const driver = this.deps.drivers[fabric];
    if (!driver) return null;
    return driver.probe();
  }

  channels(): Channel[] {
    return this.deps.state.current.channels;
  }

  async status() {
    const switches: Record<string, unknown> = {};
    for (const [fabric, driver] of Object.entries(this.deps.drivers)) {
      switches[fabric] = await driver.probe();
    }
    return {
      nat: { enabled: this.cfg.nat.enabled, driver: this.cfg.nat.driver },
      switches,
      registries: this.registryStatus(),
      pools: this.deps.pools.status(),
      domains: this.cfg.domains.map((d) => ({
        id: d.id,
        label: d.label,
        kind: d.kind,
        address: d.iface.address,
        nodeApiPort: this.domainPorts.get(d.id) ?? null,
        nodeApiError: this.nodeApiErrors.get(d.id) ?? null,
        registries: registriesOf(this.cfg, d.id).map((r) => r.id),
      })),
      bridges: this.cfg.bridges.map((b) => ({
        id: b.id,
        label: b.label,
        nodeId: this.nodeId(b.id),
        domains: b.domains,
        registries: b.registries,
        nat: b.nat,
        enabled: b.enabled,
        usable: this.usableBridges().some((x) => x.id === b.id),
        devices: this.cfg.devices.filter((d) => d.bridgeId === b.id).length,
      })),
      channels: this.channels().length,
      version: nmosVersion(),
    };
  }
}

/**
 * Same stream description, ignoring the o= line: its session version is bumped by some
 * devices on every activation without anything else changing.
 */
function sameSdp(a: string, b: string | null): boolean {
  if (b === null) return false;
  const norm = (sdp: string) =>
    sdp
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('o='))
      .join('\n');
  return norm(a) === norm(b);
}

/** Why a sender change was refused, with the HTTP status IS-05 should answer. */
export class SenderChangeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function ipToIntSafe(ip: string): number | null {
  try {
    return ipToInt(ip);
  } catch {
    return null;
  }
}
