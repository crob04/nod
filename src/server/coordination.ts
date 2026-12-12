import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { personalSecret } from './memory-tree.ts';
import type { ObservationProvider } from '../ports/proactivity.ts';

const instant = z.iso.datetime({ offset: true });
const text = z
  .string()
  .min(1)
  .max(240)
  .refine((s) => !personalSecret(s));
const conflict = { workRef: text, deadline: instant };
export const coordinationInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['today', 'agents', 'week', 'check_in', 'decline']) }),
  z.strictObject({
    kind: z.literal('preferences'),
    checkIns: z.boolean(),
    challenges: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('focus'), activity: text, until: instant }),
  z.strictObject({
    kind: z.literal('challenge'),
    ...conflict,
    displaced: text,
    alternative: text,
    minutes: z.number().int().positive().nullable(),
  }),
  z.strictObject({
    kind: z.literal('decision'),
    ...conflict,
    choice: z.enum(['keep', 'defer', 'swap']),
  }),
]);
type Input = z.infer<typeof coordinationInput>;
export async function initializeCoordination(pool: Pool) {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS coordination_notes(owner_id text NOT NULL,subject text NOT NULL,data jsonb NOT NULL,expires_at timestamptz,PRIMARY KEY(owner_id,subject))`,
  );
}
export async function coordinate(
  client: PoolClient,
  owner: string,
  input: Input,
  source: ObservationProvider,
  signal: AbortSignal,
  now = new Date(),
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  await client.query('DELETE FROM coordination_notes WHERE owner_id=$1 AND expires_at<=$2', [
    owner,
    now,
  ]);
  const notes = (
    await client.query<{ subject: string; data: Record<string, unknown> }>(
      'SELECT subject,data FROM coordination_notes WHERE owner_id=$1 AND (expires_at IS NULL OR expires_at>$2)',
      [owner, now],
    )
  ).rows;
  const state = Object.fromEntries(notes.map((n) => [n.subject, n.data]));
  const preferences = state.preferences ?? { checkIns: true, challenges: true };
  const save = async (subject: string, data: object, until?: Date, once = false) => {
    signal.throwIfAborted();
    const result = await client.query(
      `INSERT INTO coordination_notes(owner_id,subject,data,expires_at) VALUES($1,$2,$3,$4)
 ON CONFLICT(owner_id,subject) DO UPDATE SET data=excluded.data,expires_at=excluded.expires_at WHERE NOT $5 OR coordination_notes.expires_at<=$6`,
      [owner, subject, data, until, once, now],
    );
    return !!result.rowCount;
  };
  switch (input.kind) {
    case 'preferences':
      await save('preferences', input);
      return input;
    case 'focus': {
      const until = new Date(input.until);
      if (until <= now || +until - +now > 86400000)
        throw new Error('Use an upcoming local end time within one day.');
      await save('focus', input, until);
      return { until };
    }
    case 'check_in':
    case 'decline': {
      const asking = input.kind === 'check_in';
      if (asking && (!preferences.checkIns || state.focus)) return { ask: false };
      const first = await save(
        'check_in',
        { declined: !asking },
        new Date(+now + (asking ? 4 : 24) * 3600000),
        asking,
      );
      return { ask: asking && first };
    }
    case 'challenge':
    case 'decision': {
      const deadline = new Date(input.deadline);
      const subject =
        'priority:' +
        createHash('sha256')
          .update(JSON.stringify([input.workRef, +deadline]))
          .digest('hex');
      if (deadline <= now || !preferences.challenges) return { ask: false };
      if (input.kind === 'decision') {
        await save(subject, input, deadline);
        return { ask: false, choice: input.choice };
      }
      const first = await save(subject, input, deadline, true);
      return first ? { ask: true, ...input } : { ask: false, choice: state[subject]?.choice };
    }
    default: {
      const weekStart = new Date(+now - 7 * 86400000);
      const batch = await source.read('tasks', { asOf: now.toISOString() }, signal);
      const history = (
        await client.query(
          `SELECT DISTINCT ON(receipt->'event'->>'workRef') receipt->'event' AS event,receipt->>'state' AS submission FROM daypilot_receipts WHERE owner_id=$1 AND kind='report' AND receipt ? 'event'
 ORDER BY receipt->'event'->>'workRef',(receipt->'event'->>'occurredAt')::timestamptz DESC,created_at DESC LIMIT 50`,
          [owner],
        )
      ).rows;
      const tasks = batch.records
        .filter((r) => r.available)
        .map(({ id, data }) => {
          const workRef = createHash('sha256')
            .update(JSON.stringify([owner, id]))
            .digest('hex');
          const reported = history.find((r) => r.event.workRef === workRef);
          const stale = Date.parse(String(data.updated_at)) < +weekStart;
          const waiting = Array.isArray(data.waiting_for) && data.waiting_for.length > 0;
          const outcome =
            data.state === 'done'
              ? 'succeeded'
              : data.state === 'cancelled'
                ? 'cancelled'
                : waiting
                  ? 'blocked'
                  : undefined;
          const pending =
            outcome && !reported
              ? {
                  status: outcome,
                  occurredAt: data.updated_at,
                  summary: String(data.result || data.now_text || '').slice(0, 300),
                  submission: 'private',
                }
              : undefined;
          return { ...data, title: data.title, state: data.state, workRef, stale, pending };
        });
      const week =
        input.kind === 'week'
          ? {
              since: weekStart.toISOString(),
              outcomes: tasks.filter((t) => !t.stale && t.state !== 'open').map((t) => t.workRef),
              stalled: tasks.filter((t) => t.stale && t.state === 'open').map((t) => t.workRef),
              possibleDuplicates: tasks
                .filter(
                  (t, i) =>
                    t.state === 'open' &&
                    tasks.some(
                      (other, j) =>
                        i !== j &&
                        other.state === 'open' &&
                        String(t.title).trim().toLowerCase() ===
                          String(other.title).trim().toLowerCase(),
                    ),
                )
                .map((t) => t.workRef),
            }
          : undefined;
      return {
        asOf: now,
        preferences,
        focus: state.focus ?? null,
        decisions: notes.filter((n) => n.subject.startsWith('priority:')).map((n) => n.data),
        tasks,
        week,
        partial: !!batch.nextCursor || history.length === 50,
        assignments: (
          await client.query(
            `SELECT project,work_ref,payload->>'agent' AS agent,payload->>'deliverable' AS deliverable,relay,state,receipt-'owner'-'key' AS evidence FROM coordination_assignments WHERE owner_id=$1 ORDER BY receipt->>'at' DESC NULLS FIRST LIMIT 50`,
            [owner],
          )
        ).rows,
        reports: history,
        dayPilot: 'Check Today separately when connected',
        alert: false,
      };
    }
  }
}
