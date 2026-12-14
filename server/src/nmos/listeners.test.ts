import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { DomainConfig } from '../config/schema.js';
import { NodeApiListeners } from './listeners.js';

const domain = (id: string, address = '127.0.0.1', enabled = true): DomainConfig =>
  ({ id, label: `Domain ${id}`, kind: id === '1' ? 'internal' : 'external', iface: { name: 'lo', address }, firstLeg: 'red', switchInterface: { red: '', blue: '' }, pool: { base: '239.201.0.0', pairs: 4, sourceNat: null }, enabled }) as DomainConfig;

/**
 * A port nobody holds right now. Other test files run beside this one and take ports of
 * their own, so the tests ask which port a domain got rather than assuming base + 1.
 */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function setup(base: number) {
  const ports = new Map<string, number>();
  const errors = new Map<string, string>();
  const listeners = new NodeApiListeners(
    {
      setDomainPort: (id, port) => void ports.set(id, port),
      clearDomainPort: (id) => void ports.delete(id),
      markNodeApiUnavailable: (id, reason) => void errors.set(id, reason),
    },
    (app, d) => app.get('/who', async () => ({ domain: d.id })),
    () => base,
  );
  /** Which domain answers on a port; null when nobody does, or somebody else's server. */
  const who = async (port: number): Promise<string | null> => {
    try {
      return ((await (await fetch(`http://127.0.0.1:${port}/who`)).json()) as { domain?: string }).domain ?? null;
    } catch {
      return null;
    }
  };
  return { listeners, ports, errors, who };
}

test('a domain added in the settings gets its own listener without a restart', async (t) => {
  const base = await freePort();
  const { listeners, ports, who } = setup(base);
  t.after(() => listeners.close());

  assert.equal(await listeners.sync([domain('1')]), true);
  const first = ports.get('1')!;
  assert.ok(first >= base);

  // The second domain shares the address, as in a lab: it takes a port of its own, and
  // that port answers for the second domain — not the first one's listener under its href.
  assert.equal(await listeners.sync([domain('1'), domain('2')]), true);
  const second = ports.get('2')!;
  assert.ok(second > first, `second domain on ${second}, first on ${first}`);
  assert.equal(listeners.portOf('2'), second);
  assert.equal(await who(first), '1');
  assert.equal(await who(second), '2');

  // Saving settings that change no domain leaves the listeners alone.
  assert.equal(await listeners.sync([domain('1'), domain('2')]), false);
});

test('a domain that is removed or switched off loses its listener and its port', async (t) => {
  const base = await freePort();
  const { listeners, ports, who } = setup(base);
  t.after(() => listeners.close());

  await listeners.sync([domain('1'), domain('2')]);
  const [first, second] = [ports.get('1')!, ports.get('2')!];
  assert.equal(await listeners.sync([domain('1'), domain('2', '127.0.0.1', false)]), true);
  assert.equal(ports.has('2'), false);
  assert.equal(listeners.portOf('2'), null);
  assert.notEqual(await who(second), '2', 'its listener is closed');
  assert.equal(await who(first), '1');

  // Switched on again, it is back on the port that is free.
  await listeners.sync([domain('1'), domain('2')]);
  assert.equal(await who(ports.get('2')!), '2');
});

test('an address that is not on this host is reported and retried, not fatal', async (t) => {
  const base = await freePort();
  const { listeners, ports, errors } = setup(base);
  t.after(() => listeners.close());

  await listeners.sync([domain('1'), domain('2', '192.0.2.77')]);
  assert.ok(ports.get('1')! >= base);
  assert.equal(ports.has('2'), false);
  assert.match(errors.get('2') ?? '', /not an address of this host/);
  assert.equal(listeners.waitingCount, 1);
  assert.equal(await listeners.retryWaiting(), false);
});
