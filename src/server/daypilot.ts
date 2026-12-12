import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { DiscoveredTransport } from '../ports/discovered.ts';
import { z } from 'zod';

export const dayPilotBase = 'https://daypilot-cr.vercel.app/api/v1';
const lookup =
  /^\/(?:me|schedule\/(?:today|fit\/[\w-]+|plans\/\d{4}-\d{2}-\d{2}|sessions)|briefings\/today|blockers|projects|(?:tasks|decisions)(?:\/[\w-]+)?|operations\/[\w-]+)$/;

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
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
  if (missing.length && !scopes.includes('briefings:read'))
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
    !scopes.includes('tasks:read') ||
    (action.kind === 'propose' && !scopes.includes('schedule:read'))
  )
    throw new Error('DayPilot submission requires readback access.');
  const scope = action.kind === 'capture' ? 'tasks:capture' : 'schedule:propose';
  if (!scopes.includes(scope)) throw new Error('Missing DayPilot scope: ' + scope);
  const account = hash(
    z.object({ user: z.object({ username: z.string().min(1) }) }).parse(identity).user.username,
  );
  const session = action.kind === 'propose' ? action.body.sessions[0] : undefined;
  const intent = hash(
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
  } else {
    const task = action.body.sessions[0].taskId;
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
    const added = await client.query(
      `INSERT INTO daypilot_receipts(owner_id,account,intent,operation_key,connection_id,task_id,revision,kind,arguments_hash,receipt)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [
        owner,
        account,
        intent,
        key,
        input.connectionId,
        task.id,
        task.revision,
        action.kind,
        hash(action.body),
        { state: 'uncertain' },
      ],
    );
    if (added.rowCount) return { new: true as const, task };
    const previous = (
      await client.query<{ receipt: Receipt; arguments_hash: string }>(
        'SELECT receipt,arguments_hash FROM daypilot_receipts WHERE owner_id=$1 AND account=$2 AND intent=$3',
        [owner, account, intent],
      )
    ).rows[0];
    return {
      new: false as const,
      receipt: previous.receipt,
      changed: previous.arguments_hash !== hash(action.body),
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
        [owner, key, receipt],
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
      action.body,
      signal,
    );
    void result.catch(() => {});
    return { result };
  });
  const response = await dispatched.result;
  if (!('body' in response) || ![201, 202].includes(response.status))
    throw new Error('Unconfirmed DayPilot submission: ' + response.status);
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
