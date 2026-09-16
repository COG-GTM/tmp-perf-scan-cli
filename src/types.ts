export interface PullRequest {
  pr_url: string;
  pr_state: string;
}

export interface Session {
  session_id: string;
  url: string;
  status: string;
  title: string;
  tags: string[];
  playbook_id: string | null;
  user_id: string | null;
  org_id: string | null;
  created_at: number;
  updated_at: number;
  is_archived: boolean;
  acus_consumed: number | null;
  pull_requests: PullRequest[] | null;
  parent_session_id: string | null;
  child_session_ids: string[] | null;
  service_user_id: string | null;
  category: string | null;
  subcategory: string | null;
  origin: string | null;
  automation_id: string | null;
  structured_output: unknown;
  devin_mode: string | null;
  status_detail: string | null;
  security_profile: unknown;
}

export interface Message {
  event_id: string;
  source: 'user' | 'devin' | string;
  message: string;
  created_at: number;
  username: string | null;
  user_id: string | null;
  origin: string | null;
}

export interface Page<T> {
  items: T[];
  end_cursor: string | null;
  has_next_page: boolean;
  total: number | null;
}

export interface PermCheck {
  id: 'list' | 'messages' | 'tagFilter' | 'automations';
  label: string;
  ok: boolean;
  skipped?: boolean;
  httpStatus: number | null;
  detail: string;
}

export interface Config {
  version: 1;
  apiKey: string;
  /** Organization the key belongs to (`org_…`); every API route is scoped to it. */
  orgId: string;
  tag: string;
  /** `owner/repo` → local checkout path; Deploy and Checkout only look here. */
  repos: Record<string, string>;
  /** Extra flags for the interactive `devin` CLI Deploy starts, e.g. `--model opus`. */
  devinExtraArgs: string;
  messagesEnabled: boolean;
  /** Performance scan automation id (auto-…) shown at the top of the list; empty = not shown. */
  scanAutomationId: string;
}

/** `GET /organizations/{org}/automations/{id}` — only the fields the list indicator uses. */
export interface Automation {
  automation_id: string;
  name: string;
  enabled: boolean;
  triggers: AutomationTrigger[];
  last_invocation: { fired_at: number; status: string } | null;
}

export interface AutomationTrigger {
  trigger_id: string;
  event_type: string;
  conditions: { any: Array<{ all: Array<{ field: string; operator: string; value: unknown }> }> } | null;
}

export type AutomationRole = 'scan';

/** One automation indicator row: what the list needs, resolved from the API (or the mock fixture). */
export interface AutomationInfo {
  id: string;
  role: AutomationRole;
  name: string | null;
  enabled: boolean;
  /** RRULE texts of its schedule triggers; the next run is computed from these at render time. */
  recurrences: string[];
  lastFiredAt: number | null;
  /** Root session of its most recent run, or null if it never ran (or the run could not be resolved). */
  latestRunSessionUrl: string | null;
  /** Where Enter takes you: the latest run (a scan's findings tab), else the automation page. */
  latestRunUrl: string;
  error: string | null;
}

export interface Playbook {
  name: string;
  prompt: string;
  updatedAt: string;
}

/** `.cou-ads-perf/playbooks.json`: the one playbook Deploy runs. v1 files (a list) are migrated on load. */
export interface PlaybooksFile {
  version: 2;
  deploy: Playbook;
}
