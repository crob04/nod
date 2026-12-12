import { z } from 'zod';

export const dayPilotBase = 'https://daypilot-cr.vercel.app/api/v1';
const lookup =
  /^\/(?:me|schedule\/(?:today|plans\/\d{4}-\d{2}-\d{2}|sessions)|briefings\/today|blockers|projects|(?:tasks|decisions)(?:\/[\w-]+)?|operations\/[\w-]+)$/;

export function dayPilotRequest(endpoint: string, url: string, method: string, body: unknown) {
  const target = new URL(url);
  if (target.origin !== new URL(dayPilotBase).origin) return;
  const path = target.pathname.slice('/api/v1'.length);
  if (endpoint.replace(/\/$/, '') !== dayPilotBase || target.pathname !== '/api/v1' + path)
    throw new Error('Use the fixed DayPilot API connection.');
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
  if (missing.length) throw new Error('Missing DayPilot access: ' + missing.join(', '));
  return scopes;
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
