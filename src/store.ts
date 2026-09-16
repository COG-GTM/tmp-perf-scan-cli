import { useSyncExternalStore } from 'react';
import type { Resolution } from './remediation.js';
import type { AutomationInfo, Config, Message, PlaybooksFile, Session } from './types.js';

export type Screen =
  | { name: 'setup'; reason?: string }
  | { name: 'list' }
  | { name: 'detail'; sessionId: string }
  | { name: 'settings' }
  | { name: 'checkout'; sessionId: string }
  | { name: 'launch'; sessionId: string; action?: 'deploy' }
  | { name: 'adjust'; sessionId: string }
  | { name: 'playbookEdit' }
  | { name: 'resolve'; sessionId: string; resolution: Resolution };

export interface AppState {
  config: Config;
  configPath: string;
  tag: string;
  showAll: boolean;
  mock: boolean;
  sessions: Session[];
  /** Indicator row for the configured scan automation (empty when unset or unavailable). */
  automations: AutomationInfo[];
  loading: boolean;
  error: string | null;
  cursor: number;
  screens: Screen[];
  playbooks: PlaybooksFile;
  messages: Record<string, Message[]>;
  devinOnPath: boolean;
  status: string | null;
  warnings: string[];
}

type Listener = () => void;

let state: AppState | null = null;
const listeners = new Set<Listener>();

export function initStore(initial: AppState): void {
  state = initial;
}

export function getState(): AppState {
  if (!state) throw new Error('store not initialised');
  return state;
}

export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
  const cur = getState();
  const next = typeof patch === 'function' ? patch(cur) : patch;
  state = { ...cur, ...next };
  for (const l of listeners) l();
}

function subscribe(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useStore(): AppState {
  return useSyncExternalStore(subscribe, getState, getState);
}

export function push(screen: Screen): void {
  setState((s) => ({ screens: [...s.screens, screen], status: null }));
}

export function pop(): void {
  setState((s) => ({ screens: s.screens.length > 1 ? s.screens.slice(0, -1) : s.screens, status: null }));
}

export function replace(screen: Screen): void {
  setState((s) => ({ screens: [...s.screens.slice(0, -1), screen], status: null }));
}

/** Back to the sessions list, unwinding everything above it (used once a session left the list). */
export function popToList(status: string | null = null): void {
  setState((s) => {
    const i = s.screens.findIndex((x) => x.name === 'list');
    return { screens: i >= 0 ? s.screens.slice(0, i + 1) : s.screens, status };
  });
}

export function setStatus(status: string | null): void {
  setState({ status });
}
