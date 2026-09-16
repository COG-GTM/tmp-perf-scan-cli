import type { Automation, Message, Page, PermCheck, Session } from '../types.js';

export const DEFAULT_BASE_URL = 'https://api.devin.ai/v3';

/** Where an automation lives in the webapp; the API only knows it by `auto-<hex>`. */
export function automationPageUrl(automationId: string): string {
  return `https://app.devin.ai/automations/${automationId.replace(/^auto-/, '')}`;
}

export type FetchFn = typeof fetch;

export class ApiError extends Error {
  constructor(public status: number, public detail: string, public url: string) {
    super(`HTTP ${status} ${detail}`.trim());
    this.name = 'ApiError';
  }
}

async function readDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text);
    return j.detail || j.title || text.slice(0, 200);
  } catch {
    return text.slice(0, 200) || res.statusText;
  }
}

/**
 * Client for one organization: every route is `{baseUrl}/organizations/{orgId}/…`,
 * so an org-scoped API key (View/Manage sessions + View automations) is enough.
 */
export class DevinApi {
  private readonly orgBase: string;

  constructor(
    private apiKey: string,
    orgId: string,
    baseUrl: string = DEFAULT_BASE_URL,
    private fetchFn: FetchFn = fetch,
  ) {
    this.orgBase = `${baseUrl.replace(/\/$/, '')}/organizations/${encodeURIComponent(orgId)}`;
  }

