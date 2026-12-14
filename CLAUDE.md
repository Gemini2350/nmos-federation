# CLAUDE.md — NMOS Federation

A gateway for exchanging individual signals between separate ST 2110 / NMOS systems.
Full concept: `docs/ARCHITECTURE.md` — look there for architecture questions instead
of reinventing them.

## In short

Virtual NMOS receivers live in one domain; connect a source to one and a virtual
sender with a rewritten SDP appears in another domain. The essence path runs over
multicast NAT on the switches (eAPI), red and blue separately, addresses handed out
in pairs from the target domain's pool (even = blue, odd = red).

**Domain** = a network with its own interface, its own pool and its own L3 interface
per switch. Exactly one internal, any number of external; 1..n registries per domain.
Several partners in the same network = one domain with several registries; partners
in separate networks = several domains.

## Layout

```
server/src/
  federation/engine.ts      orchestrator: state machine, registrations, reconcile
  federation/pool.ts        pair allocator + NatGroupAllocator
  federation/pools.ts       PoolManager: one pool per domain, NAT groups global
  federation/channel.ts     buildChannelPlan — pure plan derivation, no network
  federation/state.ts       persisted state: seed, channels, IS-05 states
  nmos/sdp.ts               SDP parsing (incl. rtpmap/fmtp) + group/source rewrite
  nmos/resources.ts         IS-04 resources, essence from SDP, deterministic UUIDv5
  nmos/registry-client.ts   IS-04 registration + heartbeat + DNS-SD
  nmos/query-client.ts      IS-04 query API, read-only — browsing a registry
  nmos/is05-client.ts       drives a FOREIGN receiver (receiver proxies)
  nmos/node-api.ts          IS-04 node API, IS-05 vRX/vTX, /transportfile
  nmos/listeners.ts         one node API listener per domain, kept in step with the settings
  nmos/control-proxy.ts     IS-12 / IS-08 of an original, proxied with ids translated
  nmos/annotation*.ts       IS-13: bridge node, devices, receivers, copies renamable from a controller
  federation/passthrough.ts when a device passes an original's controls through
  federation/device-copy.ts  a whole device 1:1: what it lacks, what is kept out
  federation/grouping.ts    natural grouping (BCP-002-01) per port
  federation/origin-watch.ts query-API subscriptions: copies follow their original's SDP
  switch/driver.ts          driver interface program/unprogram/readState
  switch/arista-eapi.ts     eAPI runCmds, command templates
  switch/mock.ts            logs only — federation testable without hardware
  tools/switch-preview.ts   prints a channel's EOS commands
  config/                   domains, registries, NAT, validation
  api/rest.ts               REST + WebSocket for the GUI
ui/                         Vue 3 + Vite: status, virtual devices (tiles → device page), settings
```

Everything is testable without hardware: `switch/mock.ts` logs the commands and
`engine.test.ts` drives the whole chain against a stub registry.

## Rules

- **IDs are persistent.** UUIDv5 from the node UUID plus a logical key. A container
  restart must not break a controller's bindings.
- **Addresses come from the TARGET domain's pool** — they must be valid in the
  network where the sender appears.
- **NAT group numbers are per switch, not per domain.** Hence a global allocator
  (`NatGroupAllocator`), never derived from the pool index.
- **Ingress = source domain, egress = target domain**, both interfaces on the same
  switch. There is no internal/external special case any more.
- **Teardown is the exact reverse of setup**, and the virtual sender is always
  unregistered *first* — otherwise someone connects to a stream that is already dead.
- **A registry that is down must not take a channel with it.** One client with its
  own heartbeat per registry; the reconciler catches up on what is missing.
- **Release pool entries only through the PoolManager**, never by editing state.
- **Switch commands belong in `switch/arista-eapi.ts`** and nowhere else.
- **Resources are validated against the real IS-04 schemas** in `nmos/schema.test.ts`,
  not just against a stub registry. The stub accepts anything; a strict registry
  rejected every resource with 400 while the suite was green. Touch a builder, run that
  test.
- **`registered` is in-memory only.** After a restart the software cannot unregister
  what it left in a registry, so `Engine.cleanupOrphans()` finds it through the query
  API instead. Within a run, removals work only because a registry client — and with it
  `registered` — **survives a settings save** when its registry did not change
  (`buildRegistryClients`). Rebuilding all clients on every save silently broke every
  removal in the GUI.
- **A client heartbeats exactly the nodes it registered.** Never hand it "all nodes of
  the domain": a registry left out of a bridge answers 404, which reads as a registry
  restart and re-registers everything every 5 s.
