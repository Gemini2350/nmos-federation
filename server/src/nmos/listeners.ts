import Fastify, { type FastifyInstance } from 'fastify';
import type { DomainConfig } from '../config/schema.js';
import { acceptEmptyJson } from '../api/http.js';
import { log } from '../util/log.js';

/** What the listeners tell the engine, which publishes the hrefs. */
export interface ListenerHost {
  setDomainPort(domainId: string, port: number): void;
  clearDomainPort(domainId: string): void;
  markNodeApiUnavailable(domainId: string, reason: string): void;
}

interface Bound {
  app: FastifyInstance;
  address: string;
  port: number;
}

/**
 * One node API listener per enabled domain, on that domain's address — kept in step with
 * the configuration. They used to be bound once at start: a domain added in the settings
 * had no listener until the container was restarted, while its senders were registered
 * with the default port in their hrefs. With two domains on one address that port is the
 * other domain's listener, which answered 404 for every one of them, transport file
 * included.
 */
export class NodeApiListeners {
  private readonly bound = new Map<string, Bound>();
  /** Domains whose address is not (yet) on this host, retried until it is. */
  private readonly waiting = new Map<string, DomainConfig>();

  constructor(
    private readonly host: ListenerHost,
    private readonly routes: (app: FastifyInstance, domain: DomainConfig) => void,
    private readonly basePort: () => number,
  ) {}

  /**
   * Makes the listeners match these domains: closes those whose domain is gone, switched
   * off or has moved to another address, binds what is missing. In configuration order,
   * so domains sharing an address get the same ports as at a clean start. Returns whether
   * anything changed — the published hrefs carry the port, so the caller re-registers.
   */
  async sync(domains: DomainConfig[]): Promise<boolean> {
    const wanted = new Map(domains.filter((d) => d.enabled).map((d) => [d.id, d]));
    let changed = false;
    for (const [id, b] of [...this.bound]) {
      const domain = wanted.get(id);
      if (domain && domain.iface.address === b.address) continue;
      await b.app.close();
      this.bound.delete(id);
      this.host.clearDomainPort(id);
      log.info({ domain: id, address: `${b.address}:${b.port}` }, domain ? 'node API moves to another address' : 'node API closed — its domain is gone or switched off');
      changed = true;
    }
    for (const id of [...this.waiting.keys()]) {
      if (!wanted.has(id)) {
        this.waiting.delete(id);
        this.host.clearDomainPort(id);
      }
    }
    for (const domain of wanted.values()) {
      if (this.bound.has(domain.id)) continue;
      if (await this.bind(domain)) changed = true;
    }
    return changed;
  }

  /** Tries the domains whose address was missing again. True if one of them is bound now. */
  async retryWaiting(): Promise<boolean> {
    let any = false;
    for (const domain of [...this.waiting.values()]) {
      if (await this.bind(domain)) any = true;
    }
    return any;
  }

  get waitingCount(): number {
    return this.waiting.size;
  }

  portOf(domainId: string): number | null {
    return this.bound.get(domainId)?.port ?? null;
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.bound.values()].map((b) => b.app.close()));
    this.bound.clear();
  }

  private async bind(domain: DomainConfig): Promise<boolean> {
    // Controllers differ in whether they add or strip a trailing slash, and the hrefs
    // we publish must resolve either way — see nmos/node-api.ts.
    const app = Fastify({ logger: false, routerOptions: { ignoreTrailingSlash: true } });
    acceptEmptyJson(app);
    this.routes(app, domain);
    // If two domains share an IP (lab setup), the configured port is already taken.
    // Take the next free one and set the href accordingly — better than leaving a
    // domain without a node API.
    let lastError: Error | null = null;
    const base = this.basePort();
    for (let offset = 0; offset < 10; offset++) {
      const port = base + offset;
      try {
        await app.listen({ host: domain.iface.address, port });
        this.bound.set(domain.id, { app, address: domain.iface.address, port });
        this.waiting.delete(domain.id);
        this.host.setDomainPort(domain.id, port);
        log.info({ domain: domain.id, address: `${domain.iface.address}:${port}`, ...(offset ? { note: 'configured port was taken' } : {}) }, 'node API bound');
        return true;
      } catch (e) {
        lastError = e as Error;
        if ((e as { code?: string }).code !== 'EADDRINUSE') break;
      }
    }
    await app.close();
    const code = (lastError as { code?: string } | null)?.code;
    if (code === 'EADDRNOTAVAIL') {
      // Typically a boot race: Docker starts the container before DHCP has handed the
      // interface its address. Binding once and giving up left the domain without a
      // node API until someone restarted the container by hand.
      this.host.markNodeApiUnavailable(domain.id, `${domain.iface.address} is not an address of this host (yet) — retrying`);
      if (!this.waiting.has(domain.id)) {
        log.warn({ domain: domain.id, address: domain.iface.address }, 'address not on this host — node API retries until it appears');
      }
      this.waiting.set(domain.id, domain);
      return false;
    }
    const reason = lastError?.message ?? 'could not bind';
    this.host.markNodeApiUnavailable(domain.id, reason);
    log.error({ domain: domain.id, address: domain.iface.address, reason }, 'node API could not bind — domain stays without an API');
    return false;
  }
}
