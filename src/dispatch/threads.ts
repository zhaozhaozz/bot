import type { Store, Row } from '../storage/database.js';
import type { ReadStore } from '../storage/sql-telemetry.js';
import type { Decision } from './store.js';

export interface ThreadTurn {
  event_id: string;
  event_type: string;
  object: { type: string; number: number | null };
  summary: string;
  decision: 'create' | 'continue' | 'ignore';
  role: string | null;
  writes: string[] | null;
  created: string[];
  continued: string[];
  reason: string;
  rule: string | null;
  at: string;
}

export interface DispatchThread {
  thread_key: string;
  repository_id: string;
  object_type: string;
  object_number: number | null;
  messages: ThreadTurn[];
  summary: string | null;
  active_task_id: string | null;
  updated_at: string | null;
}

/** Resolves the root Issue number for a bot PR opened from an Issue development task, if any. */
export function rootIssueOfBotPr(store: Store, repositoryId: string, prNumber: number): number | null {
  if (!store.hasTable('bot_pull_requests') || !Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  const root = store.get(
    `SELECT COALESCE(t.object_number, json_extract(t.input,'$.target.number')) AS issue_number
     FROM bot_pull_requests p JOIN tasks t ON t.id=p.source_task_id
     WHERE p.repository_id=? AND p.number=?
       AND COALESCE(t.object_number, json_extract(t.input,'$.target.number')) IS NOT NULL
       AND (t.kind='development.issue' OR json_extract(t.input,'$.target.type')='issue')
     LIMIT 1`,
    repositoryId,
    prNumber,
  );
  const num = root?.issue_number != null ? Number(root.issue_number) : NaN;
  return Number.isSafeInteger(num) && num >= 1 ? num : null;
}

/** Resolves bot PR numbers opened from an Issue development task on `issueNumber`. */
export function botPullRequestsOfIssue(store: Store, repositoryId: string, issueNumber: number): number[] {
  if (!store.hasTable('bot_pull_requests') || !Number.isSafeInteger(issueNumber) || issueNumber < 1) return [];
  return store.all(
    `SELECT p.number FROM bot_pull_requests p JOIN tasks t ON t.id=p.source_task_id
     WHERE p.repository_id=?
       AND COALESCE(t.object_number, json_extract(t.input,'$.target.number'))=?
       AND (t.kind='development.issue' OR json_extract(t.input,'$.target.type')='issue')
     ORDER BY p.number DESC`,
    repositoryId,
    issueNumber,
  ).map(r => Number(r.number));
}

/**
 * Deterministic Object Manager thread key (#1122):
 * - Root Issue: `<repo>:issue:<number>`
 * - Bot PR opened from a root Issue: linked back to `<repo>:issue:<rootIssue>` so Issue + bot PR share one Manager thread!
 * - Standalone PR: `<repo>:pr:<number>`
 * - Domain events: `<repo>:release:<version>`, `<repo>:actions:<workflow>`, `<repo>:schedule:<id>`
 *
 * Every key starts with its repository id, so lookups of a thread's events filter by thread_key alone and reach the
 * dispatch_events_thread index (#1350).
 */
export function threadKey(store: Store, event: Record<string, any>): string {
  if (typeof event.thread_key === 'string' && event.thread_key) return event.thread_key;
  const repo = String(event.repository_id);
  const objectType = event.object_type ? String(event.object_type) : null;
  const objectNumber = event.object_number != null ? Number(event.object_number) : null;
  if (objectType === 'issue' && objectNumber) return `${repo}:issue:${objectNumber}`;
  if (objectType === 'pr' && objectNumber) {
    const rootIssue = rootIssueOfBotPr(store, repo, objectNumber);
    if (rootIssue) return `${repo}:issue:${rootIssue}`;
    return `${repo}:pr:${objectNumber}`;
  }
  let facts: any = {};
  try { facts = typeof event.facts === 'string' ? JSON.parse(event.facts) : event.facts ?? {}; } catch { facts = {}; }
  if (event.source === 'release' || event.type === 'release.manual') {
    return `${repo}:release:${String(facts?.release?.version ?? event.event_key ?? event.id)}`;
  }
  if (event.source === 'actions' || event.type === 'actions.run_failed') {
    return `${repo}:actions:${String(facts?.run?.workflow ?? facts?.run?.id ?? event.event_key ?? event.id)}`;
  }
  if (event.source === 'schedule' || event.type === 'schedule.due') {
    return `${repo}:schedule:${String(facts?.schedule_id ?? facts?.occurrence_id ?? event.event_key ?? event.id)}`;
  }
  if (event.type === 'caretaking.manual') {
    return `${repo}:caretaking`;
  }
  return `${repo}:event:${String(event.event_key ?? event.id)}`;
}

export function readDispatchThread(store: ReadStore, key: string, repositoryId = ''): DispatchThread {
  if (!store.hasTable('dispatch_threads')) {
    return { thread_key: key, repository_id: repositoryId, object_type: 'event', object_number: null, messages: [], summary: null, active_task_id: null, updated_at: null };
  }
  const row = store.get('SELECT * FROM dispatch_threads WHERE thread_key=?', key);
  if (!row) {
    const parts = key.split(':');
    return {
      thread_key: key,
      repository_id: repositoryId || parts[0] || '',
      object_type: parts[1] || 'event',
      object_number: parts[2] && /^\d+$/.test(parts[2]) ? Number(parts[2]) : null,
      messages: [],
      summary: null,
      active_task_id: null,
      updated_at: null,
    };
  }
  let messages: ThreadTurn[] = [];
  try { messages = JSON.parse(String(row.messages || '[]')); } catch { messages = []; }
  return {
    thread_key: String(row.thread_key),
    repository_id: String(row.repository_id),
    object_type: String(row.object_type),
    object_number: row.object_number != null ? Number(row.object_number) : null,
    messages,
    summary: row.summary ? String(row.summary) : null,
    active_task_id: row.active_task_id ? String(row.active_task_id) : null,
    updated_at: row.updated_at ? String(row.updated_at) : null,
  };
}

export function appendDispatchThread(
  store: Store,
  event: Row,
  checked: Decision,
  created: string[],
  continued: string[],
  now: string,
  trackContinuedAsActive = true,
) {
  if (!store.hasTable('dispatch_threads')) return;
  const key = threadKey(store, event);
  const current = readDispatchThread(store, key, String(event.repository_id));
  const turn: ThreadTurn = {
    event_id: String(event.id),
    event_type: String(event.type),
    object: { type: String(event.object_type ?? current.object_type), number: event.object_number != null ? Number(event.object_number) : null },
    summary: String(event.summary).slice(0, 240),
    decision: checked.decision,
    role: checked.role ?? null,
    writes: checked.writes ?? null,
    created,
    continued,
    reason: checked.reason.slice(0, 400),
    rule: checked.rule?.id ?? null,
    at: now,
  };
  const all = [...current.messages.filter(m => m.event_id !== turn.event_id), turn];
  let summary = current.summary;
  let kept = all;
  if (all.length > 20) {
    const folded = all.slice(0, all.length - 14);
    kept = all.slice(all.length - 14);
    const lines = folded.map(item => `[${item.at.slice(0, 19)}] ${item.event_type} -> ${item.decision}${item.role ? `(${item.role})` : ''}: ${item.reason.slice(0, 120)}`);
    summary = [summary, ...lines].filter(Boolean).join('\n').slice(-4000);
  }
  const activeTaskId = created[0] ?? (trackContinuedAsActive ? continued[0] : null) ?? current.active_task_id;
  store.run(
    `INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(thread_key) DO UPDATE SET messages=excluded.messages,summary=excluded.summary,active_task_id=excluded.active_task_id,updated_at=excluded.updated_at`,
    key,
    String(event.repository_id),
    current.object_type,
    current.object_number,
    JSON.stringify(kept),
    summary,
    activeTaskId,
    now,
  );
}
