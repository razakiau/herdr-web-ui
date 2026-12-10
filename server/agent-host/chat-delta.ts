/**
 * The server's half of a chat read that moves only what changed (ZAC-340, shared/host-chat-delta.ts):
 * the bridge's GET host-chats/chat, and CT 208's proxy for a bridge before it, hash the read's own
 * turns and answer a `known` prefix that hashes the same with only the turns after it.
 */
import { createHash, type Hash } from "node:crypto";
import type { HostChatRead } from "../../shared/host-chats.ts";
import type { ConversationPart, ConversationTurn } from "../../shared/protocol.ts";
import { ANCHOR_PARAM, baseTurns, COMMANDS_PARAM, KNOWN_PARAM, LIVE_PARAM, PAGE_MAX_CHARS, PAGE_PARAM, parseKnown, parseLive, tailStart, TAIL_PARAM, type HostChatBase, type HostChatLive, type HostChatPage } from "../../shared/host-chat-delta.ts";

const digest = (hash: Hash): string => hash.digest("base64url").slice(0, 22);

/**
 * The prefix hash's state after one more turn, kept between reads (ZAC-340 part 3): a poll hashes
 * again only the turns that changed and the ones after them. An entry is found by the turn's own
 * serialization (never by its index or id, so a changed turn is never served from here), and
 * stands only after the very entry it was hashed after (`prev`): the same turn after other turns
 * is hashed anew.
 */
interface PrefixStep { prev: PrefixStep | null; state: Hash }
const ROOT: PrefixStep = { prev: null, state: createHash("sha256").update("[") };
/** At most this many characters of turns are kept as keys, the least recently used going first. */
export const PREFIX_CACHE_CHARS = 16 * 1024 * 1024;
const prefixCache = new Map<string, PrefixStep>();
let prefixCacheChars = 0;
let prefixHashed = 0;

/** How many characters of turns prefixHashes put through SHA-256 since the last call (tests and the measure). */
export function takePrefixHashed(): number { const out = prefixHashed; prefixHashed = 0; return out; }
/** Empties the cache (tests). */
export function clearPrefixCache(): void { prefixCache.clear(); prefixCacheChars = 0; prefixHashed = 0; }

function nextStep(prev: PrefixStep, json: string, first: boolean): PrefixStep {
  const found = prefixCache.get(json);
  if (found !== undefined && found.prev === prev) {
    // most recently used goes last
    prefixCache.delete(json);
    prefixCache.set(json, found);
    return found;
  }
  const state = prev.state.copy();
  if (!first) state.update(",");
  state.update(json);
  prefixHashed += json.length;
  const step: PrefixStep = { prev, state };
  if (found !== undefined) prefixCache.delete(json);
  else prefixCacheChars += json.length;
  if (json.length <= PREFIX_CACHE_CHARS / 4) {
    prefixCache.set(json, step);
    for (const [key] of prefixCache) {
      if (prefixCacheChars <= PREFIX_CACHE_CHARS) break;
      prefixCache.delete(key);
      prefixCacheChars -= key.length;
    }
  } else prefixCacheChars -= json.length;
  return step;
}

/**
 * The digest of `JSON.stringify(turns.slice(0, n))` for each `n` asked, from one pass over the
 * turns: each turn is stringified once, and the hash state after each turn is kept (PrefixStep),
 * so a turn already hashed after the same turns is not hashed again.
 */
export function prefixHashes(turns: readonly unknown[], at: readonly number[]): Map<number, string> {
  const wanted = new Set(at.filter((n) => n >= 0 && n <= turns.length));
  const out = new Map<number, string>();
  const last = Math.max(-1, ...wanted);
  let step = ROOT;
  for (let i = 0; i <= last; i++) {
    if (wanted.has(i)) out.set(i, digest(step.state.copy().update("]")));
    if (i === turns.length) break;
    step = nextStep(step, JSON.stringify(turns[i]), i === 0);
  }
  return out;
}

/**
 * How many of a running turn's first parts are settled: up to its first tool call or subagent
 * still running (or waiting on a yes or no), and never its last part, which may still be
 * streaming. Only a guess at what will not change: `live`'s digest checks it.
 */
export function settledParts(parts: readonly ConversationPart[]): number {
  let n = 0;
  while (n < parts.length - 1) {
    const part = parts[n]!;
    if (part.kind === "tool" && (part.state === "pending" || part.state === "running" || part.state === "awaiting")) break;
    if (part.kind === "subagent" && part.status === "running") break;
    n++;
  }
  return n;
}

const liveHash = (turns: readonly ConversationTurn[], n: number, turn: number, parts: number): string =>
  digest(createHash("sha256").update(JSON.stringify([turns.slice(n, n + turn), turns[n + turn]!.parts.slice(0, parts)])));

/** A busy read's `live` past its base's `n`: the newest turn's settled parts; none when there are none to skip. */
function liveOf(read: HostChatRead, n: number): HostChatLive | undefined {
  if (!read.busy || n >= read.turns.length) return undefined;
  const turn = read.turns.length - 1 - n;
  const parts = settledParts(read.turns[n + turn]!.parts);
  return parts > 0 ? { turn, parts, hash: liveHash(read.turns, n, turn, parts) } : undefined;
}

/** The turn `n + live.turn` from where `live` says the client holds it, when it hashes the same here. */
function liveMatch(turns: readonly ConversationTurn[], n: number, live: HostChatLive | null): { at: number; parts: number } | null {
  if (live === null) return null;
  const at = n + live.turn;
  if (at >= turns.length || turns[at]!.parts.length < live.parts) return null;
  return liveHash(turns, n, live.turn, live.parts) === live.hash ? { at, parts: live.parts } : null;
}

