import { isDeepStrictEqual } from 'node:util';
import { describe, expect, test } from 'vitest';
import { AnthropicError } from '@anthropic-ai/sdk/error';
import { MessageStream } from '@anthropic-ai/sdk/lib/MessageStream';
import { BetaMessageStream } from '@anthropic-ai/sdk/lib/BetaMessageStream';
import { ToolInputJsonState } from '@anthropic-ai/sdk/internal/tool-input-json';
import { partialParse } from '@anthropic-ai/sdk/_vendor/partial-json-parser/parser';

function chunkBySize(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function mixedDocument(): string {
  return JSON.stringify({
    schema: 'tool_call_v2',
    request_id: 'req_0123456789abcdef',
    query: {
      text: 'search for "quoted" and a \\ backslash and émoji 😀',
      limit: 42,
      offset: 0,
      ratio: 0.875,
      active: true,
      missing: null,
      include: ['a', 'b', 'c', { nested: true, values: [1, 2, 3.5, 1e-3] }],
      filters: { codes: [10, 20, 30], tags: ['x', 'y'] },
    },
    description: 'a reasonably long mixed parameter value '.repeat(20),
    items: Array.from({ length: 24 }, (_, i) => ({
      id: i,
      name: `item-${i}-${'z'.repeat(i % 12)} "q"`,
      ok: i % 2 === 0,
      score: Number((i * 0.125).toFixed(3)),
      meta: { n: i * 7, flag: i % 3 === 0 },
    })),
  });
}

function toolStreamNdjson(json: string, chunks: string[]): string {
  const events: unknown[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_perf_test',
        type: 'message',
        role: 'assistant',
        content: [],
        model: 'claude-opus-4-8',
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_perf', name: 'big_tool', input: {} },
    },
  ];
  for (const partial_json of chunks) {
    events.push({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json },
    });
  }
  events.push({ type: 'content_block_stop', index: 0 });
  events.push({
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 100 },
  });
  events.push({ type: 'message_stop' });
  return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

