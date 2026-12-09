import { partialParse } from '../_vendor/partial-json-parser/parser';

/**
 * Incremental partial-JSON view for one tool-use block's `partial_json` deltas.
 *
 * Each `append()` adds one server chunk; `snapshot()` returns the same value as
 * `partialParse()` on the concatenated prefix at that moment. The character
 * stream is consumed once total instead of re-tokenizing and re-parsing the whole
 * prefix on every delta, which is what made finely chunked tool arguments
 * quadratic.
 *
 * Snapshots are stable: every visible update copies the path from the root to the
 * changed slot (copy-on-write), so a snapshot handed to a listener is never
 * mutated by later chunks. Unchanged subtrees are shared between snapshots.
 *
 * The fast path models the same truncation rules as the vendored partial parser.
 * Any input outside that model (an unknown token, a bracket mismatch, strict
 * JSON the repaired text cannot represent) delegates the current snapshot to the
 * vendored `partialParse`, preserving its exact result and error timing.
 */
export class ToolInputJsonState {
  #text = '';
  #chunks: string[] = [];
  #chunkCursor = 0;
  #fedLength = 0;

  #root: unknown = ROOT_UNSET;
  #stack: Frame[] = [];

  #mode: LexMode = 'idle';
  #backslashRun = 0;
  // Raw inner content of the string currently being lexed, accumulated from
  // the fed characters rather than sliced out of `#text` (which is a cons
  // string built by repeated appends; slicing it per token would flatten the
  // whole prefix repeatedly and make finely chunked input quadratic).
  #stringRaw = '';
  #numRaw = '';
  #numLast = '';
  #letterRaw = '';

  #delegate = false;

  /** The full JSON text received so far, used for the final one-shot parse and error messages. */
  get text(): string {
    return this.#text;
  }

  append(chunk: string): void {
    this.#text += chunk;
    this.#chunks.push(chunk);
  }

  /**
   * The partial view of the current prefix. Throws the same SyntaxError as
   * `partialParse(this.text)` when the accumulated text is not repairable
   * truncated JSON.
   */
  snapshot(): unknown {
    if (this.#delegate) {
      return partialParse(this.#text);
    }

    while (this.#chunkCursor < this.#chunks.length) {
      const chunk = this.#chunks[this.#chunkCursor]!;
      this.#chunkCursor++;
      const base = this.#fedLength;
      for (let j = 0; j < chunk.length; j++) {
        this.#feedChar(chunk[j]!, base + j);
      }
      this.#fedLength += chunk.length;
    }

    this.#flushTail();

    if (this.#delegate) {
      return partialParse(this.#text);
    }
    if (this.#text.length === 0) {
      return {};
    }
    if (this.#root === ROOT_UNSET) {
      return partialParse(this.#text);
    }
    return this.#root;
  }

  #markDelegate(): void {
    this.#delegate = true;
  }

  #feedChar(ch: string, gi: number): void {
    switch (this.#mode) {
      case 'string':
        this.#feedStringChar(ch);
        return;
      case 'number':
        this.#feedNumberChar(ch, gi);
        return;
      case 'letter':
        this.#feedLetterChar(ch, gi);
        return;
      default:
        this.#feedIdleChar(ch, gi);
    }
  }

  #feedIdleChar(ch: string, gi: number): void {
    if (ch === '{') {
      this.#openContainer('object');
      return;
    }
    if (ch === '}') {
      this.#closeContainer('object', gi);
      return;
    }
    if (ch === '[') {
      this.#openContainer('array');
      return;
    }
    if (ch === ']') {
      this.#closeContainer('array', gi);
      return;
    }
    if (ch === ':') {
      this.#expectColon();
      return;
    }
    if (ch === ',') {
      this.#expectComma();
      return;
    }
    if (isWhitespace(ch)) {
      return;
    }
    if (ch === '"') {
      this.#mode = 'string';
      this.#backslashRun = 0;
      this.#stringRaw = '';
      return;
    }
    if (isDigit(ch) || ch === '-' || ch === '.') {
      this.#mode = 'number';
      this.#numRaw = ch;
      this.#numLast = ch;
      return;
    }
    if (isLetter(ch)) {
      this.#mode = 'letter';
      this.#letterRaw = ch;
      return;
    }
    this.#markDelegate();
  }

