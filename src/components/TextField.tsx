import React, { useEffect, useState } from 'react';
import { Text } from 'ink';
import { useKeys } from './ui.js';

export interface TextFieldProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  focus?: boolean;
  mask?: string;
  placeholder?: string;
}

/**
 * Single-line text input. Unlike ink-text-input it ignores ctrl/meta chords (so screen-level
 * shortcuts like Ctrl+S never leak characters into the field) and supports Ctrl+U to clear.
 */
export function TextField({ value, onChange, onSubmit, focus = true, mask, placeholder }: TextFieldProps) {
  const [cursor, setCursor] = useState(value.length);
  useEffect(() => setCursor((c) => Math.min(c, value.length)), [value]);

  useKeys(
    (input, key) => {
      if (key.ctrl && input === 'u') return onChange('');
      if (key.ctrl || key.meta || key.tab || key.upArrow || key.downArrow || key.escape || key.pageUp || key.pageDown) return;
      if (key.return) return onSubmit?.(value);
      if (key.leftArrow) return setCursor((c) => Math.max(0, c - 1));
      if (key.rightArrow) return setCursor((c) => Math.min(value.length, c + 1));
      if (key.home) return setCursor(0);
      if (key.end) return setCursor(value.length);
      if (key.backspace || key.delete) {
        if (cursor === 0) return;
        onChange(value.slice(0, cursor - 1) + value.slice(cursor));
        return setCursor(cursor - 1);
      }
      // A paste arrives as one chunk; a newline inside it ends the input like Enter would.
      const nl = input.search(/[\r\n]/);
      const text = (nl === -1 ? input : input.slice(0, nl)).replace(/[\r\n]/g, '');
      const next = value.slice(0, cursor) + text + value.slice(cursor);
      if (text) {
        onChange(next);
        setCursor(cursor + text.length);
      }
      if (nl !== -1) onSubmit?.(next);
    },
    { isActive: focus },
  );

  const shown = mask ? mask.repeat(value.length) : value;
  if (!value && placeholder) {
    return (
      <Text>
        {focus ? <Text inverse>{placeholder[0]}</Text> : null}
        <Text dimColor>{focus ? placeholder.slice(1) : placeholder}</Text>
      </Text>
    );
  }
  if (!focus) return <Text>{shown}</Text>;
  const before = shown.slice(0, cursor);
  const at = shown.slice(cursor, cursor + 1) || ' ';
  const after = shown.slice(cursor + 1);
  return (
    <Text>
      {before}
      <Text inverse>{at}</Text>
      {after}
    </Text>
  );
}
