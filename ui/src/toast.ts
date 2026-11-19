import { ref } from 'vue';

/**
 * Messages for the operator, shown by App.vue in one place for every page. A notice
 * goes away by itself; an error stays until it is clicked or replaced.
 */
export const notice = ref<string | null>(null);
export const failure = ref<string | null>(null);

let timer: ReturnType<typeof setTimeout> | undefined;
export function notify(text: string): void {
  notice.value = text;
  clearTimeout(timer);
  timer = setTimeout(() => (notice.value = null), 6000);
}

export function fail(text: string | null): void {
  failure.value = text;
}
