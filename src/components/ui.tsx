import React, { useEffect, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import Spinner from 'ink-spinner';
import { hasPr } from '../remediation.js';
import { useStore } from '../store.js';
import type { PermCheck } from '../types.js';

export function useTerminalSize(): { columns: number; rows: number } {
  const { stdout } = useStdout();
  const read = () => ({ columns: stdout.columns || 100, rows: stdout.rows || 30 });
  const [size, setSize] = useState(read);
  useEffect(() => {
    const onResize = () => setSize(read());
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);
  return { columns: size.columns, rows: Math.max(8, size.rows) };
}

/** `useInput` for screens. */
export function useKeys(handler: Parameters<typeof useInput>[0], options?: { isActive?: boolean }): void {
  useInput(handler, { isActive: options?.isActive ?? true });
}

/** Inline activity marker for a cloud session that is still working. */
export function Working({ color = 'yellow' }: { color?: string }) {
  return (
    <Text color={color}>
      <Spinner type="dots" />
    </Text>
  );
}

export function Header({ subtitle }: { subtitle?: string }) {
  const s = useStore();
  const withPr = s.sessions.filter((sess) => hasPr(sess, s.messages[sess.session_id])).length;
  return (
    <Box flexDirection="column">
      <Box flexWrap="wrap">
        <Text bold color="cyan">cou-ads-perf</Text>
        <Text dimColor> · tag: </Text>
        <Text color="magenta">{s.tag}</Text>
        <Text dimColor> · </Text>
        <Text>{withPr} with PR / {s.sessions.length} tagged</Text>
        <Text dimColor> · devin </Text>
        <Text color={s.devinOnPath ? 'green' : 'red'}>{s.devinOnPath ? '✓' : '✗'}</Text>
        {s.mock ? <Text color="yellow"> · MOCK</Text> : null}
        {subtitle ? <Text dimColor> · {subtitle}</Text> : null}
      </Box>
      {s.warnings.map((w, i) => (
        <Text key={i} color="yellow">warning: {w}</Text>
      ))}
    </Box>
  );
}

export type Hint = [key: string, label: string];

export function KeyHints({ hints, extra, dim }: { hints: Hint[]; extra?: string; dim?: boolean }) {
  return (
    <Box flexWrap="wrap">
      {hints.map(([k, l], i) => (
        <Text key={i}>
          <Text color={dim ? undefined : 'cyan'} bold={!dim} dimColor={dim}>{k}</Text>
          <Text dimColor> {l}{i < hints.length - 1 ? ' · ' : ''}</Text>
        </Text>
      ))}
      {extra ? <Text dimColor>  {extra}</Text> : null}
    </Box>
  );
}

export type ButtonColor = 'green' | 'blue' | 'magenta' | 'cyan' | 'gray' | 'red' | 'yellow';

/** A large, unmistakable action: `[ key  Label ]` on a solid background. Focused buttons get a pointer and bold text. */
export function Button({ hotkey, label, color, focused, disabled }: { hotkey: string; label: string; color: ButtonColor; focused: boolean; disabled?: boolean }) {
  const bg = disabled ? 'gray' : color;
  return (
    <Box marginRight={2}>
      <Text color={focused ? 'white' : undefined} bold={focused}>{focused ? '▸' : ' '}</Text>
      <Text backgroundColor={bg} color={disabled ? 'white' : 'black'} bold={focused} dimColor={disabled}>
        {' '}{hotkey} {' '}{label}{' '}
      </Text>
    </Box>
  );
}

export function StatusLine() {
  const s = useStore();
  if (!s.status) return null;
  const isErr = /^(error|refused|failed|no |cannot|osascript)/i.test(s.status);
  return <Text color={isErr ? 'red' : 'green'}>{s.status}</Text>;
}

export function Loading({ label }: { label: string }) {
  return (
    <Text>
      <Text color="cyan"><Spinner type="dots" /></Text> {label}
    </Text>
  );
}

export function ErrorBanner({ message }: { message: string }) {
  return (
    <Box borderStyle="round" borderColor="red" paddingX={1}>
      <Text color="red">error: {message}</Text>
    </Box>
  );
}

export function PermChecklist({ checks }: { checks: PermCheck[] }) {
  return (
    <Box flexDirection="column">
      {checks.map((c) => (
        <Text key={c.id}>
          <Text color={c.ok ? 'green' : c.skipped ? 'gray' : 'red'}>{c.ok ? '✓' : c.skipped ? '○' : '✗'}</Text> {c.label}
          <Text dimColor> {c.httpStatus ? `[${c.httpStatus}] ` : ''}{c.detail}</Text>
        </Text>
      ))}
    </Box>
  );
}

/** Renders a window of `lines` starting at `offset`, `height` rows tall. */
export function ScrollBox({ lines, offset, height, highlight }: { lines: string[]; offset: number; height: number; highlight?: number }) {
  const h = Math.max(1, height);
  const hasMore = lines.length > offset + h;
  const visible = lines.slice(offset, offset + (hasMore ? h - 1 : h));
  const more = lines.length - (offset + visible.length);
  return (
    <Box flexDirection="column">
      {visible.map((l, i) => (
        <Text key={offset + i} inverse={highlight === offset + i} wrap="truncate">{l || ' '}</Text>
      ))}
      {more > 0 ? <Text dimColor>… {more} more line{more === 1 ? '' : 's'} (↓ / PgDn / G)</Text> : null}
    </Box>
  );
}

export function useScroll(total: number, height: number) {
  const [offset, setOffset] = useState(0);
  const max = Math.max(0, total - height);
  const clamp = (n: number) => Math.min(max, Math.max(0, n));
  useEffect(() => setOffset((o) => clamp(o)), [total, height]);
  return {
    offset: clamp(offset),
    up: (n = 1) => setOffset((o) => clamp(o - n)),
    down: (n = 1) => setOffset((o) => clamp(o + n)),
    top: () => setOffset(0),
    bottom: () => setOffset(max),
    set: setOffset,
  };
}

export function Field({ label, value, width = 18 }: { label: string; value: React.ReactNode; width?: number }) {
  return (
    <Box>
      <Box width={width}><Text dimColor>{label}</Text></Box>
      <Text wrap="truncate-end">{value}</Text>
    </Box>
  );
}
