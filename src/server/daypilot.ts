import { secretTextSpans } from './redaction.ts';
import { personalSecret } from './memory-tree.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { DiscoveredTransport } from '../ports/discovered.ts';
import { z } from 'zod';

export const dayPilotBase = 'https://daypilot-cr.vercel.app/api/v1';
const lookup =
  /^\/(?:me|schedule\/(?:today|fit\/[\w-]+|plans\/\d{4}-\d{2}-\d{2}|sessions)|briefings\/today|integrations\/status|blockers|projects|(?:tasks|decisions)(?:\/[\w-]+)?|agent-updates\/[\w-]+|operations\/[\w-]+)$/;

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const safe = (s: string) =>
  !secretTextSpans(s).length &&
  !personalSecret(s) &&
  !/https?:|@|[\r\n]|dpat_|bearer |password|secret|token|api[_ -]?key|sk-|gh[pousr]_/i.test(s);
const fact = z
  .string()
  .min(1)
  .max(300)
  .refine((s) => safe(s) && s.trim() === s);
const ref = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,119}$/)
  .refine(safe);
const instant = z.iso.datetime({ offset: true });
const report = z.strictObject({
  eventRef: ref,
  occurredAt: instant,
  taskId: identifier.optional(),
  status: z.enum(['running', 'ready', 'blocked', 'failed', 'succeeded', 'cancelled']),
  summary: fact,
  nextActor: fact.optional(),
  reportedAuthor: fact.optional(),
  corrects: ref.optional(),
  evidence: z
    .array(
      z.union([
        ref,
        z
          .string()
          .max(400)
          .regex(/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./-]+$/)
          .refine((s) => safe(s.slice(8)) && URL.canParse(s)),
      ]),
    )
    .max(4)
    .optional(),
  relay: z.strictObject({ workRef: ref, eventRef: ref }).optional(),
  humanAction: z
    .strictObject({
      title: fact,
      minutes: z.number().int().positive().max(1440),
      neededBy: instant,
    })
    .optional(),
});
const recorded = z.object({
  id: identifier,
  eventRef: ref,
  workRef: ref,
  state: z.literal('recorded'),
  receivedAt: instant,
});
const capture = z.strictObject({
  listId: identifier,
  title: z
    .string()
    .min(1)
    .max(500)
    .refine((t) => t.trim() === t && !/https?:|[\r\n]/i.test(t)),
  links: z
    .tuple([
      z.strictObject({
        url: z.string().regex(/^https:\/\/www\.canva\.com\/design\/[a-zA-Z0-9_-]+\/edit$/),
      }),
    ])
    .optional(),
});
const proposal = z.strictObject({
  note: fact.optional(),
  sessions: z.tuple([
    z
      .strictObject({
        taskId: identifier,
        start: z.iso.datetime({ offset: true }),
        end: z.iso.datetime({ offset: true }),
      })
      .refine(({ start, end }) => Date.parse(end) > Date.parse(start), 'End must be after start.'),
  ]),
});

export function dayPilotRequest(endpoint: string, url: string, method: string, body: unknown) {
  const target = new URL(url);
  if (target.origin !== new URL(dayPilotBase).origin) return;
  const path = target.pathname.slice('/api/v1'.length);
  if (
    endpoint.replace(/\/$/, '') !== dayPilotBase ||
    !target.pathname.startsWith('/api/v1/') ||
    target.username ||
    target.password ||
    target.hash
  )
    throw new Error('Use the fixed DayPilot API connection.');
  if (method === 'POST' && !target.search) {
    if (path === '/agent-updates')
      return { kind: 'report' as const, path, body: report.parse(body) };
    if (path === '/tasks') return { kind: 'capture' as const, path, body: capture.parse(body) };
    if (path === '/schedule/proposals')
      return { kind: 'propose' as const, path, body: proposal.parse(body) };
  }
  if (method !== 'GET' || body !== undefined || !lookup.test(path))
    throw new Error('Unsupported DayPilot request.');
  return { kind: 'read' as const, path };
}

export function dayPilotAccess(value: unknown) {
  const scopes = z.object({ token: z.object({ scopes: z.array(z.string()) }) }).parse(value)
    .token.scopes;
  if (
    ![
      'briefings:read',
      'updates:submit',
      'tasks:capture',
      'tasks:read',
      'schedule:read',
      'schedule:propose',
      'blockers:read',
    ].some((scope) => scopes.includes(scope))
  )
    throw new Error('Missing DayPilot access: no supported planning, task or reporting grant.');
  return scopes;
}

