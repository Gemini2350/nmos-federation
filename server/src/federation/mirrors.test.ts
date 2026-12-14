import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { rebindMirrors } from './rebind.js';
import { acceptEmptyJson } from '../api/http.js';
import { registerNodeApi } from '../nmos/node-api.js';
import fastifyWebsocket from '@fastify/websocket';

import { Engine } from './engine.js';
import { PoolManager } from './pools.js';
import { StateStore } from './state.js';
import { MockSwitchDriver } from '../switch/mock.js';
import { DEFAULT_CONFIG, type AppConfig, type DomainConfig } from '../config/schema.js';
import type { AristaConfig } from '../switch/arista-eapi.js';

const SDP = [
  'v=0',
  'o=- 99 99 IN IP4 10.1.1.70',
  's=CAM07 Video',
  't=0 0',
  'a=group:DUP PRIMARY SECONDARY',
  'm=video 5004 RTP/AVP 96',
  'c=IN IP4 239.10.1.7/64',
  'a=source-filter: incl IN IP4 239.10.1.7 10.1.1.70',
  'a=rtpmap:96 raw/90000',
  'a=fmtp:96 sampling=YCbCr-4:2:2; width=1920; height=1080; exactframerate=50; depth=10; TCS=SDR; colorimetry=BT709;',
  'a=mediaclk:direct=0',
  'm=video 5004 RTP/AVP 96',
  'c=IN IP4 239.10.2.7/64',
  'a=source-filter: incl IN IP4 239.10.2.7 10.1.2.70',
  'a=rtpmap:96 raw/90000',
  'a=fmtp:96 sampling=YCbCr-4:2:2; width=1920; height=1080; exactframerate=50; depth=10; TCS=SDR; colorimetry=BT709;',
  'a=mediaclk:direct=0',
  '',
].join('\r\n');

const ORIGIN_SENDER = '11111111-1111-4111-8111-111111111111';
const ORIGIN_RECEIVER = '22222222-2222-4222-8222-222222222222';
const ORIGIN_DEVICE = '33333333-3333-4333-8333-333333333333';
const FOREIGN_NODE = '44444444-4444-4444-8444-444444444444';

/**
 * A stub registry that also answers the query API, serves a sender manifest and
 * accepts IS-05 patches on a receiver — enough to exercise both copy directions.
 */
interface Stub {
  server: Server;
  ip: string;
  port: number;
  posts: { type: string; id: string; data: Record<string, unknown> }[];
  deletes: string[];
  patches: { receiverId: string; body: Record<string, unknown> }[];
  manifestHits: number;
  /** What the original's manifest serves, and its IS-04 version; tests change both. */
  sdp: string;
  senderVersion: string;
  /** The original's ids and device label — a device that does not keep its ids changes them. */
  senderId: string;
  receiverId: string;
  deviceId: string;
  /** The original sender's IS-04 subscription.active — switched on or off. */
  senderActive: boolean;
  /** What the originals advertise as caps. */
  receiverCaps: Record<string, unknown>;
  senderCaps: Record<string, unknown>;
  deviceLabel: string;
  /** Where a query subscription points; set by tests that run a WebSocket. */
  wsHref?: string;
  manifestDown?: boolean;
  queries: string[];
}