  #feedStringChar(ch: string): void {
    this.#stringRaw += ch;
    if (ch === '\\') {
      this.#backslashRun++;
      return;
    }
    if (ch === '"') {
      if (this.#backslashRun % 2 === 0) {
        const raw = this.#stringRaw.slice(0, -1);
        this.#mode = 'idle';
        this.#stringRaw = '';
        let value: unknown;
        try {
          value = JSON.parse('"' + raw + '"');
        } catch {
          this.#markDelegate();
          return;
        }
        this.#stringValueComplete(value);
        return;
      }
      // An escaped quote: the backslash run before it is odd.
      this.#backslashRun = 0;
      return;
    }
    this.#backslashRun = 0;
  }

  #feedNumberChar(ch: string, gi: number): void {
    const continues =
      isDigit(ch) ||
      ch === '.' ||
      ch === 'e' ||
      ch === 'E' ||
      ((ch === '-' || ch === '+') && (this.#numLast === 'e' || this.#numLast === 'E'));
    if (continues) {
      this.#numRaw += ch;
      this.#numLast = ch;
      return;
    }
    // The number run ends on this character; finalize the token and re-dispatch
    // the terminator through the idle state machine.
    const raw = this.#numRaw;
    this.#mode = 'idle';
    this.#numRaw = '';
    this.#numLast = '';
    if (STRICT_NUMBER.test(raw)) {
      this.#valueComplete(Number(raw));
    } else {
      // A malformed number that survives stripping makes JSON.parse reject the
      // repaired text; let the vendored parser produce the canonical error.
      this.#markDelegate();
    }
    this.#feedIdleChar(ch, gi);
  }

  #feedLetterChar(ch: string, gi: number): void {
    if (isLetter(ch)) {
      this.#letterRaw += ch;
      return;
    }
    const word = this.#letterRaw;
    this.#mode = 'idle';
    this.#letterRaw = '';
    if (word === 'true') {
      this.#valueComplete(true);
    } else if (word === 'false') {
      this.#valueComplete(false);
    } else if (word === 'null') {
      this.#valueComplete(null);
    } else if (isTruncatedLiteral(word, this.#text.slice(gi))) {
      // A literal cut off by the end of the text (e.g. `nul`): the vendor
      // parser drops the partial token. The terminator character (usually
      // whitespace) is processed below.
    } else {
      this.#markDelegate();
    }
    this.#feedIdleChar(ch, gi);
  }

  /** Resolves a token whose run reaches the current end of input. */
  #flushTail(): void {
    if (this.#mode === 'letter') {
      const word = this.#letterRaw;
      if (word === 'true') {
        this.#mode = 'idle';
        this.#letterRaw = '';
        this.#valueComplete(true);
      } else if (word === 'false') {
        this.#mode = 'idle';
        this.#letterRaw = '';
        this.#valueComplete(false);
      } else if (word === 'null') {
        this.#mode = 'idle';
        this.#letterRaw = '';
        this.#valueComplete(null);
      } else if (isLiteralPrefix(word)) {
        // Still an open truncated literal; a later chunk may complete it.
      } else {
        this.#markDelegate();
      }
    }
    // A dangling string or a number running to EOF is dropped by the strip
    // rules, so it needs no insertion. Their lexer state stays for continuation.
  }

  #stringValueComplete(value: unknown): void {
    const frame = this.#stack.at(-1);
    if (frame && frame.kind === 'object' && frame.phase === 'key') {
      frame.key = value as string;
      frame.phase = 'colon';
      return;
    }
    this.#valueComplete(value);
  }

  #valueComplete(value: unknown): void {
    const frame = this.#stack.at(-1);
    if (!frame) {
      this.#root = value;
      return;
    }
    if (frame.kind === 'object') {
      if (frame.phase !== 'value' || frame.key === null) {
        this.#markDelegate();
        return;
      }
      this.#root = assignAtPath(this.#root, [...frame.path, frame.key], value);
      frame.key = null;
      frame.phase = 'after';
      return;
    }
    if (frame.phase !== 'value') {
      this.#markDelegate();
      return;
    }
    this.#root = assignAtPath(this.#root, [...frame.path, frame.length], value);
    frame.length++;
    frame.phase = 'after';
  }

  #openContainer(kind: FrameKind): void {
    const node: Container = kind === 'object' ? {} : [];
    const parent = this.#stack.at(-1);
    if (!parent) {
      this.#root = node;
      this.#stack.push({ kind, path: [], phase: kind === 'object' ? 'key' : 'value', key: null, length: 0 });
      return;
    }
    if (parent.kind === 'object') {
      if (parent.phase !== 'value' || parent.key === null) {
        this.#markDelegate();
        return;
      }
      const path = [...parent.path, parent.key];
      this.#root = assignAtPath(this.#root, path, node);
      parent.key = null;
      parent.phase = 'after';
      this.#stack.push({ kind, path, phase: kind === 'object' ? 'key' : 'value', key: null, length: 0 });
      return;
    }
    if (parent.phase !== 'value') {
      this.#markDelegate();
      return;
    }
    const path = [...parent.path, parent.length];
    this.#root = assignAtPath(this.#root, path, node);
    parent.length++;
    parent.phase = 'after';
    this.#stack.push({ kind, path, phase: kind === 'object' ? 'key' : 'value', key: null, length: 0 });
  }

  #closeContainer(closer: 'object' | 'array', _gi: number): void {
    const frame = this.#stack.at(-1);
    if (!frame || frame.kind !== closer) {
      this.#markDelegate();
      return;
    }
    this.#stack.pop();
    const parent = this.#stack.at(-1);
    if (parent) {
      parent.phase = 'after';
    }
  }

  #expectColon(): void {
    const frame = this.#stack.at(-1);
    if (!frame || frame.kind !== 'object' || frame.phase !== 'colon') {
      this.#markDelegate();
      return;
    }
    frame.phase = 'value';
  }

  #expectComma(): void {
    const frame = this.#stack.at(-1);
    if (!frame || frame.phase !== 'after') {
      this.#markDelegate();
      return;
    }
    frame.phase = frame.kind === 'object' ? 'key' : 'value';
  }
}