const nullableText = z.string().nullable();
const nullableInstant = instant.nullable();
const window = z.object({ start: instant, end: instant });
const commitment = window.extend({
  title: z.string(),
  taskId: nullableText,
  state: z.enum(['busy', 'suggested', 'approved', 'pinned_draft']),
  publication: nullableText,
  conflict: z.boolean(),
});
const health = z.object({
  state: z.enum([
    'not_configured',
    'reauthorization_required',
    'provider_error',
    'unknown',
    'stale',
    'healthy',
  ]),
  lastSuccessfulSync: nullableInstant,
});
const progress = z.array(
  z.object({
    taskId: z.string(),
    title: z.string(),
    actor: z.string(),
    action: z.string(),
    confirmation: z.enum(['confirmed', 'recorded', 'unconfirmed']),
    source: z.string(),
    reference: z.string(),
    occurredAt: instant,
    reportedAt: instant,
  }),
);
const briefingReport = z.object({
  eventRef: ref,
  occurredAt: instant,
  status: report.shape.status,
  summary: z.string(),
  evidence: z.array(z.string()).max(4).optional(),
  nextActor: z.string().optional(),
  corrects: ref.optional(),
  humanAction: z
    .object({
      title: z.string(),
      minutes: z.number().int().positive().max(1440),
      neededBy: instant,
    })
    .optional(),
  origin: ref,
  workRef: ref,
  workId: z.string(),
  taskId: nullableText,
  author: z.string(),
  attribution: z.enum(['authenticated', 'reported']),
  relays: z.array(z.string()),
  reportedAt: instant,
  additionalMinutes: z.number(),
});
export const dayPilotBriefingSchema = z.object({
  date: z.iso.date(),
  timezone: z.string(),
  asOf: instant,
  since: instant,
  todayUrl: z.url(),
  planId: nullableText,
  planRevision: z.number().int().positive().nullable(),
  planStatus: z.enum(['not_generated', 'approved', 'changes', 'draft']),
  freshness: z.object({
    plan: z.object({ generatedAt: nullableInstant, stale: z.boolean() }),
    calendar: health,
    vikunja: health,
  }),
  reports: z.array(briefingReport),
  progress: z.object({ today: progress, yesterday: progress }),
  sources: z.array(
    z.object({
      name: z.string(),
      connected: z.boolean(),
      canRead: z.boolean(),
      lastReport: nullableInstant,
    }),
  ),
  commitments: z.array(commitment),
  current: commitment.nullable(),
  next: commitment.nullable(),
  blockers: z.array(
    z.object({ taskId: z.string(), title: z.string(), reason: z.string(), nextActor: z.string() }),
  ),
  decisions: z.array(
    z.object({ id: z.string(), kind: z.string(), taskIds: z.array(z.string()), url: z.url() }),
  ),
  actions: z.array(
    z.object({
      taskId: z.string(),
      title: z.string(),
      cutoff: instant,
      fullEstimateMinutes: z.number().nullable(),
      neededMinutes: z.number().nullable(),
      approvedMinutes: z.number(),
      draftMinutes: z.number(),
      remainingMinutes: z.number().nullable(),
      options: z.array(window),
      reason: nullableText,
    }),
  ),
  remainingMinutes: z.number().nonnegative(),
});

export function dayPilotBriefing(body: unknown) {
  const brief = dayPilotBriefingSchema.parse(body);
  if (Date.parse(brief.since) > Date.parse(brief.asOf))
    throw new Error('DayPilot briefing has an invalid reporting window.');
  const format = new Intl.DateTimeFormat('en-CA', {
    dateStyle: 'medium',
    timeStyle: 'long',
    timeZone: brief.timezone,
  });
  const local = (window: typeof brief.current) =>
    window ? [window.start, window.end].map((time) => format.format(new Date(time))) : null;
  const coverage: Record<string, number> = {};
  function bounded<T>(key: string, rows: T[]) {
    if (rows.length > 100) coverage[key] = rows.length - 100;
    return rows.slice(0, 100);
  }
  return {
    today: brief.todayUrl,
    checkedAt: brief.asOf,
    localCurrent: local(brief.current),
    localNext: local(brief.next),
    briefing: {
      ...brief,
      reports: bounded('reports', brief.reports),
      progress: {
        today: bounded('progress.today', brief.progress.today),
        yesterday: bounded('progress.yesterday', brief.progress.yesterday),
      },
      sources: bounded('sources', brief.sources),
      commitments: bounded('commitments', brief.commitments),
      actions: bounded('actions', brief.actions),
      blockers: bounded('blockers', brief.blockers),
      decisions: bounded('decisions', brief.decisions),
    },
    ...(Object.keys(coverage).length ? { omitted: coverage } : {}),
  };
}

