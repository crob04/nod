import type { CoordinationBridge } from '../ports/coordination.ts';
export function coordinationBridge(
  origin: string | undefined,
  token: string | undefined,
  send: typeof fetch = fetch,
): CoordinationBridge | undefined {
  if (!origin || !token) return;
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.origin !== origin)
    throw new Error('Use a private configured HTTPS origin for the coordination bridge.');
  return {
    async read(path, params, signal) {
      const url = new URL('/v1/' + path, base);
      url.search = new URLSearchParams(params).toString();
      const response = await send(url, {
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) throw new Error('Coordination bridge read failed: ' + response.status);
      const body = await response.text();
      if (body.length > 65536) throw new Error('Coordination response exceeds 64 KiB.');
      return JSON.parse(body);
    },
  };
}
