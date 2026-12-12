import { secretTextSpans } from './redaction.ts';
import { personalSecret } from './memory-tree.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { DiscoveredTransport } from '../ports/discovered.ts';
import { z } from 'zod';

export const dayPilotBase = 'https://daypilot-cr.vercel.app/api/v1';
const lookup =
  /^\/(?:me|schedule\/(?:today|fit\/[\w-]+|plans\/\d{4}-\d{2}-\d{2}|sessions)|briefings\/today|blockers|projects|(?:tasks|decisions)(?:\/[\w-]+)?|agent-updates\/[\w-]+|operations\/[\w-]+)$/;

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
  if (endpoint.replace(/\/$/, '') !== dayPilotBase || target.pathname !== '/api/v1' + path)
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
  const missing = ['schedule:read', 'tasks:read', 'blockers:read'].filter(
    (s) => !scopes.includes(s),
  );
  if (
    missing.length &&
    !['briefings:read', 'updates:submit', 'tasks:capture', 'schedule:propose'].some((s) =>
      scopes.includes(s),
    )
  )
    throw new Error('Missing DayPilot access: ' + missing.join(', ') + ' or briefings:read');
  return scopes;
}

const briefingWindow = z
  .object({
    start: z.iso.datetime({ offset: true }),
    end: z.iso.datetime({ offset: true }),
    state: z.string(),
    title: z.string(),
  })
  .nullable();
const briefing = z.object({
  date: z.iso.date(),
  timezone: z.string(),
  asOf: z.iso.datetime({ offset: true }),
  planRevision: z.number().int().nullable(),
  remainingMinutes: z.number().nonnegative(),
  current: briefingWindow,
  next: briefingWindow,
  actions: z.array(
    z.object({
      taskId: identifier,
      remainingMinutes: z.number().nullable(),
      approvedMinutes: z.number(),
      draftMinutes: z.number(),
    }),
  ),
  blockers: z.array(z.unknown()),
  decisions: z.array(z.unknown()),
});

export function dayPilotBriefing(body: unknown) {
  const brief = briefing.parse(body);
  const format = new Intl.DateTimeFormat('en-CA', {
    dateStyle: 'medium',
    timeStyle: 'long',
    timeZone: brief.timezone,
  });
  const local = (window: typeof brief.current) =>
    window ? [window.start, window.end].map((time) => format.format(new Date(time))) : null;
  return {
    today: 'https://daypilot-cr.vercel.app/today',
    checkedAt: brief.asOf,
    localCurrent: local(brief.current),
    localNext: local(brief.next),
    briefing: body,
  };
}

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
      throw new Error('DayPilot read failed: ' + result.status);
    return result.body;
  }
  const identity = await read('/me');
  const scopes = dayPilotAccess(identity);
  if (
    (action.kind !== 'report' && !scopes.includes('tasks:read')) ||
    (action.kind === 'propose' && !scopes.includes('schedule:read'))
  )
    throw new Error('DayPilot submission requires readback access.');
  const scope =
    action.kind === 'report'
      ? 'updates:submit'
      : action.kind === 'capture'
        ? 'tasks:capture'
        : 'schedule:propose';
  if (!scopes.includes(scope)) throw new Error('Missing DayPilot scope: ' + scope);
  const account = hash(
    z.object({ user: z.object({ username: z.string().min(1) }) }).parse(identity).user.username,
  );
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
  if (action.kind === 'capture') {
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
  } else if (action.kind === 'propose' || action.body.taskId) {
    const task =
      action.kind === 'report'
        ? identifier.parse(action.body.taskId)
        : action.body.sessions[0].taskId;
    z.object({ id: z.literal(task), closed: z.literal(false) }).parse(await read('/tasks/' + task));
  }
  const key = randomUUID();
  const claim = await lock(async (client) => {
    await input.check(client);
    const task = (
      await client.query<{ id: string; revision: number }>(
        `SELECT t.id,t.revision FROM tasks t JOIN turns u ON u.task_id=t.id AND u.owner_id=t.owner_id
     WHERE t.owner_id=$1 AND u.id=$2 AND t.state='open' AND t.revision=u.task_revision FOR SHARE OF t`,
        [owner, turnId],
      )
    ).rows[0];
    if (!task)
      throw new Error(
        'Use an active saved task at its current revision for a DayPilot submission.',
      );
    const update =
      action.kind === 'report'
        ? { ...action.body, origin: 'Nod', workRef: hash([owner, task.id]) }
        : undefined;
    const event = update
      ? {
          ...update,
          eventRef: hash([update.workRef, update.eventRef]),
          ...(update.corrects ? { corrects: hash([update.workRef, update.corrects]) } : {}),
        }
      : undefined;
    const intentKey = event ? hash([event.origin, event.eventRef]) : intent;
    const fingerprint = hash(event ?? action.body);
    if (event) {
      const prior = await client.query(
        "SELECT 1 FROM daypilot_receipts WHERE owner_id=$1 AND task_id=$2 AND kind='report' AND account<>$3",
        [owner, task.id, account],
      );
      if (prior.rowCount)
        throw new Error('DayPilot reporting account changed. Reconcile before acting.');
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
        { state: 'uncertain', event, eventLabel: update?.eventRef },
      ],
    );
    if (added.rowCount) return { new: true as const, task, event };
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
        previous: claim.receipt,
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
            event: claim.event,
            eventLabel: action.kind === 'report' ? action.body.eventRef : undefined,
          },
        ],
      );
    });
  const dispatched = await lock(async (client) => {
    await input.check(client);
    const current = await client.query(
      "SELECT 1 FROM tasks WHERE id=$1 AND owner_id=$2 AND revision=$3 AND state='open' FOR SHARE",
      [claim.task.id, owner, claim.task.revision],
    );
    if (!current.rowCount) throw new Error('The task changed before submission.');
    signal?.throwIfAborted();
    const result = request(
      dayPilotBase + action.path,
      { 'Idempotency-Key': key, 'X-DayPilot-Strict-Writes': '1' },
      'POST',
      claim.event ?? action.body,
      signal,
    );
    void result.catch(() => {});
    return { result };
  });
  const response = await dispatched.result;
  if (!('body' in response) || ![201, 202].includes(response.status))
    throw new Error('Unconfirmed DayPilot submission: ' + response.status);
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
  const current = z
    .object({
      id: z.literal(task.id),
      title: z.literal(action.body.title),
      list: z.object({ id: z.literal(action.body.listId) }),
      sync: z.object({ pending: z.boolean() }),
    })
    .parse(await read('/tasks/' + task.id));
  if (
    response.status === 201 &&
    vikunjaWrite === 'done' &&
    operation.state === 'done' &&
    !current.sync.pending
  ) {
    receipt.state = 'created';
    await save(receipt);
  }
  return { status: receipt.state === 'created' ? 201 : 202, body: receipt };
}