export const dayPilotIdentity = z.object({
  user: z.object({ username: z.string().min(1), timezone: z.string() }),
  token: z.object({
    id: z.string().min(1),
    name: z.string(),
    scopes: z.array(z.string()),
    expiresAt: nullableInstant,
  }),
  userOnlyActions: z.array(z.string()),
});

const snapshot = z.object({
  date: z.iso.date(),
  timezone: z.string(),
  planStatus: z.string(),
  recommendation: z
    .object({
      session: z.object({
        start: z.iso.datetime({ offset: true }),
        end: z.iso.datetime({ offset: true }),
      }),
    })
    .or(z.object({ taskId: z.null() }))
    .nullable(),
  freshness: z.object({ asOf: z.string() }),
});

export function dayPilotToday(body: unknown) {
  const plan = snapshot.parse(body);
  const format = new Intl.DateTimeFormat('en-CA', {
    dateStyle: 'medium',
    timeStyle: 'long',
    timeZone: plan.timezone,
  });
  const session =
    plan.recommendation && 'session' in plan.recommendation ? plan.recommendation.session : null;
  return {
    today: 'https://daypilot-cr.vercel.app/today',
    checkedAt: new Date().toISOString(),
    localRecommendation: session
      ? [session.start, session.end].map((time) => format.format(new Date(time)))
      : null,
    snapshot: body,
  };
}

type Write = Exclude<ReturnType<typeof dayPilotRequest>, undefined | { kind: 'read' }>;
type Receipt = {
  state:
    | 'recorded'
    | 'uncertain'
    | 'pending'
    | 'created'
    | 'awaiting_user_review'
    | 'accepted'
    | 'declined'
    | 'obsolete'
    | 'unknown';
  taskId?: string;
  operationId?: string;
  decisionId?: string;
  updateId?: string;
};
function publicReceipt(value: Receipt) {
  const {
    grant: _grant,
    payload: _payload,
    responsibleBot: _bot,
    coordinatorId: _coordinator,
    ...rest
  } = value as Receipt & Record<string, unknown>;
  return rest;
}