type LexMode = 'idle' | 'string' | 'number' | 'letter';
type FrameKind = 'object' | 'array';
type FramePhase = 'key' | 'colon' | 'value' | 'after';

interface Frame {
  kind: FrameKind;
  /** Path from the root snapshot to this container. */
  path: (string | number)[];
  phase: FramePhase;
  /** Object key whose value is currently being parsed. */
  key: string | null;
  /** Number of elements inserted into an array frame. */
  length: number;
}

type Container = Record<string, unknown> | unknown[];

const ROOT_UNSET = Symbol('tool-input-root-unset');

const LITERALS = ['true', 'false', 'null'];
const STRICT_NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?$/;

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isLiteralPrefix(word: string): boolean {
  return LITERALS.some((literal) => literal !== word && literal.startsWith(word));
}

function isTruncatedLiteral(word: string, rest: string): boolean {
  return isLiteralPrefix(word) && [...rest].every(isWhitespace);
}

/**
 * Returns a new root with `value` assigned at `path`, copying every container
 * on the path so previously published snapshots stay untouched.
 */
function assignAtPath(root: unknown, path: (string | number)[], value: unknown): unknown {
  if (path.length === 0) {
    return value;
  }
  const [head, ...rest] = path as [string | number, ...(string | number)[]];
  const container = root as Container;
  const child = (container as Record<string | number, unknown>)[head as string];
  const nextChild = rest.length === 0 ? value : assignAtPath(child, rest, value);
  if (Array.isArray(container)) {
    const next = container.slice() as unknown[];
    next[head as number] = nextChild;
    return next;
  }
  return { ...(container as Record<string, unknown>), [head as string]: nextChild };
}
