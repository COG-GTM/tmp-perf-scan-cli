import type { PullRequest } from './types.js';

const pad2 = (n: number) => String(n).padStart(2, '0');

export function fmtDate(unixSeconds: number | null | undefined): string {
  if (unixSeconds == null || !Number.isFinite(unixSeconds)) return '—';
  const ms = unixSeconds > 1e11 ? unixSeconds : unixSeconds * 1000;
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtAcu(n: number | null | undefined): string {
  return n == null ? '—' : n.toFixed(2);
}

export function truncate(str: string, n: number): string {
  if (n <= 0) return '';
  if (str.length <= n) return str;
  return n <= 1 ? '…' : str.slice(0, n - 1) + '…';
}

export function padRight(str: string, n: number): string {
  return truncate(str, n).padEnd(n, ' ');
}

export function padLeft(str: string, n: number): string {
  return truncate(str, n).padStart(n, ' ');
}

export function prIndicator(prs: PullRequest[] | null | undefined): string {
  if (!prs || prs.length === 0) return '—';
  const state = (prs[0].pr_state || '').toLowerCase();
  if (state === 'open') return 'PR open';
  if (state === 'merged') return 'PR merged';
  if (state === 'closed') return 'PR closed';
  return state ? `PR ${state}` : 'PR';
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

export function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    let line = raw;
    while (line.length > width) {
      let cut = line.lastIndexOf(' ', width);
      if (cut <= 0) cut = width;
      out.push(line.slice(0, cut));
      line = line.slice(cut).replace(/^\s+/, '');
    }
    out.push(line);
  }
  return out;
}

export function splitArgs(input: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < input.length) cur += input[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < input.length) {
      cur += input[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) args.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) args.push(cur);
  return args;
}