interface TestInputJsonStream {
  on(event: 'inputJson', listener: (delta: string, snapshot: unknown) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  done(): Promise<void>;
}

function createTestStream(
  Ctor: typeof MessageStream | typeof BetaMessageStream,
  ndjson: string,
): TestInputJsonStream {
  return Ctor.fromReadableStream(new Response(ndjson).body!) as unknown as TestInputJsonStream;
}

async function collectInputJson(stream: TestInputJsonStream): Promise<{
  snapshots: unknown[];
  deltas: string[];
  errors: AnthropicError[];
}> {
  const snapshots: unknown[] = [];
  const deltas: string[] = [];
  const errors: AnthropicError[] = [];
  stream.on('inputJson', (delta: string, snapshot: unknown) => {
    deltas.push(delta);
    snapshots.push(snapshot);
  });
  stream.on('error', (error) => errors.push(error as AnthropicError));
  await stream.done().catch(() => {});
  return { snapshots, deltas, errors };
}

describe('ToolInputJsonState incremental snapshots', () => {
  test('every boundary equals the one-shot partialParse result, chunked 1..8', () => {
    const doc = mixedDocument();
    for (const size of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const state = new ToolInputJsonState();
      const chunks = chunkBySize(doc, size);
      let prefix = '';
      const held: Array<{ prefix: string; snapshot: unknown }> = [];
      for (const chunk of chunks) {
        state.append(chunk);
        prefix += chunk;
        const snapshot = state.snapshot();
        const expected = partialParse(prefix);
        expect(isDeepStrictEqual(snapshot, expected)).toBe(true);
        held.push({ prefix, snapshot });
      }
      // Delivered snapshots keep their value after later chunks extend the input.
      for (const { prefix, snapshot } of held) {
        expect(isDeepStrictEqual(snapshot, partialParse(prefix))).toBe(true);
      }
    }
  });

  test('an empty prefix delivers {} like the lazy getter does', () => {
    const state = new ToolInputJsonState();
    state.append('');
    expect(state.snapshot()).toEqual({});
  });

  test('throw parity for input the vendored parser rejects', () => {
    const malformed = [
      `{"a": nul}`,
      `{"size": 5GB}`,
      `{"a": 1]`,
      `[1 2 3]`,
      `{"a": - 5}`,
      `{"foo": "bar", "baz": "qux": "quux"}`,
    ];
    for (const text of malformed) {
      const state = new ToolInputJsonState();
      state.append(text);
      expect(() => state.snapshot()).toThrow();
      expect(() => partialParse(text)).toThrow();
    }
  });

  test('catching up several chunks before the first snapshot matches the prefix parse', () => {
    const doc = mixedDocument();
    const chunks = chunkBySize(doc, 3);
    const state = new ToolInputJsonState();
    for (const chunk of chunks.slice(0, 40)) state.append(chunk);
    const prefix = chunks.slice(0, 40).join('');
    expect(isDeepStrictEqual(state.snapshot(), partialParse(prefix))).toBe(true);
  });
});

describe.each([
  ['stable', MessageStream],
  ['beta', BetaMessageStream],
] as const)('%s MessageStream inputJson delivery', (_label, Ctor) => {
  test('per-delta snapshots equal the prefix parse and stay stable, matching between streams', async () => {
    const doc = mixedDocument();
    const chunks = chunkBySize(doc, 3);
    const prefixes: string[] = [];
    let prefix = '';
    for (const chunk of chunks) {
      prefix += chunk;
      prefixes.push(prefix);
    }

    const ndjson = toolStreamNdjson(doc, chunks);
    const { snapshots, deltas, errors } = await collectInputJson(createTestStream(Ctor, ndjson));

    expect(errors).toEqual([]);
    expect(deltas).toEqual(chunks);
    expect(snapshots).toHaveLength(chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      expect(isDeepStrictEqual(snapshots[i], partialParse(prefixes[i]!))).toBe(true);
    }
    // The final snapshot is the complete document.
    expect(snapshots.at(-1)).toEqual(JSON.parse(doc));

    // Earlier delivered snapshots were not rewritten by later input.
    for (let i = 0; i < snapshots.length; i++) {
      expect(isDeepStrictEqual(snapshots[i], partialParse(prefixes[i]!))).toBe(true);
    }
  });

  test('delivers the same snapshot sequence as the other stream class', async () => {
    const doc = mixedDocument();
    const chunks = chunkBySize(doc, 5);
    const ndjson = toolStreamNdjson(doc, chunks);
    const stable = await collectInputJson(createTestStream(MessageStream, ndjson));
    const beta = await collectInputJson(createTestStream(BetaMessageStream, ndjson));
    expect(stable.errors).toEqual([]);
    expect(beta.errors).toEqual([]);
    expect(beta.snapshots).toHaveLength(stable.snapshots.length);
    for (let i = 0; i < stable.snapshots.length; i++) {
      expect(isDeepStrictEqual(beta.snapshots[i], stable.snapshots[i])).toBe(true);
    }
  });

  test('invalid tool JSON reports through the stream error path with the same delivery type', async () => {
    const chunks = ['{"foo": "bar", "baz": ', '"qux": "quux"}'];
    const events: unknown[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_err',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'm',
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_err', name: 't', input: {} },
      },
      ...chunks.map((partial_json) => ({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json },
      })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_stop' },
    ];
    const ndjson = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
    const stream = createTestStream(Ctor, ndjson);
    const errors: AnthropicError[] = [];
    stream.on('inputJson', () => {});
    stream.on('error', (error) => errors.push(error as AnthropicError));
    await stream.done().catch(() => {});

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(AnthropicError);
    if (Ctor === BetaMessageStream) {
      // Beta keeps its rich, actionable tool-parameter parse error.
      expect(errors[0]!.message).toContain('Unable to parse tool parameter JSON from model');
      expect(errors[0]!.message).toContain('{"foo": "bar", "baz": "qux": "quux"}');
    } else {
      // The stable stream lets the SyntaxError propagate through the run and is
      // wrapped in the SDK's AnthropicError, keeping the original as cause.
      expect((errors[0] as { cause?: unknown }).cause).toBeInstanceOf(SyntaxError);
    }
  });
});

describe('ToolInputJsonState performance guard', () => {
  test('128KB dense mixed parameters chunked at 1 character stays fast end to end', async () => {
    const entries: string[] = [];
    let total = 200;
    let i = 0;
    while (total < 128 * 1024) {
      const s = `item-${i}-${'x'.repeat(20 + (i % 40))} "quote" \\ back ${i}`;
      entries.push(
        `\n    {"id": ${i}, "name": ${JSON.stringify(s)}, "ok": ${i % 2 === 0}, "ratio": ${(
          i * 0.125
        ).toFixed(3)}, "tags": ["a${i}", "b${i}"], "meta": {"nested": ${i * 7}, "flag": null}}`,
      );
      total += entries[entries.length - 1]!.length + 1;
      i++;
    }
    const doc = '{\n  "entries": [' + entries.join(',') + '\n  ],\n  "total": ' + i + '\n}';
    const chunks = chunkBySize(doc, 1);
    const ndjson = toolStreamNdjson(doc, chunks);

    const started = performance.now();
    const { snapshots, errors } = await collectInputJson(createTestStream(MessageStream, ndjson));
    const elapsed = performance.now() - started;

    expect(errors).toEqual([]);
    expect(snapshots).toHaveLength(chunks.length);
    expect((snapshots.at(-1) as { entries: unknown[] }).entries).toHaveLength(i);
    // The old per-delta full parse did not finish this in minutes; the
    // incremental engine does it in well under a second on CI-sized machines.
    expect(elapsed).toBeLessThan(5000);
  }, 60000);
});
