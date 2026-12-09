import { partialParse } from '../_vendor/partial-json-parser/parser';
import type { ToolInputJsonState } from './tool-input-json';

export const JSON_BUF_PROPERTY = '__json_buf';
export const TOOL_INPUT_STATE_PROPERTY = '__tool_input_state';

/** Reads the incremental snapshot engine attached to a streamed tool-use block. */
export function getToolInputState(block: unknown): ToolInputJsonState | undefined {
  return (block as Record<string, unknown>)[TOOL_INPUT_STATE_PROPERTY] as ToolInputJsonState | undefined;
}

/**
 * Copies a tool-use block with an updated `__json_buf`, installing `.input` as
 * a memoized getter so the partial-JSON parse happens on first read instead of
 * on every delta. The incremental `state` feeds the per-delta `inputJson`
 * snapshots; it is carried across the per-delta block copies.
 */
export function withLazyInput<T extends { input: unknown }>(
  prev: T,
  jsonBuf: string,
  state?: ToolInputJsonState,
): T {
  const next = {} as T;
  for (const key of Object.keys(prev) as (keyof T)[]) {
    if (key !== 'input') next[key] = prev[key];
  }
  Object.defineProperty(next, JSON_BUF_PROPERTY, { value: jsonBuf, enumerable: false, writable: true });
  if (state) {
    Object.defineProperty(next, TOOL_INPUT_STATE_PROPERTY, {
      value: state,
      enumerable: false,
      writable: true,
    });
  }
  let input: unknown;
  let parsed = false;
  Object.defineProperty(next, 'input', {
    enumerable: true,
    configurable: true,
    get() {
      if (!parsed) {
        input = jsonBuf ? partialParse(jsonBuf) : {};
        parsed = true;
      }
      return input;
    },
  });
  return next;
}
