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
 * serialization, compared whole (never by its index, its id or a digest of it, so a changed turn
 * is never served from here), and stands only after the very step it was hashed after (`prev`, by
 * the step's number, so an evicted step is not held alive through the steps after it).
 */
interface PrefixStep { id: number; prev: number; state: Hash; used: number }
const ROOT: PrefixStep = { id: 0, prev: -1, state: createHash("sha256").update("["), used: 0 };
/**
 * The cache holds at most this many characters of turn JSON as keys (2-4 MB, by whether a key is
 * stored as 8-bit or 16-bit characters)…
 */
export const PREFIX_CACHE_CHARS = 2 * 1024 * 1024;
/** …and at most this many entries (each a SHA-256 state, a few hundred bytes). */
export const PREFIX_CACHE_ENTRIES = 4096;
const prefixCache = new Map<string, PrefixStep>();
let prefixCacheChars = 0;
let prefixHashed = 0;
let steps = 0;
let pass = 0;

/** How many characters of turns prefixHashes put through SHA-256 since the last call (tests and the measure). */
export function takePrefixHashed(): number { const out = prefixHashed; prefixHashed = 0; return out; }
/** Empties the cache (tests). */
export function clearPrefixCache(): void { prefixCache.clear(); prefixCacheChars = 0; prefixHashed = 0; }
/** What the cache holds now (tests and the measure). */
export const prefixCacheSize = (): { entries: number; chars: number } => ({ entries: prefixCache.size, chars: prefixCacheChars });

/** Makes room for `chars` more: evicts the least recently used entries, never one this pass used. */
function room(chars: number): boolean {
  if (chars > PREFIX_CACHE_CHARS) return false;
  for (const [key, entry] of prefixCache) {
    if (prefixCacheChars + chars <= PREFIX_CACHE_CHARS && prefixCache.size < PREFIX_CACHE_ENTRIES) return true;
    // full of this pass's own steps (a window larger than the cache): keep them, cache no more, so
    // the next poll finds the same leading turns again instead of each evicting the next one it needs
    if (entry.used === pass) return false;
    prefixCache.delete(key);
    prefixCacheChars -= key.length;
  }
  return prefixCacheChars + chars <= PREFIX_CACHE_CHARS && prefixCache.size < PREFIX_CACHE_ENTRIES;
}

function nextStep(prev: PrefixStep, json: string, first: boolean): PrefixStep {
  const found = prefixCache.get(json);
  if (found !== undefined && found.prev === prev.id) {
    // most recently used goes last
    prefixCache.delete(json);
    prefixCache.set(json, found);
    found.used = pass;
    return found;
  }
  const state = prev.state.copy();
  if (!first) state.update(",");
  state.update(json);
  prefixHashed += json.length;
  const step: PrefixStep = { id: ++steps, prev: prev.id, state, used: pass };
  if (found !== undefined) {
    prefixCache.delete(json);
    prefixCacheChars -= json.length;
  }
  if (room(json.length)) {
    prefixCache.set(json, step);
    prefixCacheChars += json.length;
  }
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
  pass += 1;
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

/**
 * `live`'s digest for each part count asked, over the turns `[n, n + turn)` and the turn
 * `n + turn`'s first parts: `JSON.stringify([turns.slice(n, n + turn), parts.slice(0, k)])`, from
 * one pass (the client's `live` and the answer's own name the same turns while a turn runs on).
 */
export function liveHashes(turns: readonly ConversationTurn[], n: number, turn: number, counts: readonly number[]): Map<number, string> {
  livePasses += 1;
  const parts = turns[n + turn]!.parts;
  const wanted = new Set(counts.filter((k) => k >= 0 && k <= parts.length));
  const out = new Map<number, string>();
  const last = Math.max(-1, ...wanted);
  const hash = createHash("sha256").update(`[${JSON.stringify(turns.slice(n, n + turn))},[`);
  for (let i = 0; i <= last; i++) {
    if (wanted.has(i)) out.set(i, digest(hash.copy().update("]]")));
    if (i === last) break;
    if (i > 0) hash.update(",");
    hash.update(JSON.stringify(parts[i]));
  }
  return out;
}

let livePasses = 0;
/** How many passes liveHashes made since the last call (tests). */
export function takeLivePasses(): number { const out = livePasses; livePasses = 0; return out; }

/** The shape of a busy read's `live` past its base's `n` (no digest yet): none when no part is settled. */
function liveShape(read: HostChatRead, n: number): Omit<HostChatLive, "hash"> | undefined {
  if (!read.busy || n >= read.turns.length) return undefined;
  const turn = read.turns.length - 1 - n;
  const parts = settledParts(read.turns[n + turn]!.parts);
  return parts > 0 ? { turn, parts } : undefined;
}

export const commandsHash = (commands: HostChatRead["commands"] | undefined): string =>
  digest(createHash("sha256").update(JSON.stringify(commands ?? null)));

const rangeHash = (turns: readonly unknown[], from: number, n: number): string =>
  digest(createHash("sha256").update(JSON.stringify(turns.slice(from, n))));

/** The window's turns `[from, n)` as a read's base; past the window's start it names its first host turn. */
const baseEnd = (read: HostChatRead, from: number): number => Math.max(from, baseTurns(read.turns.length, read.busy));

function baseOf(read: HostChatRead, from: number, hashes: Map<number, string> | undefined, live: HostChatLive | undefined): HostChatBase {
  const n = baseEnd(read, from);
  const hash = from === 0 ? hashes?.get(n) ?? prefixHashes(read.turns, [n]).get(n)! : rangeHash(read.turns, from, n);
  const anchor = from > 0 ? read.message_ids[from / 2] : undefined;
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
  const tail = match === null && query.get(TAIL_PARAM) === "1";
  const from = match !== null ? match.from : tail ? tailStart(full.turns) : 0;
  // `live` for a client that sends one back: a client before bundle 1109 sends none, and a newer
  // one always does (LIVE_PARAM "1" while it holds none), so nobody else pays for its digest
  const n = baseEnd(full, from);
  const shape = query.has(LIVE_PARAM) ? liveShape(full, n) : undefined;
  const sent = match === null ? null : parseLive(query.get(LIVE_PARAM));
  const asked = sent !== null && match !== null && match.n + sent.turn < total && full.turns[match.n + sent.turn]!.parts.length >= sent.parts ? sent : null;
  // one pass for both digests when they name the same turns (a turn running on), else one each
  const same = asked !== null && shape !== undefined && match!.n === n && asked.turn === shape.turn;
  const digests = same ? liveHashes(full.turns, n, shape.turn, [asked.parts, shape.parts]) : null;
  const live = asked !== null && (digests ?? liveHashes(full.turns, match!.n, asked.turn, [asked.parts])).get(asked.parts) === asked.hash
    ? { at: match!.n + asked.turn, parts: asked.parts } : null;
  const own = shape === undefined ? undefined : { ...shape, hash: (digests ?? liveHashes(full.turns, n, shape.turn, [shape.parts])).get(shape.parts)! };
  const base = baseOf(full, from, hashes, own);
  let out: HostChatRead;
  if (match !== null) {
    if (live === null) out = { ...full, turns: full.turns.slice(match.n), base, commands_hash, delta: { from: match.n } };
    else {
      const open = full.turns[live.at]!;
      out = {
        ...full, turns: [{ ...open, parts: open.parts.slice(live.parts) }, ...full.turns.slice(live.at + 1)],
        base, commands_hash, delta: { from: match.n, at: live.at, parts: live.parts },
      };
    }
    if (match.ranged) out.anchor_at = match.from;
  } else if (tail) {
    out = { ...full, turns: full.turns.slice(from), base, commands_hash };
    if (from > 0) out.offset = from;
  } else {
    out = { ...full, base, commands_hash };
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