export async function bindDayPilotReports(
  client: PoolClient,
  owner: string,
  connectionId: string,
  account: string,
  briefing: ReturnType<typeof dayPilotBriefing>['briefing'],
) {
  for (const entry of briefing.reports) {
    if (entry.origin !== 'Nod' || !entry.taskId) continue;
    await client.query(
      `UPDATE daypilot_receipts SET receipt=jsonb_set(receipt,'{linkedTaskId}',to_jsonb($4::text))
        WHERE owner_id=$1 AND connection_id=$2 AND account=$6 AND kind='report' AND receipt->'event'->>'workRef'=$3
        AND receipt->'event'->>'origin'=$5 AND receipt->>'state'='recorded'`,
      [owner, connectionId, entry.workRef, entry.taskId, entry.origin, account],
    );
  }
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const taskResult = z.object({
  task: z.object({ id: identifier }).optional(),
  taskId: identifier.optional(),
  operationId: identifier,
  vikunjaWrite: z.string(),
});
const decisionResult = z.object({
  decisionRequestId: identifier,
  state: z.literal('awaiting_user_review'),
});

function dayPilotError(prefix: string, response: Awaited<ReturnType<DiscoveredTransport['http']>>) {
  const detail =
    'body' in response
      ? z
          .object({ error: z.object({ code: z.string(), message: z.string() }) })
          .safeParse(response.body)
      : undefined;
  const reason = detail?.success
    ? [
        detail.data.error.code.match(/^[a-z0-9_]{1,80}$/i)?.[0],
        safe(detail.data.error.message) ? detail.data.error.message : undefined,
      ]
        .filter(Boolean)
        .join(': ')
    : '';
  return Object.assign(
    new Error(prefix + ': ' + response.status + (reason ? ' ' + reason.slice(0, 300) : '')),
    { status: response.status },
  );
}

export async function reconcileDayPilotRead(
  client: PoolClient,
  owner: string,
  connection: string,
  account: string,
  path: string,
  body: unknown,
) {
  const id = path.split('/').at(-1);
  if (!id) return;
  const rows = (
    await client.query<{ operation_key: string; receipt: Receipt & Record<string, unknown> }>(
      `SELECT operation_key,receipt FROM daypilot_receipts WHERE owner_id=$1 AND connection_id=$2 AND account=$3 AND (
      ($4='report' AND receipt->>'updateId'=$5) OR ($4='capture' AND receipt->>'operationId'=$5) OR
      ($4='propose' AND receipt->>'decisionId'=$5)) AND kind=$4`,
      [
        owner,
        connection,
        account,
        path.startsWith('/agent-updates/')
          ? 'report'
          : path.startsWith('/operations/')
            ? 'capture'
            : 'propose',
        id,
      ],
    )
  ).rows;
  for (const { operation_key, receipt } of rows) {
    let result: Record<string, unknown>;
    if (path.startsWith('/agent-updates/')) {
      const value = recorded.parse(body);
      const event = z.object({ eventRef: ref, workRef: ref }).parse(receipt.event);
      if (value.id !== id || value.eventRef !== event.eventRef || value.workRef !== event.workRef)
        throw new Error('DayPilot receipt did not match saved work.');
      result = { state: 'recorded' };
    } else if (path.startsWith('/operations/')) {
      const value = z.object({ id: z.literal(id), state: z.string() }).parse(body);
      result = {
        state: value.state === 'done' ? 'created' : 'pending',
        operationState: value.state,
      };
    } else {
      const value = z
        .object({
          id: z.literal(id),
          taskIds: z.array(identifier),
          outcome: z.enum(['pending', 'accepted', 'declined', 'obsolete', 'unknown']),
          status: z.string(),
          sessionIds: z.array(z.string()),
          sessions: z.array(
            z.object({ id: z.string(), state: z.string(), publication: z.string() }),
          ),
        })
        .parse(body);
      if (!receipt.taskId || !value.taskIds.includes(receipt.taskId))
        throw new Error('DayPilot decision did not match saved work.');
      result = {
        state:
          value.outcome === 'pending' && value.status === 'open'
            ? 'awaiting_user_review'
            : value.outcome === 'pending'
              ? 'unknown'
              : value.outcome,
        sessions: value.sessions,
      };
    }
    await client.query(
      'UPDATE daypilot_receipts SET receipt=receipt || $3::jsonb WHERE owner_id=$1 AND operation_key=$2',
      [owner, operation_key, JSON.stringify(result)],
    );
  }
}

export async function submitDayPilot(input: {
  action: Write;
  owner: string;
  connectionId: string;
  turnId: string;
  lock: <T>(operation: (client: PoolClient) => Promise<T>) => Promise<T>;
  check: (client: PoolClient) => Promise<void>;
  request: DiscoveredTransport['http'];
  signal?: AbortSignal;
}) {
  const { action, owner, turnId, signal, lock, request } = input;
  async function read(path: string) {
    signal?.throwIfAborted();
    const result = await request(dayPilotBase + path, {}, 'GET', undefined, signal);
    if (result.status !== 200 || !('body' in result))
      throw dayPilotError('DayPilot read failed', result);
    return result.body;
  }
  const identity = dayPilotIdentity.parse(await read('/me'));
  const scopes = dayPilotAccess(identity);
  if (
    action.kind === 'propose' &&
    (!scopes.includes('tasks:read') || !scopes.includes('schedule:read'))
  )
    throw new Error('DayPilot submission requires readback access.');
  const scope =
    action.kind === 'report'
      ? 'updates:submit'
      : action.kind === 'capture'
        ? 'tasks:capture'
        : 'schedule:propose';
  if (!scopes.includes(scope)) throw new Error('Missing DayPilot scope: ' + scope);
  const account = hash(identity.user.username);
  const grant = hash([identity.user.username, identity.token.id]);
  const session = action.kind === 'propose' ? action.body.sessions[0] : undefined;
  const intent =
    action.kind === 'report'
      ? hash(['report', action.body.eventRef])
      : hash(
          action.kind === 'capture'
            ? [
                action.kind,
                action.body.listId,
                action.body.title.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase(),
              ]
            : [
                action.kind,
                session?.taskId,
                Date.parse(action.body.sessions[0].start),
                Date.parse(action.body.sessions[0].end),
              ],
        );
  if (action.kind === 'capture' && scopes.includes('tasks:read')) {
    let path = '/projects?limit=200';
    for (let page = 0; page < 3; page++) {
      const projects = z
        .object({ data: z.array(z.object({ id: identifier })), nextCursor: z.string().nullable() })
        .parse(await read(path));
      if (projects.data.some((p) => p.id === action.body.listId)) break;
      if (!projects.nextCursor || page === 2)
        throw new Error('DayPilot project was not verified. No submission.');
      path = '/projects?limit=200&cursor=' + encodeURIComponent(projects.nextCursor);
    }
  } else if (
    action.kind === 'propose' ||
    (action.kind === 'report' && action.body.taskId && scopes.includes('tasks:read'))
  ) {
    const task =
      action.kind === 'report'
        ? identifier.parse(action.body.taskId)
        : action.body.sessions[0].taskId;
    z.object({
      id: z.literal(task),
      closed: action.kind === 'propose' ? z.literal(false) : z.boolean(),
    }).parse(await read('/tasks/' + task));
    if (action.kind === 'propose')
      z.object({
        taskId: z.literal(task),
        remainingMinutes: z.number().nullable(),
        options: z.array(window).max(2),
        reason: nullableText,
        alternative: nullableText,
      }).parse(await read('/schedule/fit/' + task));
  }
  const previousReport =
    action.kind === 'report' && !action.body.relay
      ? await lock(async (client) => {
          await input.check(client);
          return (
            await client.query<{
              account: string;
              operation_key: string;
              receipt: Receipt & { grant?: string; event?: { eventRef: string; workRef: string } };
            }>(
              `SELECT r.account,r.operation_key,r.receipt FROM daypilot_receipts r JOIN turns u ON u.owner_id=r.owner_id AND u.task_id=r.task_id
            WHERE r.owner_id=$1 AND u.id=$2 AND r.kind='report' ORDER BY r.created_at DESC LIMIT 1`,
              [owner, turnId],
            )
          ).rows[0];
        })
      : undefined;
  if (previousReport && previousReport.account !== account)
    throw new Error('DayPilot reporting account changed. Reconcile before acting.');
  if (previousReport && previousReport.receipt.grant !== grant) {
    if (!previousReport.receipt.updateId || !previousReport.receipt.event)
      throw new Error(
        'DayPilot grant changed with an unresolved reporting intent. Reconcile first.',
      );
    const confirmed = recorded.parse(
      await read('/agent-updates/' + previousReport.receipt.updateId),
    );
    if (
      confirmed.id !== previousReport.receipt.updateId ||
      confirmed.eventRef !== previousReport.receipt.event.eventRef ||
      confirmed.workRef !== previousReport.receipt.event.workRef
    )
      throw new Error('DayPilot grant does not match the existing report receipt.');
  }
  const key = randomUUID();
  const claim = await lock(async (client) => {
    await input.check(client);
    const task = (
      await client.query<{
        id: string;
        revision: number;
        bot_id: string | null;
        coordinator_id: string | null;
      }>(
        `SELECT t.id,t.revision,t.bot_id,t.coordinator_id FROM tasks t JOIN turns u ON u.task_id=t.id AND u.owner_id=t.owner_id
     WHERE t.owner_id=$1 AND u.id=$2 AND t.state='open' AND t.revision=u.task_revision AND t.bot_id IS NOT DISTINCT FROM u.bot_id FOR SHARE OF t`,
        [owner, turnId],
      )
    ).rows[0];
    if (!task)
      throw new Error(
        'Use an active saved task at its current revision for a DayPilot submission.',
      );
    if (action.kind === 'report' && action.body.relay) {
      const previous = (
        await client.query<{ receipt: Receipt; arguments_hash: string }>(
          `SELECT r.receipt,r.arguments_hash FROM daypilot_receipts r
          LEFT JOIN tasks child ON child.id=r.task_id AND child.owner_id=r.owner_id
          WHERE r.owner_id=$1 AND r.account=$2 AND r.kind='report'
          AND r.receipt->'event'->>'workRef'=$3 AND r.receipt->'event'->>'eventRef'=$4
          AND (r.task_id=$5 OR child.coordinator_id=$5 OR r.receipt->>'coordinatorId'=$5::uuid::text)`,
          [owner, account, action.body.relay.workRef, action.body.relay.eventRef, task.id],
        )
      ).rows[0];
      if (!previous) throw new Error('No saved related specialist report matches the relay.');
      const original = z
        .object({ event: z.record(z.string(), z.unknown()), eventLabel: z.string() })
        .parse(previous.receipt);
      const { relay: _relay, ...relayBody } = action.body;
      const { origin: _origin, workRef: _workRef, ...previousBody } = original.event;
      const exact = report
        .omit({ relay: true })
        .parse({ ...previousBody, eventRef: original.eventLabel });
      if (hash(exact) !== hash(relayBody))
        throw new Error('The relayed report differs from the saved specialist event.');
      return { new: false as const, receipt: previous.receipt, changed: false };
    }
    const linked = (
      await client.query<{ task_id: string }>(
        `SELECT receipt->>'linkedTaskId' AS task_id FROM daypilot_receipts
        WHERE owner_id=$1 AND account=$2 AND task_id=$3 AND kind='report' AND receipt ? 'linkedTaskId'
        ORDER BY created_at DESC LIMIT 1`,
        [owner, account, task.id],
      )
    ).rows[0]?.task_id;
    if (action.kind === 'report' && action.body.taskId && linked && linked !== action.body.taskId)
      throw new Error('DayPilot work is linked to a different task.');
    if (
      action.kind === 'report' &&
      action.body.taskId &&
      !scopes.includes('tasks:read') &&
      action.body.taskId !== linked
    )
      throw new Error('Report without taskId until the owner links this work on Today.');
    const update =
      action.kind === 'report'
        ? {
            ...action.body,
            relay: undefined,
            origin: 'Nod',
            workRef: hash([owner, task.id]),
            ...(linked ? { taskId: linked } : {}),
            ...(linked ? { humanAction: undefined } : {}),
          }
        : undefined;
    const event = update
      ? {
          ...update,
          eventRef: hash([update.workRef, update.eventRef]),
          ...(update.corrects ? { corrects: hash([update.workRef, update.corrects]) } : {}),
        }
      : undefined;
    const intentKey = event ? hash([event.origin, event.eventRef]) : intent;
    const payload =
      event ??
      (action.kind === 'propose'
        ? { ...action.body, workRef: hash([owner, task.id]) }
        : action.body);
    const fingerprint = hash(payload);
    if (event) {
      const prior = (
        await client.query<{
          account: string;
          operation_key: string;
          receipt: Receipt & { grant?: string };
        }>(
          "SELECT account,operation_key,receipt FROM daypilot_receipts WHERE owner_id=$1 AND task_id=$2 AND kind='report' ORDER BY created_at DESC LIMIT 1",
          [owner, task.id],
        )
      ).rows[0];
      if (
        prior &&
        (prior.account !== account ||
          (prior.receipt.grant !== grant && prior.operation_key !== previousReport?.operation_key))
      )
        throw new Error('DayPilot reporting account or receipt changed. Reconcile before acting.');
    }
    const added = await client.query(
      `INSERT INTO daypilot_receipts(owner_id,account,intent,operation_key,connection_id,task_id,revision,kind,arguments_hash,receipt)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [
        owner,
        account,
        intentKey,
        key,
        input.connectionId,
        task.id,
        task.revision,
        action.kind,
        fingerprint,
        {
          state: 'uncertain',
          event,
          eventLabel: update?.eventRef,
          grant,
          payload,
          responsibleBot: task.bot_id,
          coordinatorId: task.coordinator_id,
          ...(linked ? { linkedTaskId: linked } : {}),
        },
      ],
    );
    if (added.rowCount) return { new: true as const, task, event, payload, linked };
    const previous = (
      await client.query<{ receipt: Receipt; arguments_hash: string }>(
        'SELECT receipt,arguments_hash FROM daypilot_receipts WHERE owner_id=$1 AND account=$2 AND intent=$3',
        [owner, account, intentKey],
      )
    ).rows[0];
    return {
      new: false as const,
      receipt: previous.receipt,
      changed: previous.arguments_hash !== fingerprint,
    };
  });
  if (!claim.new)
    return {
      status: 202,
      body: {
        submitted: false,
        previous: publicReceipt(claim.receipt),
        argumentsChanged: claim.changed,
        reconcileBeforeActing: true,
      },
    };
  const save = (receipt: Receipt) =>
    lock(async (client) => {
      await client.query(
        'UPDATE daypilot_receipts SET receipt=$3 WHERE owner_id=$1 AND operation_key=$2',
        [
          owner,
          key,
          {
            ...receipt,
            responsibleBot: claim.task.bot_id,
            coordinatorId: claim.task.coordinator_id,
            ...(claim.linked ? { linkedTaskId: claim.linked } : {}),
            grant,
            payload: claim.payload,
            event: claim.event,
            eventLabel: action.kind === 'report' ? action.body.eventRef : undefined,
          },
        ],
      );
    });
  const dispatched = await lock(async (client) => {
    await input.check(client);
    const current = await client.query(
      "SELECT 1 FROM tasks WHERE id=$1 AND owner_id=$2 AND revision=$3 AND state='open' AND bot_id IS NOT DISTINCT FROM $4::uuid FOR SHARE",
      [claim.task.id, owner, claim.task.revision, claim.task.bot_id],
    );
    if (!current.rowCount) throw new Error('The task changed before submission.');
    signal?.throwIfAborted();
    const result = request(
      dayPilotBase + action.path,
      { 'Idempotency-Key': key, 'X-DayPilot-Strict-Writes': '1' },
      'POST',
      claim.payload,
      signal,
    );
    void result.catch(() => {});
    return { result };
  });
  const response = await dispatched.result;
  if (!('body' in response) || ![201, 202].includes(response.status))
    throw dayPilotError('Unconfirmed DayPilot submission', response);
  if (claim.event) {
    const submitted = recorded.parse(response.body);
    if (submitted.eventRef !== claim.event.eventRef || submitted.workRef !== claim.event.workRef)
      throw new Error('DayPilot returned a different event.');
    await save({ state: 'pending', updateId: submitted.id });
    const verified = recorded.parse(await read('/agent-updates/' + submitted.id));
    if (hash(verified) !== hash(submitted)) throw new Error('DayPilot receipt changed.');
    await save({ state: 'recorded', updateId: submitted.id });
    return { status: 201, body: verified };
  }
  if (action.kind === 'report') throw new Error('Missing DayPilot event.');
  if (action.kind === 'propose') {
    const { decisionRequestId: decisionId } = decisionResult.parse(response.body);
    const receipt: Receipt = {
      state: 'pending',
      decisionId,
      taskId: action.body.sessions[0].taskId,
    };
    await save(receipt);
    const decision = z
      .object({
        id: z.literal(decisionId),
        taskIds: z.array(identifier),
        outcome: z.enum(['pending', 'accepted', 'declined', 'obsolete', 'unknown']),
        status: z.string(),
      })
      .parse(await read('/decisions/' + decisionId));
    if (!decision.taskIds.includes(action.body.sessions[0].taskId))
      throw new Error('DayPilot decision does not match the intended task.');
    receipt.state =
      decision.outcome === 'pending'
        ? decision.status === 'open'
          ? 'awaiting_user_review'
          : 'unknown'
        : decision.outcome;
    await save(receipt);
    return { status: 202, body: receipt };
  }
  const parsed = taskResult.parse(response.body);
  const { operationId, vikunjaWrite } = parsed;
  const task = { id: identifier.parse(parsed.task?.id ?? parsed.taskId) };
  const receipt: Receipt = { state: 'pending', taskId: task.id, operationId };
  await save(receipt);
  const operation = z
    .object({ id: z.literal(operationId), state: z.string() })
    .parse(await read('/operations/' + operationId));
  const current = scopes.includes('tasks:read')
    ? z
        .object({
          id: z.literal(task.id),
          title: z.literal(action.body.title),
          list: z.object({ id: z.literal(action.body.listId) }),
          sync: z.object({ pending: z.boolean() }),
        })
        .parse(await read('/tasks/' + task.id))
    : null;
  if (
    response.status === 201 &&
    vikunjaWrite === 'done' &&
    operation.state === 'done' &&
    !current?.sync.pending
  ) {
    receipt.state = 'created';
    await save(receipt);
  }
  return { status: receipt.state === 'created' ? 201 : 202, body: receipt };
}