- **A bridge is the node, and it has no direction.** One id, registered in both its
  domains with that domain's address; a device is likewise one id appearing on both
  sides with its local children. There is no mirror resource. The direction belongs to
  each port: a vRX's `side`, or for a copy the domain of the registry it came from.
  "Source" and "target" are properties of a *channel*, never of a bridge.
- **The node is registered per bridge, independent of devices.** Otherwise an
  installation with registries but no devices registers nothing and heartbeats 404 in a
  loop.
- **A copy is a channel.** Sender copies and receiver proxies go through
  `Engine.runChannel`, the same path as an IS-05 activation — only the trigger and the
  source of the origin SDP differ. Do not grow a second pipeline for them.
- **Changing REST requests run one at a time** (`serializeWrites` in `api/rest.ts`).
  Every write handler copies the config, changes the copy and saves it; side by side
  they overwrote each other or collided on the temp file (4 of 5 quick renames failed
  with 400). Do not bypass the queue with a second write path.
- **IS-04 versions are strictly increasing** (`nmosVersion`). Millisecond clock stamps
  collided for two changes in one millisecond, and the second registration was skipped
  as "already registered at this version".
- **A failed IS-05 patch to a remote receiver does not fail the channel.** The stream
  is published and working; the miss is reported in `channel.remoteReceiver.error`.
- **The configuration is a provider, not a snapshot.** `Engine` receives
  `config: () => store.current`; a `store.save()` replaces the object. Holding the
  config by reference means never seeing settings changes — that exact bug made
  receivers created through the REST API vanish from the node API.
- **Two ports:** `port` (GUI/REST, 0.0.0.0) and `nmosPort` (node/connection API,
  bound per domain to that domain's IP). If two domains share an IP, the second takes
  the next free port and its `href` follows.
- **Node API listeners follow the configuration** (`nmos/listeners.ts`, synced on every
  settings save, before the registries). Bound only at start, a domain added in the GUI
  had no listener while its senders were registered with the default port — on a shared
  IP that is the other domain's listener, which answered 404 even for the transport file.
- **IS-13 writes go through the REST queue** (`PATCH /api/annotations/…`, reached from the
  node API via `inject`). Its Annotation API is per bridge node (`/x-nmos-bridge/<node>/…`)
  because one node API serves several bridges. Managed tags (group hint, alias) always win
  the tag merge; a group hint PATCH sets group/role instead of being stored as a tag.
- **"Virtual Device" is the GUI's word for a bridge.** Only user-facing text uses it; code,
  config keys and the REST API say `bridge`.
- **Every port is in a group, by default its node's** (`federation/grouping.ts`): the hint is
  `<bridge label>:<role>`, the role the original's or else the port's name. The original's
  *group* is not taken over — a mix of hinted and unhinted copies in one device showed up in
  a controller as the same device twice. Only a device copied 1:1 (`device.follows`) keeps
  its original's hints as they are, for the ports of that original.
- **A followed device never deletes copies on its own.** A registry cannot tell a restart
  from a deletion, so a missing port goes offline with the same id. Re-binding runs before
  following, or a port that only changed its id gets copied twice.
- **A proxy passes on its original receiver's state, never the reverse.** What the feed
  reports is shown as it comes (`followOriginReceiver`) — no timers. Only a foreign sender
  ends the channel: our own switch-over passes through "off", and tearing down on "off"
  killed the switch being made. Nothing is patched back to the origin.
- **The GUI has one look, in `ui/src/style.css`** (shared with AES67eleven, light only): one
  font family and four text styles — 17px title, 14px body, 12.5px grey secondary, 600 for
  names. No monospace, no capitals for headings, no grey by opacity, no colours outside the
  tokens. New views use the global classes (`card`, `tag`, `led`, `chip`, `kv`) rather than
  their own. A device's ports are one list (`ports.ts`), never a table per kind.
- **`.dockerignore` matters.** Without it the build context carries both
  `node_modules` trees and "load build context" takes minutes on a virtiofs-backed
  Docker host.

## Commands

```bash
cd server && npm install && npm test     # offline tests (pool, SDP, plan, engine)
cd server && npm run dev                 # backend with the mock switch
cd server && npm run switch:preview      # print a channel's EOS commands
cd ui && npm run dev                     # GUI dev server
docker compose up -d --build
curl -s localhost:8080/api/status        # registries, switches, pool usage
```

## Do not forget

Multicast NAT on Arista is platform dependent, and the target platform
(DCS-7060SX2, Tomahawk+) is not on Arista's NAT list. On the box the CLI **accepts**
`ip nat destination static`, but `show ip nat translation` stays **empty** — whether
it is programmed in hardware is decided by a traffic test. Until then the eAPI driver
does not count as proven. See `docs/ARCHITECTURE.md`, open point 1.