async function startStub(): Promise<Stub> {
  const stub = { posts: [], deletes: [], patches: [], manifestHits: 0, manifestDown: false, queries: [], sdp: SDP, senderVersion: '100:0', senderId: ORIGIN_SENDER, receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, senderActive: true, receiverCaps: { media_types: ['video/raw'] }, senderCaps: {}, deviceLabel: 'Foreign device' } as unknown as Stub;
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    if (req.method === 'GET' && url === '/manifest.sdp') {
      stub.manifestHits++;
      if (stub.manifestDown) {
        res.writeHead(503);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/sdp' });
      return res.end(stub.sdp);
    }
    if (req.method === 'POST' && url.includes('/x-nmos/query/') && url.endsWith('/subscriptions')) {
      req.resume();
      return stub.wsHref ? json(200, { id: 'sub-1', ws_href: stub.wsHref }) : json(501, { code: 501 });
    }
    if (req.method === 'GET' && url.includes('/x-nmos/query/')) {
      stub.queries.push(url);
      const tail = (url.split('/x-nmos/query/v1.3/')[1] ?? '').split('?')[0]!;
      const sender = {
        id: stub.senderId,
        version: stub.senderVersion,
        label: 'CAM07 Video',
        device_id: stub.deviceId,
        flow_id: null,
        manifest_href: `${origin}/manifest.sdp`,
        transport: 'urn:x-nmos:transport:rtp.mcast',
        subscription: { receiver_id: null, active: stub.senderActive },
        caps: stub.senderCaps,
      };
      const receiver = {
        id: stub.receiverId,
        label: 'MON03',
        device_id: stub.deviceId,
        format: 'urn:x-nmos:format:video',
        transport: 'urn:x-nmos:transport:rtp.mcast',
        caps: stub.receiverCaps,
      };
      const device = {
        id: stub.deviceId,
        label: stub.deviceLabel,
        node_id: FOREIGN_NODE,
        controls: [{ href: `${origin}/x-nmos/connection/v1.1`, type: 'urn:x-nmos:control:sr-ctrl/v1.1' }],
      };
      if (tail === 'senders') return json(200, [sender]);
      if (tail === `senders/${stub.senderId}`) return json(200, sender);
      if (tail === 'receivers') return json(200, [receiver]);
      if (tail === `receivers/${stub.receiverId}`) return json(200, receiver);
      if (tail === 'devices') return json(200, [device]);
      if (tail === `devices/${stub.deviceId}`) return json(200, device);
      if (tail === 'flows') return json(200, []);
      // A single resource the registry does not hold is a 404, as in a real one.
      if (tail.includes('/')) return json(404, { code: 404, error: 'not found' });
      return json(200, []);
    }
    if (req.method === 'PATCH' && url.includes('/single/receivers/')) {
      let body = '';
      req.on('data', (c) => (body += c));
      return req.on('end', () => {
        const receiverId = url.split('/single/receivers/')[1]!.split('/')[0]!;
        stub.patches.push({ receiverId, body: JSON.parse(body) });
        json(200, JSON.parse(body));
      });
    }
    if (req.method === 'POST' && url.includes('/health/nodes/')) return json(200, { health: '1' });
    if (req.method === 'POST' && url.endsWith('/resource')) {
      let body = '';
      req.on('data', (c) => (body += c));
      return req.on('end', () => {
        const parsed = JSON.parse(body) as { type: string; data: Record<string, unknown> };
        stub.posts.push({ type: parsed.type, id: String(parsed.data.id), data: parsed.data });
        json(201, parsed.data);
      });
    }
    if (req.method === 'DELETE') {
      stub.deletes.push(url);
      res.writeHead(204);
      return res.end();
    }
    json(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  stub.server = server;
  stub.ip = '127.0.0.1';
  stub.port = (server.address() as { port: number }).port;
  return stub;
}

const domain = (id: string, kind: 'internal' | 'external', red: string, blue: string, base: string): DomainConfig => ({
  id,
  label: id,
  kind,
  iface: { name: kind === 'internal' ? 'eth0' : 'eth1', address: '127.0.0.1' },
  firstLeg: 'red',
  switchInterface: { red, blue },
  pool: {
    base,
    pairs: 8,
    sourceNat: kind === 'internal' ? { red: '10.1.1.200', blue: '10.1.2.200' } : { red: '10.9.1.200', blue: '10.9.2.200' },
  },
  enabled: true,
});

const sw = (): AristaConfig => ({ host: '10.0.0.11', user: 'x', password: 'y', tls: true, join: 'igmpStatic' });

async function build(internal: Stub, partner: Stub, dir: string, extra?: Partial<AppConfig>) {
  const cfg: AppConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    nat: { enabled: true, driver: 'mock', groupIdRange: [100, 199], switches: { red: sw(), blue: sw() } },
    domains: [
      domain('internal', 'internal', 'Vlan101', 'Vlan102', '239.201.0.0'),
      domain('partnerA', 'external', 'Vlan901', 'Vlan902', '239.200.0.0'),
    ],
    registries: [
      { id: 'int', label: 'internal', domainId: 'internal', mode: 'manual', ip: internal.ip, port: internal.port, version: 'v1.3', enabled: true },
      { id: 'regA', label: 'Partner A', domainId: 'partnerA', mode: 'manual', ip: partner.ip, port: partner.port, version: 'v1.3', enabled: true },
    ],
    bridges: [
      {
        id: 'b1',
        label: 'NMOS Federation',
        domains: ['internal', 'partnerA'],
        registries: ['regA'],
        nat: true,
        enabled: true,
      },
    ],
    devices: [{ id: 'dev1', label: 'Federation OUT', bridgeId: 'b1', receiverIds: [] }],
    receivers: [],
    mirrors: [],
    ...extra,
  };
  const state = new StateStore(dir);
  await state.load();
  const drivers = { red: new MockSwitchDriver('red', sw()), blue: new MockSwitchDriver('blue', sw()) };
  const pools = new PoolManager(cfg.domains, cfg.nat.groupIdRange);
  return { engine: new Engine({ config: () => cfg, state, pools, drivers }), cfg, state, drivers };
}

test('copying a sender reads its manifest, NATs it and publishes the copy', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, drivers } = await build(internal, partner, dir, {
    mirrors: [
      {
        id: mirrorId,
        kind: 'sender',
        deviceId: 'dev1',
        registryId: 'int',
        originId: ORIGIN_SENDER,
        originDeviceId: ORIGIN_DEVICE,
        originLabel: 'CAM07 Video',
        enabled: true,
      },
    ],
  });
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const channel = await engine.copySender(mirrorId);

  assert.equal(channel.state, 'active');
  assert.equal(channel.mirrorId, mirrorId);
  assert.equal(channel.originSenderId, ORIGIN_SENDER);
  // The origin SDP came from the manifest, so the legs are the original addresses.
  assert.deepEqual(channel.legs.map((l) => [l.fabric, l.group]), [
    ['red', '239.10.1.7'],
    ['blue', '239.10.2.7'],
  ]);
  // …and the copy carries pool addresses of the target domain.
  assert.equal(channel.allocation!.groups.red, '239.200.0.1');
  assert.match(channel.senderSdp!, /c=IN IP4 239\.200\.0\.1\/64/);
  assert.ok(!channel.senderSdp!.includes('239.10.1.7'));

  // NAT is programmed from the source domain's interface into the target domain's.
  const red = drivers.red.applied.get(`${channel.id}:red`)!;
  assert.ok(red.includes('ip nat destination static 239.10.1.7 239.200.0.1 group 100'));
  assert.ok(red.includes('interface Vlan101'));
  assert.ok(red.includes('interface Vlan901'));

  // The copy is published in the partner registry, with the origin's label.
  const sender = partner.posts.find((p) => p.type === 'sender');
  assert.ok(sender, 'the copy must be registered in the partner registry');
  assert.equal(sender!.data.label, 'CAM07 Video');
  assert.equal(internal.posts.filter((p) => p.type === 'sender').length, 0);

  // No IS-05 anywhere — a sender copy drives nothing.
  assert.equal(internal.patches.length + partner.patches.length, 0);
});

test('a proxy receiver drives the original receiver over IS-05', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const proxyId = 'proxy-rx-1';
  const { engine, cfg, drivers } = await build(internal, partner, dir, {
    mirrors: [
      {
        id: mirrorId,
        kind: 'receiver',
        deviceId: 'dev1',
        registryId: 'regA',
        originId: ORIGIN_RECEIVER,
        originDeviceId: ORIGIN_DEVICE,
        originLabel: 'MON03',
        enabled: true,
      },
    ],
    receivers: [
      {
        id: proxyId,
        label: 'Proxy MON03',
        deviceId: 'dev1',
        format: 'video',
        enabled: true,
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId },
      },
    ],
  });
  cfg.devices[0]!.receiverIds = [proxyId];

  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  // The proxy is a normal virtual receiver in the source domain.
  assert.ok(internal.posts.some((p) => p.type === 'receiver' && p.data.label === 'Proxy MON03'));

  const channel = await engine.activate(proxyId, {
    sender_id: 'local-sender',
    master_enable: true,
    transport_file: { data: SDP, type: 'application/sdp' },
    transport_params: [{}, {}],
  });

  assert.equal(channel.state, 'active');
  assert.equal(channel.remoteReceiver?.connected, true, channel.remoteReceiver?.error ?? '');
  // The device lookup is downgraded too: a v1.2-registered device is a 404 at plain v1.3.
  assert.ok(partner.queries.some((u) => u.includes(`/devices/${ORIGIN_DEVICE}?query.downgrade=v1.0`)), partner.queries.join(' | '));
  assert.equal(drivers.red.applied.size, 1, 'NAT is programmed for a proxy too');

  // The original receiver was patched with our published sender and the rewritten SDP.
  assert.equal(partner.patches.length, 1);
  const patch = partner.patches[0]!;
  assert.equal(patch.receiverId, ORIGIN_RECEIVER);
  assert.equal(patch.body.master_enable, true);
  assert.equal((patch.body.activation as { mode: string }).mode, 'activate_immediate');
  const publishedSender = partner.posts.find((p) => p.type === 'sender')!;
  assert.equal(patch.body.sender_id, publishedSender.id, 'it must subscribe to the sender we published');
  const sdp = (patch.body.transport_file as { data: string }).data;
  assert.match(sdp, /c=IN IP4 239\.200\.0\.1\/64/);
  assert.ok(!sdp.includes('239.10.1.7'), 'the remote receiver must get the translated addresses');

  // Teardown releases the original receiver before our sender disappears.
  partner.deletes.length = 0;
  await engine.deactivate(proxyId);
  assert.equal(partner.patches.length, 2);
  assert.equal(partner.patches[1]!.body.master_enable, false);
  assert.equal(partner.patches[1]!.body.sender_id, null);
  assert.ok(partner.deletes.some((u) => u.includes('/senders/')));
  assert.equal(drivers.red.applied.size, 0);
});