export const commandsHash = (commands: HostChatRead["commands"] | undefined): string =>
  digest(createHash("sha256").update(JSON.stringify(commands ?? null)));

const rangeHash = (turns: readonly unknown[], from: number, n: number): string =>
  digest(createHash("sha256").update(JSON.stringify(turns.slice(from, n))));

/** The window's turns `[from, n)` as a read's base; past the window's start it names its first host turn. */
function baseOf(read: HostChatRead, from: number, hashes?: Map<number, string>): HostChatBase {
  const n = Math.max(from, baseTurns(read.turns.length, read.busy));
  const hash = from === 0 ? hashes?.get(n) ?? prefixHashes(read.turns, [n]).get(n)! : rangeHash(read.turns, from, n);
  const anchor = from > 0 ? read.message_ids[from / 2] : undefined;
  const live = liveOf(read, n);
  return { ...(from > 0 && anchor !== undefined ? { from, n, hash, anchor } : { n, hash }), ...(live !== undefined ? { live } : {}) };
}

/** Thrown for a page whose first held turn the window no longer has: 409 history_changed. */
export class WindowMoved extends Error {}

/**
 * The page of turns before the host turn `id` (PAGE_PARAM): the last host turns before it, as many
 * as a tail holds. Throws WindowMoved when the window has no such turn.
 */
export function pageBefore(read: HostChatRead, id: string): HostChatPage {
  const at = read.message_ids.indexOf(id);
  if (at < 0 || 2 * at >= read.turns.length) throw new WindowMoved(`no turn ${id} in the chat's window`);
  const end = 2 * at;
  const start = tailStart(read.turns, end, PAGE_MAX_CHARS);
  return { session: read.session, page: true, turns: read.turns.slice(start, end), offset: start, cursor: read.cursor, message_ids: read.message_ids.slice(start / 2, end / 2) };
}

/**
 * A newest read as it goes out (ZAC-340): with its `base` and `commands_hash`, and, when the
 * client's `known` range hashes as this read's own turns there do, only the turns after it
 * (`delta`, with `anchor_at` for a range past the window's start, found again by its anchor's id);
 * commands the client's `commands` digest names are left out (`commands_same`). A `live` that also
 * hashes the same moves less still: the running turn from its first part the client lacks
 * (`delta.at`, `delta.parts`). Without a match,
 * `tail` asks for the last turns only (`offset`); else the whole read. A `known` that does not
 * match, or is no `known`, is never an error. A page is chatAnswer's.
 */
export function deltaRead(read: HostChatRead, query: URLSearchParams): HostChatRead {
  const { delta: _delta, commands_same: _same, commands_deferred: _deferred, base: _base, commands_hash: _commandsHash, offset: _offset, anchor_at: _anchorAt, ...full } = read;
  const total = full.turns.length;
  const known = parseKnown(query.get(KNOWN_PARAM));
  let match: { from: number; n: number; ranged: boolean } | null = null;
  let hashes: Map<number, string> | undefined;
  if (known !== null && (known.from ?? 0) === 0) {
    if (known.n <= total) {
      hashes = prefixHashes(full.turns, [known.n, baseTurns(total, full.busy)]);
      if (hashes.get(known.n) === known.hash) match = { from: 0, n: known.n, ranged: false };
    }
  } else if (known !== null) {
    const at = full.message_ids.indexOf(query.get(ANCHOR_PARAM) ?? "");
    const from = 2 * at;
    const n = from + known.n - known.from!;
    if (at >= 0 && n <= total && rangeHash(full.turns, from, n) === known.hash) match = { from, n, ranged: true };
  }
  const commands_hash = commandsHash(full.commands);
  let out: HostChatRead;
  if (match !== null) {
    const live = liveMatch(full.turns, match.n, parseLive(query.get(LIVE_PARAM)));
    if (live === null) out = { ...full, turns: full.turns.slice(match.n), base: baseOf(full, match.from, hashes), commands_hash, delta: { from: match.n } };
    else {
      const open = full.turns[live.at]!;
      out = {
        ...full, turns: [{ ...open, parts: open.parts.slice(live.parts) }, ...full.turns.slice(live.at + 1)],
        base: baseOf(full, match.from, hashes), commands_hash, delta: { from: match.n, at: live.at, parts: live.parts },
      };
    }
    if (match.ranged) out.anchor_at = match.from;
  } else if (query.get(TAIL_PARAM) === "1") {
    const start = tailStart(full.turns);
    out = { ...full, turns: full.turns.slice(start), base: baseOf(full, start, hashes), commands_hash };
    if (start > 0) out.offset = start;
  } else {
    out = { ...full, base: baseOf(full, 0, hashes), commands_hash };
  }
  if (query.get(COMMANDS_PARAM) === commands_hash) {
    delete (out as Partial<HostChatRead>).commands;
    out.commands_same = true;
  } else if (known === null && query.get(TAIL_PARAM) === "1") {
    // a first open (nothing known): the "/" list waits for the next read, which knows the tail
    delete (out as Partial<HostChatRead>).commands;
    out.commands_deferred = true;
  }
  return out;
}

/** A newest read's answer: a page of older turns for `page_before` (WindowMoved when it cannot be), else deltaRead's. */
export function chatAnswer(read: HostChatRead, query: URLSearchParams): HostChatRead | HostChatPage {
  const page = query.get(PAGE_PARAM);
  return page === null ? deltaRead(read, query) : pageBefore(read, page);
}

/**
 * The header a bridge's newest read carries once it adds `base` itself, by what it does: "1"
 * (bundle 1104) deltas from the window's start; "2" (1105) also tails, ranges and pages. CT 208's
 * proxy passes a "2" answer on as it is, and makes the rest itself.
 */
export const DELTA_HEADER = "x-ovis-chat-base";
export const DELTA_LEVEL = "2";
