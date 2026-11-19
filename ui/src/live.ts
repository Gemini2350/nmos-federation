import { onBeforeUnmount, onMounted } from 'vue';
import { api } from './api';

/**
 * Keeps a page current from the backend's event socket. `load` runs once on mount and
 * again for every event `wants` accepts. Events that arrive while a load is running are
 * folded into one more run, so a burst of channel events costs two requests, not fifty.
 */
export function useLive(load: () => Promise<void>, wants: (type: string) => boolean): { refresh: () => Promise<void> } {
  let running = false;
  let again = false;
  async function refresh(): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await load();
      } while (again);
    } finally {
      running = false;
    }
  }

  let socket: WebSocket | undefined;
  onMounted(() => {
    void refresh();
    socket = api.events();
    socket.onmessage = (ev) => {
      const type = (JSON.parse(String(ev.data)) as { type?: string }).type;
      if (type && wants(type)) void refresh();
    };
  });
  onBeforeUnmount(() => socket?.close());
  return { refresh };
}
