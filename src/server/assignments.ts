import { secretTextSpans } from './redaction.ts';
import { personalSecret } from './memory-tree.ts';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AssignmentBridge } from '../ports/coordination.ts';
import { bridgeRef as ref, bridgeFact as fact } from './codex-evidence.ts';

const contract = z.strictObject({
  repository: ref,
  revision: ref,
  requirements: z
    .string()
    .min(100)
    .max(16000)
    .refine(
      (s) =>
        !secretTextSpans(s).length &&
        !personalSecret(s) &&
        /git status --short --branch/.test(s) &&
        /git diff --cached/.test(s) &&
        /push/.test(s) &&
        /preserv/i.test(s) &&
        /test/.test(s) &&
        /release/i.test(s) &&
        !/bearer |password=|dpat_|[?&]token=/i.test(s),
    ),
});
const scope = { project: ref, workRef: ref };
const order = z.strictObject({
  kind: z.literal('assign'),
  ...scope,
  agent: ref,
  capability: ref,
  objective: fact,
  exclusions: z.array(fact).min(1).max(8),
  resources: z.array(ref).max(8),
  sources: z.array(ref).max(8),
  deliverable: fact,
  acceptance: fact,
  contract: contract.optional(),
});
export const assignmentInput = z.discriminatedUnion('kind', [
  order,
  z.strictObject({ kind: z.enum(['capacity', 'receipt']), ...scope }),
]);
const route = z.strictObject({
  agent: ref,
  capabilities: z.array(ref),
  resources: z.array(ref),
  available: z.boolean().nullable(),
  relay: ref.nullable(),
  contract: contract.optional(),
});
const eligibility = z.strictObject({
  owner: ref,
  project: ref,
  workRef: ref,
  grant: z.literal('assignments:submit'),
  revision: ref,
  held: z.boolean(),
  active: ref.nullable(),
  dependencies: z.array(ref),
  routes: z.array(route).max(20),
});
const states = ['delivered', 'acknowledged', 'running', 'blocked', 'ready', 'verified'] as const;
const receipt = z.strictObject({
  owner: ref,
  project: ref,
  workRef: ref,
  agent: ref,
  key: z.uuid(),
  receipt: ref,
  state: z.enum(states),
  sequence: z.number().int().positive(),
  evidence: z.array(ref).min(1).max(4),
  at: z.iso.datetime({ offset: true }),
  verifiedBy: ref.optional(),
});
type Row = {
  payload: z.infer<typeof order>;
  operation_key: string;
  state: string;
  receipt: z.infer<typeof receipt> | null;
  task_id: string;
  revision: number;
};
export async function assignment(
  input: z.infer<typeof assignmentInput>,
  owner: string,
  turnId: string,
  bridge: AssignmentBridge | undefined,
  signal: AbortSignal,
  lock: <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>,
) {
  const { project, workRef } = input;
  const ids = [owner, project, workRef];
  const load = async (client: PoolClient) =>
    (
      await client.query<Row>(
        'SELECT * FROM coordination_assignments WHERE owner_id=$1 AND project=$2 AND work_ref=$3 FOR UPDATE',
        ids,
      )
    ).rows[0];
  const task = async (client: PoolClient) => {
    signal.throwIfAborted();
    const row = (
      await client.query<{ id: string; revision: number }>(
        `SELECT t.id,t.revision FROM tasks t JOIN turns u ON u.owner_id=t.owner_id AND u.task_id=t.id WHERE t.owner_id=$1 AND u.id=$2 AND t.state='open' AND t.revision=u.task_revision AND t.bot_id IS NOT DISTINCT FROM u.bot_id AND NOT u.proactive FOR SHARE OF t`,
        [owner, turnId],
      )
    ).rows[0];
    if (!row) throw new Error('Assignment requires a current active owner task.');
    return row;
  };
  const missing = { state: 'private', reason: 'Agent Ops assignment bridge disconnected' };
  if (input.kind === 'assign') {
    await lock(async (client) => {
      const t = await task(client);
      await client.query(
        `INSERT INTO coordination_assignments(owner_id,project,work_ref,task_id,revision,operation_key,payload,state) VALUES($1,$2,$3,$4,$5,$6,$7,'private') ON CONFLICT DO NOTHING`,
        [...ids, t.id, t.revision, randomUUID(), input],
      );
      const existing = await load(client);
      if (!existing || existing.task_id !== t.id || !isDeepStrictEqual(existing.payload, input))
        throw new Error('Conflicting assignment. Reconcile the existing owner and receipt.');
    });
  }
  const saved = await lock(load);
  if (!bridge) return { ...missing, state: saved?.state ?? 'private' };
  const publicResult = (r: z.infer<typeof receipt>) => {
    const { owner: _, key: __, ...rest } = r;
    return rest;
  };
  const verify = async (raw: unknown, row: Row) => {
    const parsed = receipt.safeParse(raw);
    if (!parsed.success) throw new Error('Invalid Agent Ops receipt.');
    const r = parsed.data;
    if (
      r.owner !== owner ||
      r.project !== project ||
      r.workRef !== workRef ||
      r.agent !== row.payload.agent ||
      r.key !== row.operation_key ||
      (r.state === 'verified' &&
        (!r.verifiedBy || r.verifiedBy.toLowerCase() === r.agent.toLowerCase()))
    )
      throw new Error('Assignment receipt mismatch or missing independent acceptance.');
    return lock(async (client) => {
      signal.throwIfAborted();
      const current = await load(client);
      const previous = current.receipt;
      if (previous) {
        if (previous.receipt !== r.receipt) throw new Error('Conflicting receiver receipt.');
        if (previous.sequence >= r.sequence || previous.state === 'verified')
          return publicResult(previous);
      }
      await client.query(
        'UPDATE coordination_assignments SET state=$4,receipt=$5 WHERE owner_id=$1 AND project=$2 AND work_ref=$3',
        [...ids, r.state, r],
      );
      return publicResult(r);
    });
  };
  const reconcile = async (row: Row) =>
    verify(await bridge.read('receipt', { project, workRef, key: row.operation_key }, signal), row);
  if (input.kind === 'receipt')
    return saved && saved.state !== 'private'
      ? reconcile(saved)
      : { state: saved ? 'private' : 'unknown' };
  if (input.kind === 'assign' && saved.state !== 'private')
    return saved.receipt ? publicResult(saved.receipt) : { state: 'uncertain', reconcile: true };
  const parsed = eligibility.safeParse(await bridge.read('capacity', { project, workRef }, signal));
  if (
    !parsed.success ||
    parsed.data.owner !== owner ||
    parsed.data.project !== project ||
    parsed.data.workRef !== workRef
  )
    throw new Error('Agent Ops scope or owner mismatch.');
  const policy = parsed.data;
  if (policy.held || policy.active || policy.dependencies.length)
    return { state: 'held', active: policy.active, dependencies: policy.dependencies };
  const eligible = policy.routes.filter(
    (r) =>
      r.available === true &&
      r.agent.toLowerCase() !== 'nod' &&
      r.relay?.toLowerCase() !== 'nod' &&
      r.relay?.toLowerCase() !== r.agent.toLowerCase(),
  );
  if (input.kind !== 'assign')
    return {
      eligible,
      unknownCapacity: policy.routes.filter((r) => r.available === null).map((r) => r.agent),
    };
  const route = eligible.find(
    (r) =>
      r.agent === input.agent &&
      r.capabilities.includes(input.capability) &&
      input.resources.every((v) => r.resources.includes(v)) &&
      isDeepStrictEqual(r.contract, input.contract),
  );
  if (!route)
    throw new Error('No available authorized receiver for this work, resources and contract.');
  const claim = await lock(async (client) => {
    const t = await task(client);
    const current = await load(client);
    if (t.id !== current.task_id || t.revision !== current.revision)
      throw new Error('Task changed before assignment.');
    if (current.state !== 'private') return false;
    await client.query(
      "UPDATE coordination_assignments SET state='uncertain',relay=$4 WHERE owner_id=$1 AND project=$2 AND work_ref=$3",
      [...ids, route.relay],
    );
    return true;
  });
  if (!claim) return { state: 'uncertain', reconcile: true };
  const dispatch = await lock(async (client) => {
    const t = await task(client);
    if (t.id !== saved.task_id || t.revision !== saved.revision)
      throw new Error('Task changed before dispatch.');
    signal.throwIfAborted();
    const pending = bridge.deliver(
      {
        ...input,
        policyRevision: policy.revision,
        relay: route.relay,
        origin: 'Nod',
        fingerprint: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      },
      saved.operation_key,
      signal,
    );
    void pending.catch(() => {});
    return { pending };
  });
  let response: unknown;
  try {
    response = await dispatch.pending;
  } catch (error) {
    signal.throwIfAborted();
    try {
      return await reconcile(saved);
    } catch {
      throw error;
    }
  }
  return verify(response, saved);
}