test('a proxy stays usable when the original receiver refuses the patch', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const proxyId = 'proxy-rx-2';
  const { engine } = await build(internal, partner, dir, {
    receivers: [
      {
        id: proxyId,
        label: 'Proxy Unreachable',
        deviceId: 'dev1',
        format: 'video',
        enabled: true,
        // Points at a registry that is not configured — the IS-05 step must fail.
        proxyFor: { registryId: 'nope', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId: 'm' },
      },
    ],
  });
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const channel = await engine.activate(proxyId, {
    sender_id: null,
    master_enable: true,
    transport_file: { data: SDP, type: 'application/sdp' },
    transport_params: [{}, {}],
  });

  // The stream exists and is published; only the remote receiver did not take it.
  assert.equal(channel.state, 'active');
  assert.equal(channel.remoteReceiver?.connected, false);
  assert.match(channel.remoteReceiver!.error!, /not enabled/);
  assert.ok(partner.posts.some((p) => p.type === 'sender'));
});

test('an unreachable origin is fetched once, not every reconcile', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, state } = await build(internal, partner, dir, {
    mirrors: [
      {
        id: mirrorId,
        kind: 'sender',
        deviceId: 'dev1',
        registryId: 'int',
        originId: ORIGIN_SENDER,
        originDeviceId: ORIGIN_DEVICE,
        originLabel: 'CAM07 Video',
        enabled: true,
      },
    ],
  });
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  // The end device's connection API is down.
  internal.manifestDown = true;
  await engine.start();
  await engine.reconcile();
  const afterFirst = internal.manifestHits;
  assert.ok(afterFirst >= 1, 'the origin must have been tried');

  // The reconciler runs every 30 s. It used to fetch the manifest again each time, because
  // a failure before the channel existed left nothing behind to say "leave this alone".
  await engine.reconcile();
  await engine.reconcile();
  assert.equal(internal.manifestHits, afterFirst, 'an end device must not be polled');

  const channel = state.current.channels.find((c) => c.mirrorId === mirrorId)!;
  assert.equal(channel.state, 'failed');
  assert.match(channel.error!, /cannot read the original sender/);

  // Retry once it is back.
  internal.manifestDown = false;
  const rebuilt = await engine.copySender(mirrorId);
  assert.equal(rebuilt.state, 'active');
});

test('a sender copy is shared only where it was given, and moves when that changes', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const partnerB = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      {
        id: mirrorId,
        kind: 'sender',
        deviceId: 'dev1',
        registryId: 'int',
        originId: ORIGIN_SENDER,
        originDeviceId: ORIGIN_DEVICE,
        originLabel: 'CAM07 Video',
        enabled: true,
        // Not one the bridge publishes into: a copy may be shared beyond it.
        registries: ['regB'],
      },
    ],
  });
  cfg.registries.push({ id: 'regB', label: 'Partner B', domainId: 'partnerA', mode: 'manual', ip: partnerB.ip, port: partnerB.port, version: 'v1.3', enabled: true });
  t.after(async () => {
    await engine.stop();
    for (const s of [internal, partner, partnerB]) s.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const channel = await engine.copySender(mirrorId);
  assert.deepEqual(channel.publishedIn, ['regB']);
  assert.ok(partnerB.posts.some((p) => p.type === 'sender'), 'shared in Partner B');
  assert.ok(partnerB.posts.some((p) => p.type === 'node') && partnerB.posts.some((p) => p.type === 'device'), 'with its node and device');
  assert.equal(partner.posts.filter((p) => p.type === 'sender').length, 0, 'not in Partner A');
  assert.deepEqual(engine.mirrorRegistries(cfg.mirrors[0]!), { chosen: ['regB'], choices: ['regA', 'regB'] });

  // Re-shared into A only: it leaves B and appears in A, the stream untouched.
  const groups = channel.allocation!.groups;
  cfg.mirrors[0]!.registries = ['regA'];
  await engine.applyMirrorChange(mirrorId);
  assert.ok(partnerB.deletes.some((u) => u.includes('/senders/')), 'removed from Partner B');
  assert.ok(partner.posts.some((p) => p.type === 'sender'), 'now in Partner A');
  assert.deepEqual(engine.channels()[0]!.allocation!.groups, groups, 'the NAT is not rebuilt');

  // A rename reaches the registry as a new version of the same sender.
  cfg.mirrors[0]!.label = 'Studio feed 1';
  await engine.applyMirrorChange(mirrorId);
  assert.equal(partner.posts.filter((p) => p.type === 'sender').at(-1)!.data.label, 'Studio feed 1');
});