  private async get<T>(pathname: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
    const url = new URL(this.orgBase + pathname);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const res = await this.fetchFn(url.toString(), {
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new ApiError(res.status, await readDetail(res), url.toString());
    return (await res.json()) as T;
  }

  private async post<T>(pathname: string, body: unknown, method: 'POST' | 'PUT' = 'POST'): Promise<T> {
    const url = this.orgBase + pathname;
    const res = await this.fetchFn(url, {
      method,
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new ApiError(res.status, await readDetail(res), url);
    return (await res.json()) as T;
  }

  /** Org routes page with `first` (page size) and `after` (the previous page's `end_cursor`). */
  private async paginate<T>(pathname: string, query: Record<string, string | number | undefined>): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 1000; guard++) {
      const page = await this.get<Page<T>>(pathname, { ...query, first: 100, after: cursor });
      out.push(...(page.items || []));
      if (!page.has_next_page || !page.end_cursor) break;
      cursor = page.end_cursor;
    }
    return out;
  }

  listSessionsByTag(tag: string): Promise<Session[]> {
    return this.paginate<Session>('/sessions', { tags: tag });
  }

  getSession(id: string): Promise<Session> {
    return this.get<Session>(`/sessions/${encodeURIComponent(id)}`);
  }

  listMessages(sessionId: string): Promise<Message[]> {
    return this.paginate<Message>(`/sessions/${encodeURIComponent(sessionId)}/messages`, {});
  }

  /**
   * Appends a user message to an existing cloud session (resuming it if it was
   * suspended) and returns the session as the API now sees it — same URL, new status.
   */
  sendMessage(sessionId: string, message: string): Promise<Session> {
    return this.post<Session>(`/sessions/${encodeURIComponent(sessionId)}/messages`, { message });
  }

  /** Replaces a session's tags (`PUT …/tags`); the response echoes the tags now on the session. */
  async setTags(sessionId: string, tags: string[]): Promise<string[]> {
    const r = await this.post<{ tags?: string[] }>(`/sessions/${encodeURIComponent(sessionId)}/tags`, { tags }, 'PUT');
    return r.tags ?? tags;
  }

  getAutomation(automationId: string): Promise<Automation> {
    return this.get<Automation>(`/automations/${encodeURIComponent(automationId)}`);
  }

  /**
   * Root session of an automation's newest run, or null if it never ran.
   * `/sessions?automation_ids=` returns every session a run spawned (a scan's
   * investigate/validate children, a dispatcher's fix children), so only root
   * sessions count. Pages come newest first: once one holds a root, the rest
   * is older and is not fetched. Null when no page carries a root (never ran,
   * or the payload omits `parent_session_id`).
   */
  async latestAutomationSession(automationId: string): Promise<Session | null> {
    let best: Session | null = null;
    let cursor: string | undefined;
    for (let guard = 0; guard < 1000; guard++) {
      const page = await this.get<Page<Session>>('/sessions', { automation_ids: automationId, first: 100, after: cursor });
      const items = page.items || [];
      best = newest(best, latestRootSession(items));
      if ((best && newestFirst(items)) || !page.has_next_page || !page.end_cursor) break;
      cursor = page.end_cursor;
    }
    return best;
  }

  async validateKey(tag: string): Promise<PermCheck[]> {
    const checks: PermCheck[] = [];
    let firstId: string | null = null;
    try {
      const page = await this.get<Page<Session>>('/sessions', { first: 1 });
      firstId = page.items?.[0]?.session_id ?? null;
      checks.push({ id: 'list', label: 'List sessions', ok: true, httpStatus: 200, detail: `total ${page.total ?? '?'} sessions visible` });
    } catch (e) {
      checks.push({ id: 'list', label: 'List sessions', ok: false, ...errInfo(e) });
    }
    if (!checks[0].ok) {
      checks.push({ id: 'messages', label: 'Read session messages', ok: false, skipped: true, httpStatus: null, detail: 'skipped (list failed)' });
      checks.push({ id: 'tagFilter', label: `Filter by tag "${tag}"`, ok: false, skipped: true, httpStatus: null, detail: 'skipped (list failed)' });
      checks.push({ id: 'automations', label: 'Read automations', ok: false, skipped: true, httpStatus: null, detail: 'skipped (list failed)' });
      return checks;
    }
    if (firstId) {
      try {
        await this.get<Page<Message>>(`/sessions/${encodeURIComponent(firstId)}/messages`, { first: 1 });
        checks.push({ id: 'messages', label: 'Read session messages', ok: true, httpStatus: 200, detail: 'ok' });
      } catch (e) {
        checks.push({ id: 'messages', label: 'Read session messages', ok: false, ...errInfo(e) });
      }
    } else {
      checks.push({ id: 'messages', label: 'Read session messages', ok: true, httpStatus: null, detail: 'no sessions to probe; assumed ok' });
    }
    try {
      const page = await this.get<Page<Session>>('/sessions', { tags: tag, first: 1 });
      checks.push({ id: 'tagFilter', label: `Filter by tag "${tag}"`, ok: true, httpStatus: 200, detail: `${page.total ?? page.items.length} tagged session(s)` });
    } catch (e) {
      checks.push({ id: 'tagFilter', label: `Filter by tag "${tag}"`, ok: false, ...errInfo(e) });
    }
    try {
      await this.get<Page<Automation>>('/automations', { first: 1 });
      checks.push({ id: 'automations', label: 'Read automations', ok: true, httpStatus: 200, detail: 'ok' });
    } catch (e) {
      checks.push({ id: 'automations', label: 'Read automations', ok: false, ...errInfo(e) });
    }
    return checks;
  }
}

function errInfo(e: unknown): { httpStatus: number | null; detail: string } {
  if (e instanceof ApiError) return { httpStatus: e.status, detail: e.detail || e.message };
  return { httpStatus: null, detail: (e as Error)?.message || String(e) };
}

export function filterSuspended(sessions: Session[]): Session[] {
  return sessions.filter((s) => s.status === 'suspended');
}

export function sortByCreated(sessions: Session[]): Session[] {
  return [...sessions].sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
}

function newest(a: Session | null, b: Session | null): Session | null {
  if (!a || !b) return a ?? b;
  return (b.created_at || 0) > (a.created_at || 0) ? b : a;
}

function newestFirst(sessions: Session[]): boolean {
  return sessions.every((s, i) => i === 0 || (s.created_at || 0) <= (sessions[i - 1].created_at || 0));
}

/**
 * Whether a session is the root of its run: `parent_session_id` is null. A
 * payload without the field cannot be told apart from a child (scan
 * investigate/validate children carry no distinguishing tag), so it never
 * counts as a root; the caller then falls back to the automation page.
 */
export function isRootSession(s: Session): boolean {
  return s.parent_session_id === null;
}

/** The newest root session among `sessions`, or null if all are children. */
export function latestRootSession(sessions: Session[]): Session | null {
  return sessions.filter(isRootSession).reduce<Session | null>(newest, null);
}
