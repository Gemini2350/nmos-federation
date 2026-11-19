import { computed, ref } from 'vue';
import { api, type Bridge, type Channel, type Config, type Device, type Mirror } from './api';
import { primeFromConfig } from './names';
import { portsOf, type Port } from './ports';
import { fail } from './toast';

/**
 * Everything the device pages show, read in one go: the configuration, the virtual
 * devices (bridges), their devices, the copies and the running channels. `ports` turns
 * that into one list per device.
 */
export function useFederation() {
  const cfg = ref<Config | null>(null);
  const bridges = ref<Bridge[]>([]);
  const devices = ref<Device[]>([]);
  const mirrors = ref<Mirror[]>([]);
  const channels = ref<Channel[]>([]);
  const loaded = ref(false);
  const busy = ref(false);

  async function load(): Promise<void> {
    try {
      [cfg.value, bridges.value, devices.value, mirrors.value, channels.value] = await Promise.all([
        api.config(),
        api.bridges(),
        api.devices(),
        api.mirrors(),
        api.channels(),
      ]);
      primeFromConfig(cfg.value);
      loaded.value = true;
    } catch (e) {
      fail((e as Error).message);
    }
  }

  const mirrorById = computed(() => new Map(mirrors.value.map((m) => [m.id, m])));
  const channelByReceiver = computed(() => new Map(channels.value.map((c) => [c.receiverId, c])));
  const bridgeOf = (d: Device) => bridges.value.find((b) => b.id === d.bridgeId);
  const ports = computed(() => new Map<string, Port[]>(devices.value.map((d) => [d.id, portsOf(d, bridgeOf(d), mirrorById.value, channelByReceiver.value)])));
  const portsFor = (d: Device): Port[] => ports.value.get(d.id) ?? [];

  /** A change the operator waits for: buttons are disabled while it runs. */
  async function run(fn: () => Promise<unknown>): Promise<boolean> {
    busy.value = true;
    try {
      await fn();
      fail(null);
      await load();
      return true;
    } catch (e) {
      fail((e as Error).message);
      return false;
    } finally {
      busy.value = false;
    }
  }

  /**
   * A rename saves in the background. Going through `run` disabled every field while
   * it saved, which threw the cursor out of the next name the moment Tab had put it
   * there. The server queues the writes, so they can go out back to back.
   */
  async function quietly(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
      fail(null);
      await load();
    } catch (e) {
      fail((e as Error).message);
    }
  }

  return { cfg, bridges, devices, mirrors, channels, loaded, busy, load, run, quietly, bridgeOf, portsFor };
}