test('a receiver proxy is offered only in the source registries it was given', async (t) => {
  const internal = await startStub();
  const internal2 = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      {
        id: mirrorId,
        kind: 'receiver',
        deviceId: 'dev1',
        registryId: 'regA',
        originId: ORIGIN_RECEIVER,
        originDeviceId: ORIGIN_DEVICE,
        originLabel: 'MON03',
        enabled: true,
        registries: ['int2'],
      },
    ],
    receivers: [
      {
        id: 'proxy-rx',
        label: 'Proxy MON03',
        deviceId: 'dev1',
        format: 'video',
        enabled: true,
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId },
      },
      { id: 'plain-rx', label: 'RX 1', deviceId: 'dev1', format: 'video', enabled: true },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy-rx', 'plain-rx'];
  cfg.registries.push({ id: 'int2', label: 'internal 2', domainId: 'internal', mode: 'manual', ip: internal2.ip, port: internal2.port, version: 'v1.3', enabled: true });
  t.after(async () => {
    await engine.stop();
    for (const s of [internal, internal2, partner]) s.server.close();
    await rm(dir, { recursive: true, force: true });
  });

  await engine.start();
  const labels = (s: Stub) => s.posts.filter((p) => p.type === 'receiver').map((p) => p.data.label);
  assert.deepEqual(labels(internal2).sort(), ['Proxy MON03', 'RX 1']);
  // A plain virtual receiver still goes everywhere; only the proxy is restricted.
  assert.deepEqual(labels(internal), ['RX 1']);
});

test('copies run away from the registry they come from — the bridge has no direction', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const senderCopy = randomUUID();
  const receiverCopy = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      // A partner sender, copied into the internal domain.
      { id: senderCopy, kind: 'sender', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', enabled: true },
      // An internal receiver, proxied into the partner domain.
      { id: receiverCopy, kind: 'receiver', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', enabled: true },
    ],
    receivers: [
      {
        id: 'proxy-back',
        label: 'Proxy MON03',
        deviceId: 'dev1',
        format: 'video',
        enabled: true,
        side: 'partnerA',
        proxyFor: { registryId: 'int', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId: receiverCopy },
      },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy-back'];
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();

  const channel = await engine.copySender(senderCopy);
  assert.equal(channel.sourceDomain, 'partnerA');
  assert.equal(channel.targetDomain, 'internal');
  assert.equal(channel.allocation!.domainId, 'internal');
  assert.ok(internal.posts.some((p) => p.type === 'sender' && p.data.label === 'CAM07 Video'), 'published internally');
  assert.equal(partner.posts.filter((p) => p.type === 'sender').length, 0);
  assert.deepEqual(engine.mirrorRegistries(cfg.mirrors[0]!).choices, ['int']);

  // The proxy is offered at the partner, and driving it patches the internal original.
  assert.ok(partner.posts.some((p) => p.type === 'receiver' && p.data.label === 'Proxy MON03'));
  assert.equal(internal.posts.filter((p) => p.type === 'receiver').length, 0);
  const proxied = await engine.activate('proxy-back', {
    sender_id: 'partner-sender',
    master_enable: true,
    transport_file: { data: SDP, type: 'application/sdp' },
    transport_params: [{}, {}],
  });
  assert.equal(proxied.targetDomain, 'internal');
  assert.equal(proxied.remoteReceiver?.connected, true, proxied.remoteReceiver?.error ?? '');
  assert.equal(internal.patches.at(-1)!.receiverId, ORIGIN_RECEIVER);
});

test('grouping: a proxy joins the group of its node with its original role, and can be regrouped', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      {
        id: mirrorId, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_RECEIVER,
        originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', enabled: true,
        originGroupHint: 'Monitor wall:Video 1:device', originDeviceLabel: 'Foreign device',
      },
    ],
    receivers: [
      { id: 'proxy', label: 'Proxy MON03', deviceId: 'dev1', format: 'video', enabled: true, side: 'internal',
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId } },
      // A free receiver the operator put into a group of its own.
      { id: 'free-a', label: 'Cam 1 audio', deviceId: 'dev1', format: 'audio', enabled: true, side: 'internal', group: 'Cam 1' },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy', 'free-a'];
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();

  const tagOf = (posts: Stub['posts'], label: string) =>
    (posts.filter((p) => p.data.label === label).at(-1)?.data.tags as Record<string, string[]> | undefined)?.['urn:x-nmos:tag:grouphint/v1.0'];
  // The node's name, not the original's "Monitor wall": every port of the node shares one
  // group unless the operator says otherwise. The original's role is kept.
  assert.deepEqual(tagOf(internal.posts, 'Proxy MON03'), ['NMOS Federation:Video 1']);
  assert.deepEqual(tagOf(internal.posts, 'Cam 1 audio'), ['Cam 1:Audio 1'], 'role derived from the format');

  await engine.activate('proxy', {
    sender_id: 'local',
    master_enable: true,
    transport_file: { data: SDP, type: 'application/sdp' },
    transport_params: [{}, {}],
  });
  // The stream arriving for the original lives in its studio's device, not in the
  // proxy's group — that group describes the destination.
  const sender = partner.posts.filter((p) => p.type === 'sender').at(-1)!;
  assert.deepEqual(sender.data.tags, {}, 'no destination group on the arriving stream');

  // The operator regroups the proxy: the new name, the original's role.
  cfg.receivers[0]!.group = 'Gallery';
  await engine.syncRegistries();
  assert.deepEqual(tagOf(internal.posts, 'Proxy MON03'), ['Gallery:Video 1']);
});

test('a changed SDP on the original updates its copy in place — addresses and NAT group stay', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, drivers } = await build(internal, partner, dir, {
    mirrors: [{ id: mirrorId, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', enabled: true }],
  });
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  const first = await engine.copySender(mirrorId);
  assert.equal(first.originVersion, '100:0');
  const groups = structuredClone(first.allocation!.groups);
  const natGroup = first.allocation!.natGroupId;
  const senderVersions = () => partner.posts.filter((p) => p.type === 'sender').map((p) => p.data.version);

  // 1) Only the o= line moves: nothing to do, nothing re-registered.
  internal.sdp = SDP.replace('o=- 99 99', 'o=- 99 100');
  internal.senderVersion = '101:0';
  const before = senderVersions().length;
  const same = await engine.followOrigin(mirrorId);
  assert.equal(same.originVersion, '101:0');
  assert.equal(senderVersions().length, before, 'no new sender version for an unchanged stream');

  // 2) The format changes (50 → 25 fps): updated in place, a new sender version, the
  //    published addresses and the NAT rules untouched.
  internal.sdp = SDP.replaceAll('exactframerate=50', 'exactframerate=25');
  internal.senderVersion = '102:0';
  const programmedBefore = structuredClone([...drivers.red.applied.values()]);
  const updated = await engine.followOrigin(mirrorId);
  assert.deepEqual(updated.allocation!.groups, groups);
  assert.equal(updated.allocation!.natGroupId, natGroup);
  assert.match(updated.senderSdp!, /exactframerate=25/);
  assert.match(updated.senderSdp!, /c=IN IP4 239\.200\.0\.1\/64/, 'still the same published group');
  assert.deepEqual([...drivers.red.applied.values()], programmedBefore, 'no switch change for a format change');
  assert.equal(senderVersions().length, before + 1, 'the copy is re-registered with a new version');
  const flow = partner.posts.filter((p) => p.type === 'flow').at(-1)!;
  assert.deepEqual(flow.data.grain_rate, { numerator: 25, denominator: 1 }, 'the flow follows the essence');

  // 3) The original moves to another multicast group: NAT is reprogrammed for the new
  //    ingress, the copy's own address stays.
  internal.sdp = SDP.replaceAll('239.10.1.7', '239.10.1.77');
  internal.senderVersion = '103:0';
  const moved = await engine.followOrigin(mirrorId);
  assert.deepEqual(moved.allocation!.groups, groups);
  const red = drivers.red.applied.get(`${moved.id}:red`)!;
  assert.ok(red.includes('ip nat destination static 239.10.1.77 239.200.0.1 group 100'), red.join('\n'));
  assert.ok(!red.some((c) => c.includes('239.10.1.7 ')), 'the old ingress rule is gone');
});

