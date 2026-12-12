import type { AssignmentBridge } from '../ports/coordination.ts';
export function coordinationBridge(
  origin: string | undefined,
  token: string | undefined,
  send: typeof fetch = fetch,
): AssignmentBridge | undefined {
  if (!origin || !token) return;
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.origin !== origin)
    throw new Error('Use a private configured HTTPS origin for the coordination bridge.');
  async function request(
    path: string,
    params: Record<string, string>,
    signal: AbortSignal,
    post?: { body: object; key: string },
  ): Promise<unknown> {
    const url = new URL('/v1/' + path, base);
    url.search = new URLSearchParams(params).toString();
    const response = await send(url, {
      redirect: 'error',
      method: post ? 'POST' : 'GET',
      body: post ? JSON.stringify(post.body) : undefined,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(post ? { 'Content-Type': 'application/json', 'Idempotency-Key': post.key } : {}),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) throw new Error('Coordination bridge request failed: ' + response.status);
    const body = await response.text();
    if (body.length > 65536) throw new Error('Coordination response exceeds 64 KiB.');
    return JSON.parse(body);
  }
  return {
    read: request,
    deliver: (body, key, signal) => request('assignments', {}, signal, { body, key }),
  };
}
