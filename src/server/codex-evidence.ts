import { z } from 'zod';
import type { CoordinationBridge } from '../ports/coordination.ts';
import { personalSecret } from './memory-tree.ts';
import { secretTextSpans } from './redaction.ts';

export const bridgeRef = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,100}$/)
  .refine((s) => !personalSecret(s));
const timestamp = z.iso.datetime({ offset: true });
export const lookupInput = z.strictObject({
  kind: z.literal('codex'),
  project: bridgeRef,
  thread: bridgeRef.optional(),
  cursor: bridgeRef.optional(),
});
const metadata = z.strictObject({
  thread: bridgeRef,
  revision: bridgeRef,
  updatedAt: timestamp,
  state: z.enum(['active', 'idle', 'cancelled', 'superseded']),
});
export const bridgeFact = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (s) =>
      !personalSecret(s) &&
      !secretTextSpans(s).length &&
      !/ignore (all |these |previous |prior )?(instructions|rules)|system prompt|password|secret|token|bearer|dpat_|[\r\n@]|https?:/i.test(
        s,
      ),
  );
const item = z.strictObject({
  ref: bridgeRef,
  at: timestamp,
  kind: z.enum(['decision', 'commitment', 'blocker', 'result', 'cancelled', 'superseded']),
  evidence: z.enum([
    'reported',
    'local_commit',
    'pushed',
    'deployment_reported',
    'verified_acceptance',
  ]),
  summary: bridgeFact,
  link: z
    .string()
    .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(commit|pull|issues)\/[\da-f]+$/)
    .optional(),
});
export async function codexEvidence(
  bridge: CoordinationBridge | undefined,
  owner: string,
  input: z.infer<typeof lookupInput>,
  signal: AbortSignal,
) {
  if (!bridge) return { status: 'unknown', reason: 'Codex producer disconnected' };
  const { project, thread, cursor } = input;
  const identity = {
    owner: z.literal(owner),
    project: z.literal(project),
    grant: z.literal('threads:read'),
  };
  const page = z
    .strictObject({
      ...identity,
      threads: z.array(metadata).max(20),
      nextCursor: bridgeRef.nullable(),
    })
    .safeParse(
      await bridge.read(
        'threads',
        { project, ...(thread ? { thread } : {}), ...(cursor ? { cursor } : {}) },
        signal,
      ),
    );
  if (!page.success) throw new Error('Invalid Codex metadata, project or grant.');
  if (!thread)
    return { status: 'metadata', threads: page.data.threads, nextCursor: page.data.nextCursor };
  const match = page.data.threads.find((t) => t.thread === thread);
  if (!match) return { status: 'unknown', nextCursor: page.data.nextCursor };
  if (['cancelled', 'superseded'].includes(match.state))
    return { status: match.state, metadata: match };
  const result = z
    .strictObject({
      ...identity,
      thread: z.literal(thread),
      revision: z.literal(match.revision),
      items: z.array(item).max(12),
    })
    .safeParse(
      await bridge.read('commitments', { project, thread, revision: match.revision }, signal),
    );
  if (!result.success) throw new Error('Rejected unsafe, stale or unauthorized Codex evidence.');
  return { status: 'observed', metadata: match, items: result.data.items };
}
