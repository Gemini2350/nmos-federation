import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';

import { ConfigStore } from './config/store.js';
import { registriesOf } from './config/schema.js';
import { StateStore } from './federation/state.js';
import { PoolManager } from './federation/pools.js';
import { Engine } from './federation/engine.js';
import { registerNodeApi } from './nmos/node-api.js';
import { NodeApiListeners } from './nmos/listeners.js';
import type { Annotator } from './nmos/annotation-api.js';
import { registerRestApi } from './api/rest.js';
import { acceptEmptyJson } from './api/http.js';
import { AristaEapiDriver } from './switch/arista-eapi.js';
import { MockSwitchDriver } from './switch/mock.js';
import type { SwitchDriver } from './switch/driver.js';
import { FABRICS } from './types.js';
import { log } from './util/log.js';

const here = dirname(fileURLToPath(import.meta.url));


async function main() {
  const store = new ConfigStore();
  const cfg = await store.load();
  for (const issue of store.validate(cfg)) {
    (issue.level === 'error' ? log.error : log.warn)({}, `configuration: ${issue.message}`);
  }

  const state = new StateStore();
  await state.load();

  const drivers: Record<string, SwitchDriver> = {};
  for (const fabric of FABRICS) {
    const sw = cfg.nat.switches[fabric];
    drivers[fabric] = cfg.nat.driver === 'arista-eapi' ? new AristaEapiDriver(fabric, sw) : new MockSwitchDriver(fabric, sw);
  }

  const buildDrivers = (): Record<string, SwitchDriver> => {
    const out: Record<string, SwitchDriver> = {};
    for (const fabric of FABRICS) {
      const sw = store.current.nat.switches[fabric];
      out[fabric] = store.current.nat.driver === 'arista-eapi' ? new AristaEapiDriver(fabric, sw) : new MockSwitchDriver(fabric, sw);
    }
    return out;
  };

  const pools = new PoolManager(cfg.domains, cfg.nat.groupIdRange);
  const engine = new Engine({ config: () => store.current, state, pools, drivers });

  // --- NMOS APIs: one listener per domain on that domain's IP ---------------
  // IS-13 PATCHes arrive on the node APIs but change the configuration, so they go
  // through the REST write queue. The GUI app is created after the node APIs are bound;
  // until then a PATCH is answered 503.
  let restApp: FastifyInstance | null = null;
  const annotate: Annotator = async (kind, nmosId, patch) => {
    if (!restApp) return { status: 503, body: { code: 503, error: 'starting up', debug: null } };
    const res = await restApp.inject({ method: 'PATCH', url: `/api/annotations/${kind}/${encodeURIComponent(nmosId)}`, payload: patch });
    return { status: res.statusCode, body: res.json() };
  };

  const nodeApis = new NodeApiListeners(
    engine,
    (app, domain) => registerNodeApi(app, domain, engine, state, annotate),
    () => store.current.nmosPort,
  );
  await nodeApis.sync(cfg.domains);

  const ADDRESS_RETRY_MS = 5_000;
  let retrying = false;
  const addressRetry = setInterval(async () => {
    if (retrying || nodeApis.waitingCount === 0) return;
    retrying = true;
    try {
      // The published hrefs carry the bound port, which may differ from the default —
      // re-register so the registries point at a listener that exists.
      if (await nodeApis.retryWaiting()) await engine.syncRegistries();
    } catch (e) {
      log.error({ err: String(e) }, 'node API retry failed');
    } finally {
      retrying = false;
    }
  }, ADDRESS_RETRY_MS);
  addressRetry.unref();

  // --- GUI + REST ----------------------------------------------------------
  const gui = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024, routerOptions: { ignoreTrailingSlash: true } });
  restApp = gui;
  acceptEmptyJson(gui);
  await gui.register(fastifyWebsocket);
  registerRestApi(gui, store, engine, state, async () => {
    // Configuration changes take effect immediately: rebuild the drivers (hosts and
    // credentials), rebuild the pools only while nothing is running — live
    // reservations must not vanish.
    engine.setDrivers(buildDrivers());
    if (engine.channels().length === 0) {
      engine.setPools(new PoolManager(store.current.domains, store.current.nat.groupIdRange));
    } else {
      log.warn({ channels: engine.channels().length }, 'pool changes take effect once no channel is active any more');
    }
    // Before the registries: a domain that was just added, switched on or moved needs
    // its listener, and what is registered next carries that listener's port.
    await nodeApis.sync(store.current.domains);
    await engine.restartRegistries();
  });
  const uiDir = join(here, '..', 'public');
  if (existsSync(uiDir)) {
    await gui.register(fastifyStatic, { root: uiDir });
    gui.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api')) return reply.code(404).send({ error: 'unknown endpoint' });
      return reply.sendFile('index.html');
    });
  }
  await gui.listen({ host: '0.0.0.0', port: cfg.port });

  await engine.start();
  // The re-binding pass runs when the registries' change feeds say an original changed,
  // left or may be back (debounced: a device restarting sends a burst, its replacement
  // registers within seconds). Every ten minutes it also runs as a safety net — for a
  // registry whose feed is down or missed something. Through the REST route, so it
  // queues like any other change. No device is contacted by it.
  let rebindTimer: ReturnType<typeof setTimeout> | null = null;
  const rebind = () =>
    void gui
      .inject({ method: 'POST', url: '/api/mirrors/rebind' })
      .then((res) => {
        const body = res.json() as { rebound?: unknown[]; missing?: unknown[] };
        if (body.rebound?.length) log.info({ rebound: body.rebound }, 'copies re-bound to their originals');
      })
      .catch((e) => log.warn({ err: String(e) }, 're-binding failed'));
  const rebindInterval = setInterval(rebind, 10 * 60_000);
  // Once now: what changed while this software was not running.
  rebind();
  rebindInterval.unref();
  engine.on((e) => {
    if (e.type !== 'origin-gone' && e.type !== 'origin-back' && e.type !== 'origin-changed' && e.type !== 'origin-added') return;
    if (rebindTimer) clearTimeout(rebindTimer);
    rebindTimer = setTimeout(rebind, 3_000);
    rebindTimer.unref();
  });

  // Copies made before grouping existed get their original's group hint once — through
  // the REST route, so it queues behind any write that is already running.
  void gui
    .inject({ method: 'POST', url: '/api/mirrors/origins' })
    .then((res) => {
      const body = res.json() as { updated: number; failed: string[] };
      if (body.updated || body.failed.length) log.info(body, 'origin group hints read');
    })
    .catch((e) => log.warn({ err: String(e) }, 'origin group hints not read'));

  log.info(
    {
      gui: `http://0.0.0.0:${cfg.port}`,
      nmosPort: cfg.nmosPort,
      driver: cfg.nat.driver,
      nat: cfg.nat.enabled,
      domains: cfg.domains.map((d) => ({ id: d.id, kind: d.kind, registries: registriesOf(cfg, d.id).map((r) => r.id) })),
      channels: engine.channels().length,
    },
    'nmos-federation running',
  );

  const shutdown = async () => {
    log.info({}, 'shutting down');
    clearInterval(addressRetry);
    clearInterval(rebindInterval);
    await engine.stop();
    await Promise.allSettled([gui.close(), nodeApis.close()]);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  log.error({ err: String(err) }, 'startup failed');
  process.exit(1);
});