test('the registry reports a change to the original and the copy follows by itself', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  // The query API subscription: a WebSocket the "registry" pushes sender changes into.
  const wsApp = Fastify();
  await wsApp.register(fastifyWebsocket);
  const sockets = new Set<{ send(data: string): void; on(ev: 'close', fn: () => void): void }>();
  wsApp.get('/ws', { websocket: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await wsApp.listen({ port: 0, host: '127.0.0.1' });
  internal.wsHref = `ws://127.0.0.1:${(wsApp.server.address() as { port: number }).port}/ws`;

  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, state } = await build(internal, partner, dir, {
    mirrors: [{ id: mirrorId, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', enabled: true }],
  });
  t.after(async () => {
    await engine.stop();
    await wsApp.close();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  await engine.copySender(mirrorId);
  const until = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(cond(), what);
  };
  await until(() => sockets.size === 1, 'the engine subscribed to the origin registry');
  const push = (version: string) => {
    const grain = { grain_type: 'event', grain: { topic: '/senders/', data: [{ path: ORIGIN_SENDER, pre: { id: ORIGIN_SENDER, version: '100:0' }, post: { id: ORIGIN_SENDER, version } }] } };
    for (const s of sockets) s.send(JSON.stringify(grain));
  };
  const channel = () => state.channelFor(`mirror-${mirrorId}`)!;

  // Same version as the copy was built from: no manifest read at all.
  const hits = internal.manifestHits;
  push('100:0');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(internal.manifestHits, hits, 'an unchanged original is not read');

  // A new version with a new SDP: the copy follows.
  internal.sdp = SDP.replaceAll('exactframerate=50', 'exactframerate=25');
  internal.senderVersion = '101:0';
  push('101:0');
  await until(() => /exactframerate=25/.test(channel().senderSdp ?? ''), 'the copy took the new SDP');
  assert.equal(channel().originVersion, '101:0');
  assert.ok(partner.posts.filter((p) => p.type === 'sender').at(-1)!.data.version, 'and was re-registered');
});

test('an original that comes back under new ids is found again, and its copy follows', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [{ id: mirrorId, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', originDeviceLabel: 'Foreign device', enabled: true }],
  });
  cfg.nat.enabled = false; // as in the lab: without NAT the copy publishes the original's groups
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  await engine.copySender(mirrorId);
  const queryOf = (id: string) => engine.queryClient(id);

  // Nothing changed: nothing to re-bind (its caps, never read before, are merely recorded).
  const first = await rebindMirrors(cfg, queryOf);
  assert.deepEqual([first.rebound, first.missing, first.recovered], [[], [], []]);

  // The device restarts with new ids — and new multicast groups.
  internal.senderId = randomUUID();
  internal.deviceId = randomUUID();
  internal.sdp = SDP.replaceAll('239.10.1.7', '239.10.1.70').replaceAll('239.10.2.7', '239.10.2.70');
  const result = await rebindMirrors(cfg, queryOf);
  assert.equal(result.rebound.length, 1);
  assert.equal(cfg.mirrors[0]!.originId, internal.senderId);
  assert.equal(cfg.mirrors[0]!.originDeviceId, internal.deviceId);

  // The copy then re-reads its new original: the published SDP carries the new groups.
  const channel = await engine.followOrigin(mirrorId);
  assert.match(channel.senderSdp!, /c=IN IP4 239\.10\.1\.70\//);

  // Gone without a replacement: marked, not re-bound to something else.
  internal.deviceLabel = 'Some other box';
  const gone = { ...cfg.mirrors[0]!, originId: randomUUID() };
  cfg.mirrors[0] = gone;
  const missing = await rebindMirrors(cfg, queryOf);
  assert.equal(missing.rebound.length, 0);
  assert.equal(missing.missing.length, 1);
  assert.match(cfg.mirrors[0]!.originMissing!.reason, /nothing named/);
});

test('copies go offline with their original and come back with it — same id, same address', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const senderCopy = randomUUID();
  const proxyCopy = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      { id: senderCopy, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', originDeviceLabel: 'Foreign device', enabled: true },
      { id: proxyCopy, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', originDeviceLabel: 'Foreign device', enabled: true },
    ],
    receivers: [
      { id: 'proxy', label: 'Proxy MON03', deviceId: 'dev1', format: 'video', enabled: true, side: 'internal',
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId: proxyCopy } },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy'];
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  const first = await engine.copySender(senderCopy);
  const senderId = engine.senderNmosId(`mirror-${senderCopy}`);
  const proxyId = engine.receiverNmosId('proxy');
  const queryOf = (id: string) => engine.queryClient(id);
  const published = () => ({
    sender: engine.domainResources('partnerA').senders.some((s) => s.id === senderId),
    proxy: engine.domainResources('internal').receivers.some((r) => r.id === proxyId),
  });
  assert.deepEqual(published(), { sender: true, proxy: true });

  // Both originals' devices go offline: the registries drop them.
  internal.senderId = randomUUID();
  internal.deviceLabel = 'gone';
  partner.receiverId = randomUUID();
  partner.deviceLabel = 'gone';
  const off = await rebindMirrors(cfg, queryOf);
  assert.equal(off.missing.length, 2);
  partner.deletes.length = 0;
  internal.deletes.length = 0;
  await engine.syncRegistries();
  assert.deepEqual(published(), { sender: false, proxy: false }, 'offline with their originals');
  assert.ok(partner.deletes.some((u) => u.endsWith(`/senders/${senderId}`)), 'the sender copy is withdrawn');
  assert.ok(internal.deletes.some((u) => u.endsWith(`/receivers/${proxyId}`)), 'the proxy is withdrawn');
  assert.equal(engine.channels().find((c) => c.receiverId === `mirror-${senderCopy}`)?.state, 'active', 'the channel itself stays');

  // They come back.
  internal.senderId = ORIGIN_SENDER;
  internal.deviceLabel = 'Foreign device';
  partner.receiverId = ORIGIN_RECEIVER;
  partner.deviceLabel = 'Foreign device';
  const on = await rebindMirrors(cfg, queryOf);
  assert.equal(on.recovered.length, 2);
  await engine.syncRegistries();
  assert.deepEqual(published(), { sender: true, proxy: true }, 'back with them');
  const again = engine.channels().find((c) => c.receiverId === `mirror-${senderCopy}`)!;
  assert.deepEqual(again.allocation!.groups, first.allocation!.groups, 'at the same address');
});

test('a copy is switched off with its original sender, and cannot be switched on by a controller', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, cfg, state } = await build(internal, partner, dir, {
    mirrors: [{ id: mirrorId, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', enabled: true }],
  });
  // The node API where the copy appears.
  const nodeApi = Fastify({ routerOptions: { ignoreTrailingSlash: true } });
  acceptEmptyJson(nodeApi);
  registerNodeApi(nodeApi, cfg.domains[1]!, engine, state);
  t.after(async () => {
    await nodeApi.close();
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  await engine.copySender(mirrorId);
  const senderId = engine.senderNmosId(`mirror-${mirrorId}`);
  const base = `/x-nmos/connection/v1.1/single/senders/${senderId}`;
  const active = async () => (await nodeApi.inject({ method: 'GET', url: `${base}/active` })).json() as { master_enable: boolean; transport_params: { rtp_enabled: boolean }[] };
  const registered = () => partner.posts.filter((p) => p.type === 'sender').at(-1)!.data.subscription as { active: boolean };
  assert.equal((await active()).master_enable, true);
  assert.equal(registered().active, true);

  // The original is switched off — and, like many devices, then serves no transport file.
  internal.senderActive = false;
  internal.manifestDown = true;
  internal.senderVersion = '200:0';
  await engine.followOrigin(mirrorId);
  assert.equal(registered().active, false, 'the registry shows the copy inactive (greyed out in a controller)');
  assert.equal((await active()).master_enable, false);
  assert.equal((await active()).transport_params[0]!.rtp_enabled, false);
  const res = await nodeApi.inject({ method: 'PATCH', url: `${base}/staged`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ master_enable: true, activation: { mode: 'activate_immediate' } }) });
  assert.equal(res.statusCode, 423, 'a controller cannot switch the copy on');
  assert.equal(engine.channels()[0]!.state, 'active', 'the channel and its address stay');

  // Switched on again at the original: the copy follows.
  internal.senderActive = true;
  internal.manifestDown = false;
  internal.senderVersion = '201:0';
  await engine.followOrigin(mirrorId);
  assert.equal(registered().active, true);
  assert.equal((await active()).master_enable, true);
});

test('the sender a connected proxy publishes is named after where it comes from, not after the proxy', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const mirrorId = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [{ id: mirrorId, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', enabled: true }],
    receivers: [
      { id: 'proxy', label: '1 PIP 2', deviceId: 'dev1', format: 'video', enabled: true, side: 'internal',
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId } },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy'];
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  const conn = (senderId: string) => ({ sender_id: senderId, master_enable: true, transport_file: { data: SDP, type: 'application/sdp' }, transport_params: [{}, {}] });
  const lastLabel = () => partner.posts.filter((p) => p.type === 'sender').at(-1)!.data.label;
  const lastDevice = () => {
    const devId = partner.posts.filter((p) => p.type === 'sender').at(-1)!.data.device_id;
    return partner.posts.filter((p) => p.type === 'device' && p.id === devId).at(-1)?.data.label;
  };

  await engine.activate('proxy', conn(ORIGIN_SENDER));
  // Named after its feeding sender, in a device named after where it comes from — here
  // not attributed to a controller, so the source domain.
  assert.equal(lastLabel(), 'CAM07 Video');
  assert.equal(lastDevice(), 'internal');
  // A sender the registry does not know.
  await engine.activate('proxy', conn(randomUUID()));
  assert.equal(lastLabel(), 'unknown source');
});

test('streams arriving through proxies sit in a device named after the registry their source is in', async (t) => {
  const internal = await startStub();
  const studio = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const m1 = randomUUID();
  const m2 = randomUUID();
  const proxy = (id: string, label: string, mirrorId: string) => ({
    id, label, deviceId: 'dev1', format: 'video' as const, enabled: true, side: 'internal',
    proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId },
  });
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      { id: m1, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', enabled: true },
      { id: m2, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: randomUUID(), originDeviceId: ORIGIN_DEVICE, originLabel: 'MON04', enabled: true },
    ],
    receivers: [proxy('p1', '1 PIP 2', m1), proxy('p2', '1 PIP 3', m2)],
  });
  cfg.devices[0]!.receiverIds = ['p1', 'p2'];
  // A second registry on the source side, "Studio1", the only one holding the source.
  cfg.registries.push({ id: 'st1', label: 'Studio1', domainId: 'internal', mode: 'manual', ip: studio.ip, port: studio.port, version: 'v1.3', enabled: true });
  internal.senderId = randomUUID();
  t.after(async () => {
    await engine.stop();
    for (const s of [internal, studio, partner]) s.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  const conn = { sender_id: ORIGIN_SENDER, master_enable: true, transport_file: { data: SDP, type: 'application/sdp' }, transport_params: [{}, {}] };
  await engine.activate('p1', conn);
  await engine.activate('p2', conn);

  const res = engine.domainResources('partnerA');
  const studioDevice = res.devices.find((d) => d.label === 'Studio1')!;
  assert.ok(studioDevice, "a device named after the source's registry");
  assert.equal(studioDevice.senders.length, 2, 'both streams in it');
  assert.ok(res.senders.filter((s) => studioDevice.senders.includes(s.id)).every((s) => s.label === 'CAM07 Video'), 'named after their source');
  assert.equal(res.devices.find((d) => d.id === engine.deviceId('dev1'))!.senders.length, 0, "the proxies' device no longer carries them");
  const devPost = partner.posts.findIndex((p) => p.type === 'device' && p.data.label === 'Studio1');
  const senderPost = partner.posts.findIndex((p) => p.type === 'sender' && p.data.device_id === studioDevice.id);
  assert.ok(devPost >= 0 && senderPost > devPost, 'the device is registered before its senders');

  // A source in several registries (a copy in every studio): the registry the proxy is
  // offered in decides; when that does not narrow it, the domain.
  internal.senderId = ORIGIN_SENDER;
  await engine.activate('p1', conn);
  assert.ok(engine.domainResources('partnerA').devices.some((d) => d.label === 'internal' && d.senders.length === 1), 'ambiguous: the domain');
  cfg.mirrors[0]!.registries = ['st1'];
  await engine.activate('p1', conn);
  assert.equal(engine.domainResources('partnerA').devices.find((d) => d.label === 'Studio1')!.senders.length, 2, 'offered only in Studio1: Studio1');
});

test('a sender passing a stream through unchanged says whose stream it is — the copy, and a copy routed back', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const copyId = randomUUID();
  const proxyMirror = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      // ORIGIN_SENDER copied from internal into partnerA…
      { id: copyId, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', enabled: true },
      // …and a partner-side proxy for an internal receiver, to route that copy back.
      { id: proxyMirror, kind: 'receiver', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', enabled: true },
    ],
    receivers: [
      { id: 'back', label: 'Proxy MON03', deviceId: 'dev1', format: 'video', enabled: true, side: 'partnerA',
        proxyFor: { registryId: 'int', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId: proxyMirror } },
    ],
  });
  cfg.devices[0]!.receiverIds = ['back'];
  cfg.bridges[0]!.nat = false; // the SDP passes through: same multicast as the original
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  const ALIAS = 'urn:x-nmos-federation:alias-of';
  const copy = await engine.copySender(copyId);
  const copySenderId = engine.senderNmosId(`mirror-${copyId}`);
  const tagOf = (posts: Stub['posts'], id: string) => (posts.filter((p) => p.type === 'sender' && p.id === id).at(-1)!.data.tags as Record<string, string[]>)[ALIAS];
  assert.deepEqual(tagOf(partner.posts, copySenderId), [ORIGIN_SENDER], 'the copy is the original\'s stream');

  // Studio side routes the copy onto the proxy: the stream arriving back internally is
  // the copy's — and so the original's — stream.
  await engine.activate('back', { sender_id: copySenderId, master_enable: true, transport_file: { data: copy.senderSdp!, type: 'application/sdp' }, transport_params: [{}, {}] });
  assert.deepEqual(tagOf(internal.posts, engine.senderNmosId('back')), [copySenderId, ORIGIN_SENDER], 'the whole chain');

  // With NAT the copy has a multicast of its own: nothing to declare.
  cfg.bridges[0]!.nat = true;
  await engine.copySender(copyId); // rebuilt with an allocation
  assert.equal(tagOf(partner.posts, copySenderId), undefined);
});

test('copies carry their original\'s capabilities, and follow when they change', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const proxyMirror = randomUUID();
  const senderCopy = randomUUID();
  const constrained = {
    media_types: ['video/raw'],
    constraint_sets: [{ 'urn:x-nmos:cap:format:frame_width': { enum: [1920] }, 'urn:x-nmos:cap:format:frame_height': { enum: [1080] } }],
  };
  partner.receiverCaps = constrained;
  internal.senderCaps = { media_types: ['video/raw'] };
  const { engine, cfg } = await build(internal, partner, dir, {
    mirrors: [
      { id: proxyMirror, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', originDeviceLabel: 'Foreign device', enabled: true },
      { id: senderCopy, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', originDeviceLabel: 'Foreign device', enabled: true },
    ],
    receivers: [
      { id: 'proxy', label: 'Proxy MON03', deviceId: 'dev1', format: 'video', enabled: true, side: 'internal',
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId: proxyMirror } },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy'];
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  // As the startup pass does for copies that have none recorded.
  const { readOrigin } = await import('./rebind.js');
  await engine.start();
  for (const m of cfg.mirrors) Object.assign(m, await readOrigin(engine.queryClient(m.registryId)!, m));
  await engine.syncRegistries();
  await engine.copySender(senderCopy);
  const lastOf = (posts: Stub['posts'], type: string) => posts.filter((p) => p.type === type).at(-1)!.data.caps;
  assert.deepEqual(lastOf(internal.posts, 'receiver'), constrained, 'the proxy can take what the original can');
  assert.deepEqual(lastOf(partner.posts, 'sender'), { media_types: ['video/raw'] }, 'the sender copy says what the original says');

  // The device changes what it can take: within the next pass the proxy follows.
  partner.receiverCaps = { media_types: ['video/raw', 'video/jxsv'] };
  const res = await rebindMirrors(cfg, (id) => engine.queryClient(id));
  assert.deepEqual(res.capsChanged, [proxyMirror]);
  await engine.syncRegistries();
  assert.deepEqual(lastOf(internal.posts, 'receiver'), { media_types: ['video/raw', 'video/jxsv'] });
});

test('IS-13: copies and proxies are annotatable, what is named after its source is not', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const copyId = randomUUID();
  const proxyMirror = randomUUID();
  const { engine, cfg } = await build(internal, partner, dir, {
    bridges: [{ id: 'b1', label: 'NMOS Federation', domains: ['internal', 'partnerA'], registries: ['regA'], nat: false, enabled: true }],
    mirrors: [
      { id: copyId, kind: 'sender', deviceId: 'dev1', registryId: 'int', originId: ORIGIN_SENDER, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', enabled: true },
      { id: proxyMirror, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', enabled: true },
    ],
    receivers: [
      { id: 'proxy', label: 'Proxy MON03', deviceId: 'dev1', format: 'video', enabled: true, side: 'internal',
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId: proxyMirror } },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy'];
  t.after(async () => {
    await engine.stop();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  await engine.copySender(copyId);
  await engine.activate('proxy', { sender_id: ORIGIN_SENDER, master_enable: true, transport_file: { data: SDP, type: 'application/sdp' }, transport_params: [{}, {}] });

  const copySender = engine.senderNmosId(Engine.mirrorKey(copyId));
  assert.deepEqual(engine.annotationTarget('sender', copySender), { type: 'mirror', id: copyId });
  assert.deepEqual(engine.annotationTarget('receiver', engine.receiverNmosId('proxy')), { type: 'receiver', id: 'proxy' });

  // The stream arriving through the proxy: its device and sender are derived.
  const res = engine.domainResources('partnerA');
  const arrival = res.devices.find((d) => d.id !== engine.deviceId('dev1') && d.senders.length)!;
  assert.ok('refused' in engine.annotationTarget('device', arrival.id)!);
  assert.ok('refused' in engine.annotationTarget('sender', arrival.senders[0]!)!);

  // A copy's description and tags reach IS-04; our alias tag wins over a user tag.
  const mirror = cfg.mirrors.find((m) => m.id === copyId)!;
  mirror.description = 'from the truck';
  mirror.tags = { 'urn:x-nmos:tag:user:truck': ['OB1'], 'urn:x-nmos-federation:alias-of': ['nope'] };
  const sender = engine.domainResources('partnerA').senders.find((s) => s.id === copySender)!;
  assert.equal(sender.description, 'from the truck');
  assert.deepEqual(sender.tags['urn:x-nmos:tag:user:truck'], ['OB1']);
  assert.deepEqual(sender.tags['urn:x-nmos-federation:alias-of'], [ORIGIN_SENDER]);
});

test('a proxy follows its original receiver when that is switched at its origin', async (t) => {
  const internal = await startStub();
  const partner = await startStub();
  const wsApp = Fastify();
  await wsApp.register(fastifyWebsocket);
  const sockets = new Set<{ send(data: string): void; on(ev: 'close', fn: () => void): void }>();
  wsApp.get('/ws', { websocket: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await wsApp.listen({ port: 0, host: '127.0.0.1' });
  partner.wsHref = `ws://127.0.0.1:${(wsApp.server.address() as { port: number }).port}/ws`;
  // A sender at the partner, copied into our domain — what the original gets switched to.
  partner.senderId = randomUUID();

  const dir = await mkdtemp(join(tmpdir(), 'nmos-mirror-'));
  const proxyMirror = randomUUID();
  const copyId = randomUUID();
  const { engine, cfg, state } = await build(internal, partner, dir, {
    mirrors: [
      { id: proxyMirror, kind: 'receiver', deviceId: 'dev1', registryId: 'regA', originId: ORIGIN_RECEIVER, originDeviceId: ORIGIN_DEVICE, originLabel: 'MON03', enabled: true },
      { id: copyId, kind: 'sender', deviceId: 'dev1', registryId: 'regA', originId: partner.senderId, originDeviceId: ORIGIN_DEVICE, originLabel: 'CAM07 Video', enabled: true },
    ],
    receivers: [
      { id: 'proxy', label: 'Proxy MON03', deviceId: 'dev1', format: 'video', enabled: true, side: 'internal',
        proxyFor: { registryId: 'regA', receiverId: ORIGIN_RECEIVER, deviceId: ORIGIN_DEVICE, mirrorId: proxyMirror } },
    ],
  });
  cfg.devices[0]!.receiverIds = ['proxy'];
  t.after(async () => {
    await engine.stop();
    await wsApp.close();
    internal.server.close();
    partner.server.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.start();
  await engine.copySender(copyId);
  const conn = { sender_id: ORIGIN_SENDER, master_enable: true, transport_file: { data: SDP, type: 'application/sdp' }, transport_params: [{}, {}] };
  state.connection('proxy').active = structuredClone(conn);
  await engine.activate('proxy', conn);
  assert.equal(partner.patches.length, 1, 'the original was driven through the proxy');

  const until = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(cond(), what);
  };
  await until(() => sockets.size >= 1, 'subscribed');
  let v = 200;
  const original = (sender_id: string | null, active: boolean) => {
    const post = { id: ORIGIN_RECEIVER, version: `${v++}:0`, device_id: ORIGIN_DEVICE, subscription: { sender_id, active } };
    const grain = { grain_type: 'event', grain: { topic: '/receivers/', data: [{ path: ORIGIN_RECEIVER, pre: post, post }] } };
    for (const s of sockets) s.send(JSON.stringify(grain));
  };
  const proxy = () => state.connection('proxy').active;
  const ourReceiver = () => engine.domainResources('internal').receivers.find((r) => r.id === engine.receiverNmosId('proxy'))!;

  // Switching over through the proxy releases the original and drives it again; the feed
  // reports "off", then our sender. Both are passed on as they come — the channel stays.
  await engine.activate('proxy', conn);
  original(null, false);
  await until(() => !proxy().master_enable, 'the off in between is shown');
  assert.ok(state.channelFor('proxy'), 'but the channel is not touched by it');
  original(engine.senderNmosId('proxy'), true);
  await until(() => proxy().master_enable && proxy().sender_id === ORIGIN_SENDER, 'our sender again: the source it was switched to');
  assert.deepEqual(ourReceiver().subscription, { sender_id: ORIGIN_SENDER, active: true });
  const patchesBefore = partner.patches.length;

  // Switched at the origin to a sender we have a copy of: the proxy shows that copy.
  original(partner.senderId, true);
  const copySender = engine.senderNmosId(Engine.mirrorKey(copyId));
  await until(() => proxy().sender_id === copySender, 'the proxy shows the copy of the new sender');
  assert.equal(proxy().master_enable, true);
  assert.equal(state.channelFor('proxy'), undefined, 'its own channel is gone — nobody takes that stream');
  assert.equal(partner.patches.length, patchesBefore, 'the original is not touched: the origin decided');
  assert.deepEqual(ourReceiver().subscription, { sender_id: copySender, active: true });

  // To something we cannot name here: active, without a sender.
  original(randomUUID(), true);
  await until(() => proxy().sender_id === null && proxy().master_enable, 'active, no sender');

  // Switched off through the proxy while it shows the origin's choice: the original is
  // released, as with any proxy.
  await engine.switchOff('proxy');
  assert.equal(partner.patches.length, patchesBefore + 1, 'released');
  assert.equal((partner.patches.at(-1)!.body as { master_enable?: boolean }).master_enable, false);

  // Switched off at the origin: the proxy is off.
  original(null, false);
  await until(() => !proxy().master_enable, 'the proxy is off');
  assert.deepEqual(ourReceiver().subscription, { sender_id: null, active: false });
  assert.equal(partner.patches.length, patchesBefore + 1, 'nothing sent back to the origin');

  // Switched through the proxy again: driven as before.
  await engine.activate('proxy', conn);
  assert.equal(partner.patches.length, patchesBefore + 2);
});
