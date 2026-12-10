/**
 * Each PC's host chats, for the sidebar: the list its bridge reads from VS Code's agent host
 * (server/agent-host), and the host's state. A PC whose bridge has the feature off (404 `host_chats_off`)
 * has no group and is not asked again until the roster changes; the pushes (`host-chat-state`,
 * `host-chat-changed`) that App.tsx hands to noteHostChatMessage refetch a PC's list, and so do the
 * page coming back on screen and the app's event stream reopening (onHostChatResume).
 */
import type { ReferenceState } from "./artifacts.ts";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import type { Machine, MachineEvent } from "../../shared/machines.ts";
import { machinePath } from "../../shared/machines.ts";
import { HOST_AGENT_KIND } from "../../shared/supported-agents.ts";
import type { ServerMessage } from "../../shared/protocol.ts";
import { composerDrafts } from "./composerDraft.ts";
import type { HandoffJob, HandoffState, HostAgent, HostAnswer, HostAsyncAnswer, HostFormAnswer, HostChanges, HostChatCost, HostChatRead, HostChatRow, HostCostCall, HostCostsAnswer, HostEditDiff, HostConfirm, HostContextUsage, AgentHostState, HostModel, HostNew, HostNewResult, HostSend, HostSendResult, HostSessionConfig } from "../../shared/host-chats.ts";
import { ApiError, assertAttachable, base64FromBytes, getJson, getJsonSized } from "./api.ts";
import { currentLocale, type Translate } from "./i18n.ts";
import { daysBack } from "./hostChatGroups.ts";
import { applyDelta, COMMANDS_PARAM, knownQuery, LIVE_ASK, LIVE_PARAM, PAGE_PARAM, prependPage, TAIL_PARAM, type HostChatPage } from "../../shared/host-chat-delta.ts";
import { indexedDbReadStore, parseStoredRead, STORED_READ_MAX_BYTES, type HostReadStore } from "./hostChatStore.ts";

export async function fetchHostChats(machineId: string): Promise<HostChatRow[]> {
  return (await getJson<{ chats: HostChatRow[] }>(machinePath(machineId, "host-chats/chats"))).chats;
}

export async function fetchHostState(machineId: string): Promise<AgentHostState> {
  return (await getJson<{ host: AgentHostState }>(machinePath(machineId, "host-chats/state"))).host;
}

/** The PC's bridge has host chats off (or predates them): it gets no group. */
export function isHostChatsOff(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && (error.code === "host_chats_off" || error.code === "not_found");
}

/** What the PC's bridge says each chat spent; null when its bridge predates costs (or host chats are off there). */
export async function fetchHostCosts(machineId: string): Promise<HostCostsAnswer | null> {
  try { return await getJson<HostCostsAnswer>(machinePath(machineId, "host-chats/costs")); }
  catch (error) { if (isHostChatsOff(error)) return null; throw error; }
}

/** One chat's cost and its calls, per message; null when the PC's bridge predates costs. */
export async function fetchChatCost(machineId: string, session: string): Promise<{ chat: HostChatCost | null; calls: HostCostCall[] } | null> {
  try { return await getJson(machinePath(machineId, `host-chats/costs?${new URLSearchParams({ session }).toString()}`)); }
  catch (error) { if (isHostChatsOff(error)) return null; throw error; }
}

const modified = (row: HostChatRow): number => {
  const at = Date.parse(row.modified_at);
  return Number.isFinite(at) ? at : 0;
};

/**
 * What a PC's group says over its chats while its host is not ready, in the user's words; null
 * when the host is connected and signed in (or the feature is off, which has no group).
 */
export function hostLine(host: AgentHostState, t: Translate): string | null {
  switch (host.state) {
    case "connected": return host.signed_in ? null : t("The agent host on this PC is not signed in to Copilot");
    case "refused": return t("The agent host refused this app's protocol (it speaks {version})", { version: host.server_version ?? "?" });
    case "no_server": return t("No agent host on this PC");
    case "unsupported": return t("The agent host is not supported on Windows yet");
    // `waiting`: this PC leaves the start to something else, and its host is not up yet
    case "starting": case "waiting": return t("Starting the agent host…");
    case "off": return null;
  }
}

/** When a chat last changed, as the Devices list says it. */
export function chatAge(row: HostChatRow, now: number, t: Translate): string {
  return ageWords(modified(row), now, t);
}

/** How long ago `at` was, in the Devices list's words ("just now", "3 h ago", "Yesterday"). */
export function ageWords(at: number, now: number, t: Translate): string {
  const minutes = Math.round((now - at) / 60_000);
  if (minutes < 2) return t("just now");
  if (minutes < 60) return t("{n} min ago", { n: minutes });
  // past today it counts calendar days, as All agents' groups do: a row never says "36 h ago" under Yesterday
  const days = daysBack(at, now);
  if (days <= 0) return t("{n} h ago", { n: Math.round(minutes / 60) });
  if (days === 1) return t("Yesterday");
  if (days < 30) return t("{n} days ago", { n: days });
  return new Date(at).toLocaleDateString(currentLocale());
}

/** The state chip a chat's row draws, as an agent row's: idle and failed chats say their age instead. */
export function chatStatus(row: HostChatRow): "working" | "blocked" | undefined {
  return row.status === "working" ? "working" : row.status === "asks" ? "blocked" : undefined;
}

// ─── One chat ────────────────────────────────────────────────────────────────

/**
 * GET host-chats/chat: the chat as its PC's host has it; `before` (a read's `cursor`) asks for the
 * turns before. `signal` ends the read early (the group page's timeout); without it the read waits.
 *
 * `keep` (an open chat's reads, ZAC-340): a newest read sends back the last full read's `base` and
 * commands digest kept for the chat, and the bridge answers only what changed past them: the full
 * read is rebuilt here before anyone sees it (applyDelta). A delta that does not join what is kept
 * drops it, and the chat is read again in full. Without `keep` (a group's member read, a subagent's
 * turns) the read is whole, and nothing is kept.
 */
export async function fetchHostChat(machineId: string, session: string, before?: string, signal?: AbortSignal, options: { keep?: boolean } = {}): Promise<HostChatRead> {
  const init = signal ? { signal } : undefined;
  const ask = (query: Record<string, string>) =>
    getJsonSized<HostChatRead>(machinePath(machineId, `host-chats/chat?${new URLSearchParams({ session, ...query }).toString()}`), init);
  let read: HostChatRead;
  if (before || !options.keep) read = (await ask(before ? { before } : {})).body;
  else {
    const key = keptKey(machineId, session);
    const prev = await keptRead(key);
    // nothing that joins: only the chat's last turns, the older ones paged in as the user scrolls (fetchHostChatPage)
    const sent: Record<string, string> = { [TAIL_PARAM]: "1" };
    if (prev?.read.base) Object.assign(sent, knownQuery(prev.read.base));
    // a busy chat's polls then move only its running turn's new parts: ask for a `live` to send back
    sent[LIVE_PARAM] ??= LIVE_ASK;
    // commands held: their digest; none held (a first open's tail deferred them): the answer brings them
    if (prev?.read.commands_hash && !prev.read.commands_deferred) sent[COMMANDS_PARAM] = prev.read.commands_hash;
    const { body: answer, size: answered } = await ask(sent);
    // a delta answers the very range sent: its length from the base's first turn, wherever that turn is now
    const base = prev?.read.base;
    const joins = answer.delta === undefined || (base !== undefined && answer.delta.from - (answer.anchor_at ?? 0) === base.n - (answer.anchor_at === undefined ? 0 : base.from ?? 0));
    let full = joins ? applyDelta(prev?.read ?? null, answer) : null;
    // what the full read weighs, without serializing all of it: the kept read less the turns the
    // delta replaces, plus the turns it brings (both a tail: none for an unchanged idle chat, the
    // last host turn for a busy one, or its new parts alone); write() puts the real size back whenever it serializes
    const replaced = full === null ? 0 : full.turns.length - answer.turns.length;
    let size = answer.delta !== undefined && prev && full
      ? Math.max(0, prev.size - JSON.stringify(prev.read.turns.slice(replaced)).length + JSON.stringify(full.turns.slice(replaced)).length)
      : answered;
    if (full === null) {
      forgetKept(key);
      const again = await ask({ [TAIL_PARAM]: "1", [LIVE_PARAM]: LIVE_ASK });
      full = applyDelta(null, again.body) ?? again.body;
      // read again with nothing known, the tail defers the "/" list: the one held stands in (still
      // deferred, so the next read asks for it), else the screen's list would go empty meanwhile
      const held = prev?.read.commands;
      if (full.commands_deferred === true && full.commands.length === 0 && Array.isArray(held) && held.length > 0) full = { ...full, commands: held };
      size = again.size;
    }
    read = full;
    keep(key, read, size);
  }
  // a send whose answer was lost but that went: its id is the chat's now, never to be reused
  const attempt = storedAttempt(machineId, session);
  if (attempt && (read.message_ids ?? []).includes(attempt.id)) dropAttempt(machineId, session, attempt.id);
  return read;
}

/** The first host turn a read holds: the one its page of older turns ends at. */
export const firstHeldTurn = (read: HostChatRead): string | null => read.message_ids[(read.offset ?? 0) / 2] ?? null;

/**
 * The turns before host turn `id` of a chat whose read started past its window's start (a tail,
 * ZAC-340 part 2), one page. A read kept for the chat that starts at that turn takes the page in
 * (and keeps it on the device). 409 `history_changed` when the window no longer has the turn.
 */
export async function fetchHostChatPage(machineId: string, session: string, id: string): Promise<{ page: HostChatPage; read: HostChatRead | null }> {
  const { body: page, size } = await getJsonSized<HostChatPage>(machinePath(machineId, `host-chats/chat?${new URLSearchParams({ session, [PAGE_PARAM]: id }).toString()}`));
  const key = keptKey(machineId, session);
  const entry = kept.get(key);
  if (!entry || firstHeldTurn(entry.read) !== id) return { page, read: null };
  const merged = prependPage(entry.read, page);
  if (merged === null) return { page, read: null };
  keep(key, merged, entry.size + size);
  return { page, read: merged };
}

// ─── The reads kept on this device (ZAC-340) ─────────────────────────────────

/** What the reads kept in memory may weigh together (their JSON's size, estimated); the newest is kept whatever it weighs. */
export const KEPT_MEMORY_BUDGET = 40 * 1024 * 1024;
/** While a chat is busy its read goes to the device's store at most this often (and when it goes idle, or is left). */
export const STORE_BUSY_EVERY_MS = 30_000;
/** How long a read waits for the device's store before it goes without (a full read). */
const STORE_WAIT_MS = 2_000;

interface Kept {
  read: HostChatRead; size: number;
  /** the signature last written to the device's store (null: never), and when */
  written: string | null; writtenAt: number;
}
/** The last full reads in memory, the most recent last; the device's store keeps more. */
const kept = new Map<string, Kept>();
let readStore: HostReadStore | null | undefined;

const keptKey = (machineId: string, session: string): string => `${machineId}\n${session}`;
const store = (): HostReadStore | null => readStore === undefined ? (readStore = indexedDbReadStore()) : readStore;

/** Tests hand in their own store (null: none); kept reads in memory are dropped with it. */
export function setHostReadStore(next: HostReadStore | null): void {
  readStore = next;
  kept.clear();
}

/** The reads kept in memory, oldest first (for tests). */
export const keptInMemory = (): { key: string; size: number }[] => [...kept].map(([key, entry]) => ({ key, size: entry.size }));

const remember = (key: string, entry: Kept): void => {
  kept.delete(key);
  kept.set(key, entry);
  let total = 0;
  for (const { size } of kept.values()) total += size;
  for (const [oldest, dropped] of kept) {
    if (total <= KEPT_MEMORY_BUDGET || kept.size <= 1) break;
    // a busy read not yet on the device goes there as it leaves memory
    write(oldest, dropped);
    kept.delete(oldest);
    total -= dropped.size;
  }
};

function forgetKept(key: string): void {
  kept.delete(key);
  void store()?.delete(key).catch(() => undefined);
}

/** Writes a kept read to the device's store, when it changed since its last write. */
function write(key: string, entry: Kept): void {
  const to = store();
  if (!to || entry.written === entry.read.signature) return;
  entry.written = entry.read.signature;
  entry.writtenAt = Date.now();
  // the estimate only spares serializing a read clearly too big; the real length decides
  if (entry.size > 2 * STORED_READ_MAX_BYTES) { void to.delete(key).catch(() => undefined); return; }
  const json = JSON.stringify(entry.read);
  entry.size = json.length;
  if (json.length > STORED_READ_MAX_BYTES) { void to.delete(key).catch(() => undefined); return; }
  void to.put(key, json).catch(() => undefined);
}

/** The read kept for `key`, from memory, else the device's store; null when there is none usable. */
async function keptRead(key: string): Promise<Kept | null> {
  const held = kept.get(key);
  if (held) { remember(key, held); return held; }
  const from = store();
  if (!from) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const json = await Promise.race([
    from.get(key).catch(() => null),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), STORE_WAIT_MS); }),
  ]);
  clearTimeout(timer);
  if (json === null) return null;
  const read = parseStoredRead(json);
  if (read === null) { forgetKept(key); return null; }
  if (!kept.has(key)) remember(key, { read, size: json.length, written: read.signature, writtenAt: Date.now() });
  return kept.get(key) ?? null;
}

/**
 * Keeps a full newest read with a `base` (a bridge and proxy before ZAC-340 give none: nothing to
 * send back) in memory, and on the device when the chat is idle, at most every STORE_BUSY_EVERY_MS
 * while it is busy, and when the chat is left (flushHostChat).
 */
function keep(key: string, read: HostChatRead, size: number): void {
  if (!read.base) { forgetKept(key); return; }
  const before = kept.get(key);
  const entry: Kept = { read, size, written: before?.written ?? null, writtenAt: before?.writtenAt ?? 0 };
  remember(key, entry);
  if (!read.busy || Date.now() - entry.writtenAt >= STORE_BUSY_EVERY_MS) write(key, entry);
}

/** The chat is left (or hidden): its kept read goes to the device's store if it changed since. */
export function flushHostChat(machineId: string, session: string): void {
  const key = keptKey(machineId, session);
  const entry = kept.get(key);
  if (entry) write(key, entry);
}

/** The read this device kept for the chat, to show before the network answers; null when there is none. */
export async function storedHostChat(machineId: string, session: string): Promise<HostChatRead | null> {
  return (await keptRead(keptKey(machineId, session)))?.read ?? null;
}

async function post<T>(machineId: string, path: string, body: unknown): Promise<T> {
  // once: a failure is the user's to retry (the phone never re-sends on its own)
  return getJson<T>(machinePath(machineId, path), {
    method: "POST",
    headers: { "content-type": "application/json", "x-herdr-machine": "1" },
    body: JSON.stringify(body),
  });
}

/** The models the PC's Copilot offers, and the custom agents enabled in this chat. */
/** The host's models, and a session's custom agents; without a session, the models alone (Settings' new chat default). */
export function fetchHostModels(machineId: string, session?: string): Promise<{ models: HostModel[]; agents: HostAgent[] }> {
  return getJson(machinePath(machineId, session === undefined ? "host-chats/models" : `host-chats/models?${new URLSearchParams({ session }).toString()}`));
}

export function fetchHostConfig(machineId: string, session: string): Promise<HostSessionConfig> {
  return getJson(machinePath(machineId, `host-chats/session/config?${new URLSearchParams({ session }).toString()}`));
}

/** The chat's folder's files matching `query`, for "@" (as a pane chat lists its own). */
export async function fetchHostFiles(machineId: string, session: string, query: string, limit = 20): Promise<string[]> {
  return (await getJson<{ files: string[] }>(machinePath(machineId, `host-chats/files?${new URLSearchParams({ session, q: query, limit: String(limit) }).toString()}`))).files;
}

/**
 * Stores an attached file in the chat's folder on its PC (`.ovis/`, where a pane's go): its
 * path, which the message then carries as an attachment. Refused before reading for a file over
 * the limit (AttachmentTooLargeError), as a pane's upload is.
 */
export async function uploadHostFile(machineId: string, session: string, file: File): Promise<string> {
  assertAttachable(file);
  const data = base64FromBytes(new Uint8Array(await file.arrayBuffer()));
  return (await post<{ path: string }>(machineId, "host-chats/chat/upload", { session, media_type: file.type || "application/octet-stream", data, ...(file.name ? { name: file.name } : {}) })).path;
}

/** Sets the chat's mode or approvals on its host (only what is given): it stays the chat's, as in VS Code. */
export function setHostConfig(machineId: string, session: string, change: { mode?: string; approvals?: string }): Promise<{ ok: true }> {
  return post(machineId, "host-chats/session/config", { session, ...change });
}

/** Keeps the bridge subscribed to this chat for its lease (90 s): the screen renews it while it is shown. */
export async function watchHostChat(machineId: string, session: string): Promise<void> {
  await post(machineId, "host-chats/chat/watch", { session });
}

export function answerHost(machineId: string, body: HostAnswer | HostAsyncAnswer): Promise<{ ok: true }> {
  return post(machineId, "host-chats/chat/answer", body);
}

/** A form's answers, all at once: the host completes the request with them (chat/inputCompleted). */
export function answerHostForm(machineId: string, body: HostFormAnswer): Promise<{ ok: true }> {
  return post(machineId, "host-chats/chat/answer", body);
}

export function confirmHost(machineId: string, body: HostConfirm): Promise<{ ok: true }> {
  return post(machineId, "host-chats/chat/confirm", body);
}

// ─── A chat's actions ─────────────────────────────────────────────────────────
// The row and tab menus' Rename, Mark as read / unread, Mark as done / Restore and Delete: the
// bridge sends each to the PC's host as VS Code would, so VS Code shows the change too. Pins are
// this app's own (lib/sidebarPins.ts): the host has none.

export function renameHostChat(machineId: string, session: string, title: string): Promise<{ ok: true }> {
  return post(machineId, "host-chats/chat/rename", { session, title });
}

export function markHostChatRead(machineId: string, session: string, read: boolean): Promise<{ ok: true }> {
  return post(machineId, "host-chats/chat/read", { session, read });
}

/** Mark as done (archived) or Restore. */
export function archiveHostChat(machineId: string, session: string, archived: boolean): Promise<{ ok: true }> {
  return post(machineId, "host-chats/chat/archive", { session, archived });
}

/** Deletes the chat on its PC (a running turn is cancelled first): VS Code loses it too. */
export function deleteHostChat(machineId: string, session: string): Promise<{ ok: true }> {
  return post(machineId, "host-chats/chat/delete", { session });
}

/** Writes the model into the chat's shared draft, so VS Code's own picker shows it too. */
export async function setHostDraftModel(machineId: string, session: string, model: { id: string; effort?: string }): Promise<void> {
  await post(machineId, "host-chats/chat/draft", { session, model });
}

/**
 * A chat just made, set to Settings' new chat defaults (Agent host): the model as the chat's pick
 * (its draft, and the pills, carry it to the first send, as a pick in the chat's own picker does)
 * and the permissions as the session's. Either one the host refuses leaves the host's own: the
 * chat is made, and its pills show what it really has.
 */
export async function applyNewChatDefaults(machineId: string, session: string, defaults: { model: { id: string; effort?: string } | null; approvals: string | null }): Promise<void> {
  if (defaults.model) {
    choose(machineId, session, { model: defaults.model });
    await setHostDraftModel(machineId, session, defaults.model).catch(() => undefined);
  }
  if (defaults.approvals) await setHostConfig(machineId, session, { approvals: defaults.approvals }).catch(() => undefined);
}

/** The model and agent the phone picked for a chat's next message; `agent: null` is "Agent", no custom agent. */
export interface HostChoice { model?: { id: string; effort?: string }; agent?: string | null }

const choiceKey = (machineId: string, session: string): string => `ovis:host-chat-choice:${machineId}:${session}`;

function storage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.sessionStorage; } catch { return null; }
}

/** The phone's pending choice for this chat (sessionStorage): what its next send carries. */
export function chosenFor(machineId: string, session: string): HostChoice {
  try {
    const raw = storage()?.getItem(choiceKey(machineId, session));
    if (!raw) return {};
    const value = JSON.parse(raw) as HostChoice;
    const choice: HostChoice = {};
    if (value.model && typeof value.model.id === "string") choice.model = typeof value.model.effort === "string" ? { id: value.model.id, effort: value.model.effort } : { id: value.model.id };
    if (value.agent === null || typeof value.agent === "string") choice.agent = value.agent;
    return choice;
  } catch {
    return {};
  }
}

/** Adds a pick to the chat's pending choice. */
export function choose(machineId: string, session: string, change: HostChoice): void {
  const next = { ...chosenFor(machineId, session), ...change };
  try { storage()?.setItem(choiceKey(machineId, session), JSON.stringify(next)); } catch { /* the pick holds for this screen only */ }
}

function clearChoice(machineId: string, session: string): void {
  try { storage()?.removeItem(choiceKey(machineId, session)); } catch { /* nothing kept */ }
}

// ─── The composer's draft ────────────────────────────────────────────────────

/** Where a host chat's box keeps its words (the app's Composer draft store reads and writes it too). */
export const hostDraftKey = (machineId: string, session: string): string => `ovis:host-chat-draft:${machineId}:${session}`;
const draftKey = hostDraftKey;

/**
 * What the chat's box held when it was last left: its words wait there until sent or cleared. The
 * app's composer draft store holds it, as it holds a pane's, so the box and these read one draft.
 */
export function readHostDraft(machineId: string, session: string): string {
  return composerDrafts.read(draftKey(machineId, session)).text;
}

export function keepHostDraft(machineId: string, session: string, text: string): void {
  composerDrafts.set(draftKey(machineId, session), text);
}

// ─── One id per attempt ──────────────────────────────────────────────────────

const newId = (): string => globalThis.crypto.randomUUID();

/** How long a failed send's id is reused for the same words; a retry after it is a new message. */
export const HOST_ATTEMPT_TTL_MS = 10 * 60_000;

/**
 * The id an attempt goes under: the previous attempt's when it was for the same `key` (the same
 * words sent again after a failure, so the bridge dispatches them once), else a new one.
 */
/** What makes two sends the same message: the words, then the attached paths. */
export function sendKey(body: Pick<HostSend, "text" | "attachments">): string {
  const paths = (body.attachments ?? []).map((each) => each.path);
  return paths.length === 0 ? body.text.trim() : `${body.text.trim()}\u0000${paths.join("\u0000")}`;
}

export function attemptFor(previous: { key: string; id: string } | null, key: string, mint: () => string = newId): { key: string; id: string } {
  return previous !== null && previous.key === key ? previous : { key, id: mint() };
}

const attemptKey = (machineId: string, session: string): string => `ovis:host-chat-send:${machineId}:${session}`;

/**
 * The chat's failed send whose id a retry of the same words reuses: none once it is older than
 * HOST_ATTEMPT_TTL_MS (or carries no time), so later words that happen to match are a new message.
 */
function storedAttempt(machineId: string, session: string, now = Date.now()): { key: string; id: string } | null {
  try {
    const raw = storage()?.getItem(attemptKey(machineId, session));
    const value = raw ? JSON.parse(raw) as { key?: unknown; id?: unknown; at?: unknown } : null;
    if (!value || typeof value.key !== "string" || typeof value.id !== "string" || typeof value.at !== "number" || now - value.at > HOST_ATTEMPT_TTL_MS) return null;
    return { key: value.key, id: value.id };
  } catch { return null; }
}

function keepAttempt(machineId: string, session: string, attempt: { key: string; id: string }): void {
  try { storage()?.setItem(attemptKey(machineId, session), JSON.stringify({ ...attempt, at: Date.now() })); } catch { /* this attempt only */ }
}

function dropAttempt(machineId: string, session: string, id: string): void {
  try {
    const raw = storage()?.getItem(attemptKey(machineId, session));
    if (raw && (JSON.parse(raw) as { id?: unknown }).id === id) storage()?.removeItem(attemptKey(machineId, session));
  } catch { /* nothing kept */ }
}

/**
 * Whether a failed send or new chat may have gone out anyway: no answer (a network failure), or
 * the proxy's 502/504. The user is told to send again, which is safe: the same id goes once.
 */
export function maybeSent(cause: unknown): boolean {
  if (cause instanceof ApiError) return cause.status === 502 || cause.status === 504;
  return cause instanceof TypeError;
}

/** What a failed send or new chat says (sendErrorText for the chat's composer, which adds "Not sent"). */
export function sendErrorText(cause: unknown, t: Translate, plain = false): string {
  if (maybeSent(cause)) return t("Couldn't confirm it was sent. Send again: it won't go twice.");
  return plain ? errorText(cause) : t("Not sent: {error}", { error: errorText(cause) });
}

/** What a chat used last, as its read says: the pills show it while the phone has picked nothing. */
export interface HostLast { model: { id: string; effort: string | null } | null; agent: string | null }

/**
 * What a message carries, as the pills show it: the phone's pending pick, else the chat's last
 * model and agent. Every message carries them, since the host reads an absent model as its
 * default and an absent agent as none. "Agent" (null) and an unknown model go as absent.
 */
export function carriedChoice(choice: HostChoice, last: HostLast): Pick<HostSend, "model" | "agent"> {
  const model = choice.model ?? (last.model ? { id: last.model.id, ...(last.model.effort !== null ? { effort: last.model.effort } : {}) } : undefined);
  const agent = "agent" in choice ? choice.agent ?? null : last.agent;
  return { ...(model ? { model } : {}), ...(agent !== null ? { agent } : {}) };
}

/**
 * Sends one message with what the pills show (carriedChoice). Failed, nothing changes and nothing
 * is retried. Sent, the stored draft is let go, unless more was typed meanwhile, whether or not the
 * chat is still on screen: a sent message never comes back in the box to be sent twice. The
 * pending pick stays until a read shows it as the chat's last (settleChoice), so a queued message,
 * a read that is a moment behind, or a pick made during the send never lose it.
 */
/** `composer`: the app's Composer sent it and settles its own draft; else the words sent leave the draft here. */
export async function sendHost(machineId: string, body: Omit<HostSend, "id">, last: HostLast, composer = false): Promise<HostSendResult> {
  // the same words again after a failure go under the same id (kept with the draft, so leaving
  // the screen keeps it too); other words, or the next message after a sent one, get a new one
  const previous = storedAttempt(machineId, body.session);
  // the words, and the files when they go alone: a retry of the same chip is the same message
  const attempt = attemptFor(previous, sendKey(body));
  // the first try's time stands: a retry does not stretch the window it is reused in
  if (attempt !== previous) keepAttempt(machineId, body.session, attempt);
  const full: HostSend = { ...body, id: attempt.id, ...carriedChoice(chosenFor(machineId, body.session), last) };
  const result = await post<HostSendResult>(machineId, "host-chats/chat/send", full);
  dropAttempt(machineId, body.session, attempt.id);
  if (!composer && readHostDraft(machineId, body.session).trim() === body.text.trim()) keepHostDraft(machineId, body.session, "");
  return result;
}

/** Stops the chat's running turn (a chat with none is left be). */
export async function stopHost(machineId: string, session: string): Promise<void> {
  await post(machineId, "host-chats/chat/stop", { session });
}

/** VS Code's Stop on a background shell the host marks stoppable. */
export async function stopHostBackground(machineId: string, session: string, id: string): Promise<void> {
  await post(machineId, "host-chats/chat/background/stop", { session, id });
}

/** The chat's changeset as VS Code's Changes pill counts it; null when the host offers none. */
export async function fetchHostChanges(machineId: string, session: string, signal?: AbortSignal): Promise<HostChanges | null> {
  return (await getJson<{ changes: HostChanges | null }>(machinePath(machineId, `host-chats/changes?${new URLSearchParams({ session })}`), { signal })).changes;
}

/** One changed file's two sides, by its id in the changeset. */
export function fetchHostChangeDiff(machineId: string, session: string, id: string, signal?: AbortSignal): Promise<HostEditDiff> {
  return getJson<HostEditDiff>(machinePath(machineId, `host-chats/changes/diff?${new URLSearchParams({ session, ref: id })}`), { signal });
}

/** Each PR and issue link's state, as this server reads it (GET /api/references/state). */
export async function fetchReferenceStates(urls: readonly string[], signal?: AbortSignal): Promise<Record<string, ReferenceState>> {
  const query = new URLSearchParams(urls.map((url) => ["url", url])).toString();
  const answer = await getJson<{ states: Record<string, { state: ReferenceState }> }>(`/api/references/state?${query}`, { signal });
  return Object.fromEntries(Object.entries(answer.states).map(([url, each]) => [url, each.state]));
}

/** Try Again: resumes the chat's latest turn from the error it stopped at. */
export async function resumeHost(machineId: string, session: string): Promise<void> {
  await post(machineId, "host-chats/chat/resume", { session });
}

/** VS Code's Restore Checkpoint (Start Over on the first turn): undoes that turn's edits and every later one's. */
export async function restoreHostCheckpoint(machineId: string, session: string, turn: string): Promise<{ files: number }> {
  return post<{ files: number }>(machineId, "host-chats/chat/checkpoint/restore", { session, turn });
}

/**
 * VS Code's Fork Conversation: a new chat in the same session with this chat's turns before `turn`
 * (the request forked at). Its id is made here, so a retry of a lost answer makes no second fork.
 */
export async function forkHostChat(machineId: string, session: string, turn: string, id: string = crypto.randomUUID()): Promise<{ session: string }> {
  return post<{ session: string }>(machineId, "host-chats/chat/fork", { session, turn, id });
}

// ─── Hand off & continue (ZAC-262) ───────────────────────────────────────────

/**
 * Starts the bridge's hand-off job (a second tap gets the running job). `fresh` (a cold or
 * archived chat, ZAC-266): chat/continue stops the chat and opens a new one that reads this one's
 * record, no note. Else chat/handoff: `/handoff`, then `/resume` in a new chat. Neither archives.
 */
export async function startHandoff(machineId: string, session: string, fresh: boolean, message: string | null = null): Promise<HandoffJob> {
  // the owner's message for the new chat (ZAC-267): queued there behind its /resume; blank is none
  const then = message?.trim() ?? "";
  return (await post<{ job: HandoffJob }>(machineId, fresh ? "host-chats/chat/continue" : "host-chats/chat/handoff", then === "" ? { session } : { session, message: then })).job;
}

/** The chat's hand-off job; null when its bridge has none (it restarted, or forgot the job an hour after it ended). */
export async function fetchHandoff(machineId: string, session: string): Promise<HandoffJob | null> {
  try { return (await getJson<{ job: HandoffJob }>(machinePath(machineId, `host-chats/chat/handoff?${new URLSearchParams({ session }).toString()}`))).job; }
  catch (error) { if (error instanceof ApiError && error.status === 404) return null; throw error; }
}

const HANDOFF_POLL_MS = 2000;
// the /handoff turn may take its bridge's 20 min, and the new chat's start comes after: CT 208 follows as long
const HANDOFF_FOLLOW_MS = 25 * 60_000;
const handoffEnded = (state: HandoffState): boolean => state === "done" || state === "no_resume" || state === "timeout" || state === "failed";

/**
 * Reads the job every 2 s until it ends; null when it is lost (a 404: the bridge restarted) or
 * still running after 25 min. A failed read (the PC dropped a moment) is tried again on the next tick.
 */
export async function followHandoff(machineId: string, session: string, opts: { poll(ms: number): Promise<void>; onState(job: HandoffJob): void }): Promise<HandoffJob | null> {
  for (let waited = 0; waited < HANDOFF_FOLLOW_MS; waited += HANDOFF_POLL_MS) {
    await opts.poll(HANDOFF_POLL_MS);
    let job: HandoffJob | null;
    try { job = await fetchHandoff(machineId, session); } catch { continue; }
    if (job === null) return null;
    opts.onState(job);
    if (handoffEnded(job.state)) return job;
  }
  return null;
}

/**
 * The "Hand off & continue" button: starts the job (chat/continue when `fresh`, else chat/handoff),
 * follows it, and answers the new chat when there is one (`done`, or `failed` with
 * `resume_not_sent`, whose chat exists without its /resume), with the job's mode for the outcome
 * line; else the banner's line saying why. It opens nothing itself: the owner taps Open new chat
 * (ZAC-266). A refused fresh request never falls back to a note.
 */
export async function handOffAndContinue(machineId: string, session: string, opts: {
  pc: string; t: Translate; fresh: boolean; message?: string | null; poll(ms: number): Promise<void>; onState(job: HandoffJob): void;
}): Promise<{ note: string } | { opened: string; mode: "note" | "fresh" }> {
  const { t } = opts;
  const note = (text: string) => ({ note: text });
  let job: HandoffJob;
  try { job = await startHandoff(machineId, session, opts.fresh, opts.message ?? null); }
  catch (error) {
    if (!(error instanceof ApiError)) return note(errorText(error));
    // the host won't open that chat; any other 404 is a bridge that knows no such route
    if (error.status === 404 && error.code === "host_chat_missing") return note(t("This chat can't hand off from here"));
    if (error.status === 404) return note(t("Update the bridge on {pc} to hand off from here", { pc: opts.pc }));
    switch (error.code) {
      case "busy": return note(t("It's working: try again when it's done"));
      case "no_handoff": case "no_resume": case "no_folder": return note(t("This chat can't hand off from here"));
      case "no_record": return note(t("This chat's record isn't on its PC"));
      case "recent_handoff": return note(t("A hand-off was just written: open the chat"));
      default: return note(errorText(error));
    }
  }
  opts.onState(job);
  const end = handoffEnded(job.state) ? job : await followHandoff(machineId, session, opts);
  if (end === null) return note(t("Lost track of the hand-off: open the chat"));
  if (end.newSession !== null && (end.state === "done" || end.state === "failed")) return { opened: end.newSession, mode: end.mode ?? (opts.fresh ? "fresh" : "note") };
  if (end.state === "no_resume") return note(t("Hand-off note written, but no /resume line: open the chat"));
  // timeout, or a step the host failed before the new chat existed
  return note(t("Hand-off didn't finish: open the chat"));
}

/** Redo: puts back the edits a restore undid. */
export async function redoHostCheckpoint(machineId: string, session: string): Promise<{ files: number }> {
  return post<{ files: number }>(machineId, "host-chats/chat/checkpoint/redo", { session });
}

/** Takes a steering or queued message off before it goes. */
export async function removeHostPending(machineId: string, session: string, id: string): Promise<void> {
  await post(machineId, "host-chats/chat/pending/remove", { session, id });
}

/** VS Code's Send Immediately on a waiting message: the turn stops and the message starts the next one. */
export async function sendHostPendingNow(machineId: string, session: string, id: string): Promise<void> {
  await post(machineId, "host-chats/chat/pending/send_now", { session, id });
}

/**
 * The chat's pending pick once a read says what the chat used last: a pick the chat now uses is
 * let go (the pills then show the chat's own, the same values, and follow a change made in VS
 * Code after it); any other pick stays pending.
 */
export function settleChoice(machineId: string, session: string, last: HostLast): HostChoice {
  const choice = chosenFor(machineId, session);
  const modelUsed = choice.model === undefined || (last.model?.id === choice.model.id && last.model.effort === (choice.model.effort ?? null));
  const agentUsed = !("agent" in choice) || (choice.agent ?? null) === last.agent;
  if (Object.keys(choice).length > 0 && modelUsed && agentUsed) { clearChoice(machineId, session); return {}; }
  return choice;
}

// ─── Words for the screens ───────────────────────────────────────────────────

/** What a failed request says to the user: the bridge's own message, else the error's. */
export function errorText(cause: unknown): string {
  return cause instanceof ApiError ? cause.detail : cause instanceof Error ? cause.message : String(cause);
}

/** An agent's name from its file's uri (`…/Report.agent.md` → Report), for an agent the list does not name. */
export function agentName(uri: string): string {
  const file = decodeURIComponent(uri.split("/").pop() ?? uri);
  return file.replace(/\.agent\.md$/i, "").replace(/\.md$/i, "") || uri;
}

/** A folder's last name (`/tmp/repo/` → repo), as its chip says it. */
export function basename(path: string): string {
  const trimmed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return trimmed.split("/").pop() || path;
}

// ─── A new chat ──────────────────────────────────────────────────────────────

const FOLDERS_MAX = 8;

/** The folders a new chat on this PC offers as chips: its chats' folders, the newest chat's first, at most 8. */
export function folderChoices(rows: HostChatRow[]): string[] {
  const folders: string[] = [];
  for (const row of newestFirst(rows)) {
    if (row.cwd === null || row.cwd === "" || folders.includes(row.cwd)) continue;
    folders.push(row.cwd);
    if (folders.length === FOLDERS_MAX) break;
  }
  return folders;
}

/**
 * Starts a chat in a folder of the PC with its first message, once (never retried): the session made.
 * A refusal throws and nothing was made. When the chat was made but its first message did not go
 * (`sent: false`), the words wait in that chat's composer and the picks in its pending choice, for
 * the user to send there: the phone never makes another chat nor sends them on its own.
 */
export async function createHostChat(machineId: string, body: HostNew): Promise<string> {
  const result = await post<HostNewResult>(machineId, "host-chats/chat/new", body);
  if (result.sent === false) {
    keepHostDraft(machineId, result.session, body.text ?? "");
    const change: HostChoice = {};
    if (body.model) change.model = body.model;
    if (body.agent !== undefined) change.agent = body.agent;
    if (Object.keys(change).length > 0) choose(machineId, result.session, change);
  }
  return result.session;
}

/**
 * VS Code's New Chat: the chat made in `cwd` with no message, opened for its own composer to send
 * the first one. Once (the id keeps a retry from making a second); a refusal throws.
 */
export async function openEmptyHostChat(machineId: string, body: { id: string; cwd: string }): Promise<string> {
  return (await post<HostNewResult>(machineId, "host-chats/chat/new", body)).session;
}

/** The chat was left: the bridge disposes it if it opened it empty and it still has no message. */
export async function discardHostChat(machineId: string, session: string): Promise<boolean> {
  return (await post<{ discarded: boolean }>(machineId, "host-chats/chat/discard", { session })).discarded;
}

/**
 * The chat whose models and agents a new chat in `cwd` offers (they are a session's): the newest
 * chat in that folder, else the PC's newest; null when the PC has none.
 */
export function sessionForFolder(rows: HostChatRow[], cwd: string): string | null {
  const newest = newestFirst(rows);
  return (newest.find((row) => row.cwd === cwd.trim()) ?? newest[0])?.session ?? null;
}

/**
 * A chat's models under their provider: the part of the id before its first `/`. An id with none
 * is one of the host's own Copilot models; that group (provider null) comes first.
 */
export function groupModels(models: readonly HostModel[]): { provider: string | null; models: HostModel[] }[] {
  const groups = new Map<string | null, HostModel[]>();
  for (const model of models) {
    const at = model.id.indexOf("/");
    const provider = at > 0 ? model.id.slice(0, at) : null;
    groups.set(provider, [...groups.get(provider) ?? [], model]);
  }
  const own = groups.get(null);
  const named = [...groups].filter(([provider]) => provider !== null);
  return [...(own ? [[null, own] as const] : []), ...named].map(([provider, list]) => ({ provider, models: list }));
}

// ─── The pushes ──────────────────────────────────────────────────────────────

type HostChatMessage = Extract<ServerMessage, { type: "host-chat-state" | "host-chat-changed" }>;
const listeners = new Set<(machineId: string, message: HostChatMessage) => void>();

export function isHostChatMessage(message: ServerMessage): message is HostChatMessage {
  return message.type === "host-chat-state" || message.type === "host-chat-changed";
}

/** A PC's host chat push, from App.tsx's /api/machines/events: the lists that care refetch. */
export function noteHostChatMessage(machineId: string, message: HostChatMessage): void {
  for (const listener of [...listeners]) listener(machineId, message);
}

/**
 * App.tsx's event stream hands every event here first: a PC's host chat push is taken (true) and
 * goes to the lists and the chat screen, before the stream's pane-snapshot bookkeeping, which it
 * must not touch (a chat streaming would otherwise throw away every roster poll).
 */
export function takeHostChatEvent(payload: MachineEvent, known: (machineId: string) => boolean): boolean {
  if (payload.type !== "machine-message" || !isHostChatMessage(payload.message)) return false;
  if (known(payload.machine_id)) noteHostChatMessage(payload.machine_id, payload.message);
  return true;
}

const resumeListeners = new Set<() => void>();
const rowListeners = new Set<(machineId: string, rows: readonly HostChatRow[]) => void>();

/** Calls `listener` with a PC's rows each time its list is shown anew (HostPcs): the costs feed asks again on a change (lib/rowCache.ts). */
export function onHostChatRows(listener: (machineId: string, rows: readonly HostChatRow[]) => void): () => void {
  rowListeners.add(listener);
  return () => { rowListeners.delete(listener); };
}

/** App.tsx's event stream opened (or reopened after a drop): pushes may have been missed meanwhile. */
export function noteHostChatStreamOpen(): void {
  for (const listener of [...resumeListeners]) listener();
}

/**
 * Calls `listener` when what is shown may be stale: the page is shown again (a phone back from
 * the background) or the app's event stream (re)opened. The lists and the open chat read again.
 */
export function onHostChatResume(listener: () => void): () => void {
  resumeListeners.add(listener);
  const shown = (): void => { if (document.visibilityState === "visible") listener(); };
  // a test's stand-in document may have no events (CostsSheet.test.tsx): no page to watch then
  const page = typeof document === "undefined" || typeof document.addEventListener !== "function" ? null : document;
  page?.addEventListener("visibilitychange", shown);
  return () => { resumeListeners.delete(listener); page?.removeEventListener("visibilitychange", shown); };
}

export function onHostChatMessage(listener: (machineId: string, message: HostChatMessage) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// ─── Each PC's list ──────────────────────────────────────────────────────────

/**
 * A PC's group: its host's state (null until read) and its chats, newest first. `stale`: the last
 * list read failed (a down host has none), so `chats` is not the PC's word on which chats exist.
 */
export interface HostPc { host: AgentHostState | null; chats: HostChatRow[]; stale?: true }

/**
 * Whether the chat on screen is to be marked read, as VS Code does: when it is opened unread, and
 * when its turn ends while it is shown (`was` is its row before, undefined on opening). A chat the
 * user marks unread while it is open stays unread: only a change of what is seen reads it.
 */
export function readsOnView(was: HostChatRow | undefined, now: HostChatRow | undefined): boolean {
  if (now === undefined || !now.unread || now.status === "working") return false;
  return was === undefined || was.status === "working";
}

/**
 * What a working host chat waits on, in VS Code's order (chatListRenderer's persistent progress):
 * an open question, then tool calls waiting for a yes or no, then background work (subagents and
 * commands); null when none, and the app's own working word stands. A bridge from before these
 * fields sends none of them: nothing to say.
 */
export function hostStatusLine(read: HostChatRead, t: Translate, { workShown = false }: { workShown?: boolean } = {}): string | null {
  // an open question's card over the composer says it already: a line between it and the todo tab
  // said it twice (owner, ZAC-228)
  if (read.prompt?.kind === "question") return null;
  const confirmations = read.confirmations ?? 0;
  if (confirmations > 0) return confirmations === 1 ? t("1 confirmation pending") : t("{0} confirmations pending", { 0: confirmations });
  // the session pills name the running work ("1 subagent", "2 shells"): the same count twice is noise
  if (workShown) return null;
  const { subagents, commands } = read.background ?? { subagents: 0, commands: 0 };
  const agents = subagents === 1 ? t("1 subagent") : subagents > 1 ? t("{0} subagents", { 0: subagents }) : null;
  const shells = commands === 1 ? t("1 background command") : commands > 1 ? t("{0} background commands", { 0: commands }) : null;
  if (agents && shells) return t("{0} and {1} running", { 0: agents, 1: shells });
  if (agents) return subagents === 1 ? t("1 subagent running") : t("{0} subagents running", { 0: subagents });
  if (shells) return commands === 1 ? t("1 background command running") : t("{0} background commands running", { 0: commands });
  return null;
}

/** Tokens as VS Code's meter writes them: 850, 1.5K, 84K, 1M. */
export function tokens(value: number): string {
  if (value < 1000) return String(value);
  const [scaled, unit] = value >= 1_000_000 ? [value / 1_000_000, "M"] : [value / 1000, "K"];
  return `${scaled >= 10 ? Math.round(scaled) : Math.round(scaled * 10) / 10}${unit}`;
}

/**
 * The chat's context window as a meter: "42% · 84K / 200K" and the bar's share (at most 100).
 * Null when Copilot reported nothing usable.
 */
export function contextMeter(usage: HostContextUsage | null): { percent: number; label: string } | null {
  if (usage === null || !Number.isFinite(usage.currentTokens) || !Number.isFinite(usage.tokenLimit) || usage.tokenLimit <= 0) return null;
  // VS Code's meter clamps the figure to 100 (chatContextUsageWidget); the counts say how far over
  const share = Math.min(100, Math.round((usage.currentTokens / usage.tokenLimit) * 100));
  return { percent: share, label: `${share}% · ${tokens(usage.currentTokens)} / ${tokens(usage.tokenLimit)}` };
}

/**
 * The header's connection chip for an open host chat (it has no pane, whose stream sets it): live
 * while its PC's host is connected and its list current. A read that is loading or failed says so
 * in the chat itself; here it read as "reconnecting" and pulsed while the host was up.
 */
export function hostChatLive(pc: HostPc | undefined): boolean {
  return pc !== undefined && !pc.stale && pc.host?.state === "connected";
}

/**
 * Whether the open chat `session` was closed on its PC: marked done, or gone from a list its
 * connected host just gave. A PC not listed, a host not connected or a list that failed to read
 * say nothing: the chat stays open through a host restart or a dropped PC.
 */
export function openHostChatClosed(pc: HostPc | undefined, session: string): boolean {
  if (!pc || pc.stale || pc.host?.state !== "connected") {
    return pc?.chats.find((chat) => chat.session === session)?.archived === true;
  }
  const row = pc.chats.find((chat) => chat.session === session);
  return row === undefined || row.archived;
}

/**
 * One minute ticker for the whole page (ZAC-260): every row's age and cache mark reads the same
 * clock, so a list of 50 chats runs one interval, not 50. It runs only while something listens and
 * the page is shown: a hidden tab does not tick, and catches up the moment it is shown again.
 */
export const minuteClock = (() => {
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();
  const hidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";
  const tick = (): void => { now = Date.now(); for (const listener of listeners) listener(); };
  const sync = (): void => {
    const wanted = listeners.size > 0 && !hidden();
    if (wanted && timer === null) { timer = setInterval(tick, 60_000); if (Date.now() - now >= 60_000) tick(); }
    else if (!wanted && timer !== null) { clearInterval(timer); timer = null; }
  };
  const onVisibility = (): void => sync();
  return {
    subscribe(listener: () => void): () => void {
      if (listeners.size === 0 && typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
      listeners.add(listener);
      sync();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
        sync();
      };
    },
    read: (): number => now,
    /** whether the interval runs now (for a test) */
    running: (): boolean => timer !== null,
  };
})();

/** The clock the chats' ages, the recent window and the cache marks read: once a minute, shared (minuteClock). */
export function useMinuteClock(): number {
  return useSyncExternalStore(minuteClock.subscribe, minuteClock.read, minuteClock.read);
}

/** A read failure that says the PC's bridge has the feature on and its host is down: it still gets a group. */
function hostDownError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 503 && error.code === "agent_host_down";
}

/**
 * The PCs' groups, kept outside React so the rules are testable: which PC gets a group, when each
 * is read again, and that a later read supersedes an earlier one still in flight.
 *
 * - A PC gets a group only when its host state reads, or its bridge says its host is down (503
 *   `agent_host_down`). `host_chats_off` (404) and any other failure (502, 504, a network error) give it
 *   none: off stays off through a transient error. A PC already shown keeps what it shows.
 * - A PC that said `host_chats_off` is asked again on the next roster change, or when it pushes a
 *   host state (which says it has the feature).
 * - Every other online PC is read again on its list pushes, and on `resume()`: the page shown
 *   again, or the app's event stream (re)opened, after which any push may have been missed.
 */
/**
 * A chat's row as an action of this page left it, until the PC's list says the same: the bridge
 * answers once it has sent the action, and the host's list follows a moment later.
 */
interface RowEdit { change: Partial<HostChatRow> | "gone"; settled: boolean; until: number }
/** How long a settled edit outlives reads that do not show it yet: then the PC's list wins. */
export const ROW_EDIT_MS = 10_000;

const editShown = (row: HostChatRow | undefined, change: RowEdit["change"]): boolean =>
  change === "gone" ? row === undefined : row !== undefined && Object.entries(change).every(([key, value]) => row[key as keyof HostChatRow] === value);

export class HostPcs {
  private pcs: ReadonlyMap<string, HostPc> = new Map();
  /** each PC as its bridge last listed it, before this page's edits */
  private read = new Map<string, HostPc>();
  private readonly edits = new Map<string, Map<string, RowEdit>>();
  private online: readonly string[] = [];
  private readonly off = new Set<string>();
  private readonly generation = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly reads = new Set<Promise<void>>();

  readonly get = (): ReadonlyMap<string, HostPc> => this.pcs;

  /** Settles once every read started so far has (tests wait on this rather than on time). */
  async idle(): Promise<void> {
    while (this.reads.size > 0) await Promise.all([...this.reads]);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** A new roster asks every online PC again, the ones that said off too. */
  setRoster(online: readonly string[]): void {
    this.online = online;
    this.off.clear();
    this.read = new Map([...this.read].filter(([id]) => online.includes(id)));
    this.set(new Map([...this.pcs].filter(([id]) => online.includes(id))));
    for (const id of online) this.refresh(id);
  }

  /** Reads every online PC again but the ones that said off. */
  resume(): void {
    for (const id of this.online) if (!this.off.has(id)) this.refresh(id);
  }

  message(machineId: string, message: HostChatMessage): void {
    if (!this.online.includes(machineId)) return;
    if (message.type === "host-chat-state") {
      this.off.delete(machineId);
      this.refresh(machineId, message.host);
      return;
    }
    // one chat's change is the chat screen's; its row's state comes with a list change
    if (message.session === null && !this.off.has(machineId)) this.refresh(machineId);
  }

  /** The pushes and resume() wired up, until the returned function is called. */
  listen(): () => void {
    const stops = [onHostChatMessage((machineId, message) => this.message(machineId, message)), onHostChatResume(() => this.resume())];
    return () => { for (const stop of stops) stop(); };
  }

  refresh(machineId: string, host?: AgentHostState): void {
    const turn = (this.generation.get(machineId) ?? 0) + 1;
    this.generation.set(machineId, turn);
    if (host) {
      const read = this.read.get(machineId);
      // the pushed state comes before its list: until that is read, the chats shown are not its word
      if (read) this.read.set(machineId, { ...read, host, stale: true });
      this.set(withPc(this.pcs, machineId, { host, chats: this.pcs.get(machineId)?.chats ?? [], stale: true }));
    }
    const read = Promise.allSettled([host ? Promise.resolve(host) : fetchHostState(machineId), fetchHostChats(machineId)]).then(([state, chats]) => {
      if (this.generation.get(machineId) !== turn || !this.online.includes(machineId)) return;
      if ((state.status === "rejected" && isHostChatsOff(state.reason)) || (chats.status === "rejected" && isHostChatsOff(chats.reason))) {
        this.off.add(machineId);
        this.read.delete(machineId);
        this.set(withoutPc(this.pcs, machineId));
        return;
      }
      const previous = this.pcs.get(machineId);
      const on = state.status === "fulfilled" || hostDownError(state.reason) || hostDownError(chats.status === "rejected" ? chats.reason : null);
      // a PC not shown yet whose bridge could not say the feature is on gets no group
      if (!on && !previous) return;
      const nextHost = state.status === "fulfilled" ? state.value : previous?.host ?? null;
      // a host that is down (503) has no list; any other failure keeps what was shown
      const down = chats.status === "rejected" && chats.reason instanceof ApiError && chats.reason.status === 503;
      const nextChats = chats.status === "fulfilled" ? newestFirst(chats.value) : down ? [] : this.read.get(machineId)?.chats ?? previous?.chats ?? [];
      this.read.set(machineId, { host: nextHost, chats: nextChats, ...(chats.status === "fulfilled" ? {} : { stale: true as const }) });
      this.show(machineId);
    });
    this.reads.add(read);
    void read.finally(() => this.reads.delete(read));
  }

  rename(machineId: string, session: string, title: string): Promise<void> {
    return this.act(machineId, session, { title }, () => renameHostChat(machineId, session, title));
  }

  /** Mark as read (true) or unread: the row says so at once, and goes back if the PC refuses. */
  setRead(machineId: string, session: string, read: boolean): Promise<void> {
    return this.act(machineId, session, { unread: !read }, () => markHostChatRead(machineId, session, read));
  }

  /**
   * Mark as done (true) or Restore. Shown once the bridge has it: a done chat leaves its tab, and
   * the open one is let go, which a refusal could not undo.
   */
  setArchived(machineId: string, session: string, archived: boolean): Promise<void> {
    return this.act(machineId, session, { archived }, () => archiveHostChat(machineId, session, archived), false);
  }

  /** Deletes the chat; its row goes once the bridge has deleted it (a refusal leaves it be). */
  remove(machineId: string, session: string): Promise<void> {
    return this.act(machineId, session, "gone", () => deleteHostChat(machineId, session), false);
  }

  /**
   * Sends the action and shows `change` on the chat's row: at once when `early` (a refusal then
   * takes it back), else once the bridge has it. A refusal is thrown to the caller, which says so.
   * The row keeps the change until the PC's list shows it too; a later action on it replaces this one.
   */
  private async act(machineId: string, session: string, change: RowEdit["change"], send: () => Promise<unknown>, early = true): Promise<void> {
    const rows = this.edits.get(machineId) ?? new Map<string, RowEdit>();
    this.edits.set(machineId, rows);
    const edit: RowEdit = { change, settled: false, until: 0 };
    // a refusal puts back what was shown before: an earlier edit of this row the list has not caught up with too
    const before = rows.get(session);
    if (early) { rows.set(session, edit); this.show(machineId); }
    try {
      await send();
    } catch (error) {
      if (early && rows.get(session) === edit) { if (before) rows.set(session, before); else rows.delete(session); }
      this.show(machineId);
      throw error;
    }
    if (!early && rows.has(session) && rows.get(session) !== before) return; // a later action has the row
    edit.settled = true;
    edit.until = Date.now() + ROW_EDIT_MS;
    rows.set(session, edit);
    this.show(machineId);
  }

  /** A PC's group: its last read, with the edits it does not show yet laid over it. */
  private show(machineId: string): void {
    const read = this.read.get(machineId) ?? this.pcs.get(machineId);
    if (!read) return;
    const rows = this.edits.get(machineId);
    let chats = read.chats;
    for (const [session, edit] of rows ?? []) {
      const row = chats.find((each) => each.session === session);
      // the PC's list caught up, or had its time: the edit goes
      if (edit.settled && (editShown(row, edit.change) || Date.now() > edit.until)) { rows!.delete(session); continue; }
      if (!row) continue;
      chats = edit.change === "gone" ? chats.filter((each) => each !== row) : chats.map((each) => each === row ? { ...each, ...edit.change as Partial<HostChatRow> } : each);
    }
    this.set(withPc(this.pcs, machineId, { host: read.host, chats, ...(read.stale ? { stale: true as const } : {}) }));
    for (const listener of [...rowListeners]) listener(machineId, chats);
  }

  private set(next: ReadonlyMap<string, HostPc>): void {
    if (next === this.pcs) return;
    this.pcs = next;
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * The PCs whose host chats are read: all of them, or none while Settings hides agent host chats
 * (Agent host, Show agent host chats). Read from no PC, they leave the sidebar, the tab strips,
 * Agents and All agents together, as if the PCs had none: herdr as it is without them.
 */
export function hostChatRoster<T>(machines: readonly T[], shown: boolean): readonly T[] {
  return shown ? machines : NO_MACHINES;
}
const NO_MACHINES: readonly never[] = [];

/** The agents New offers: Agent host only while agent host chats are shown. */
export function offeredAgents<T extends { kind: string }>(agents: T[], hostShown: boolean): T[] {
  return hostShown ? agents : agents.filter((agent) => agent.kind !== HOST_AGENT_KIND);
}

/** The host chats of every connected PC whose bridge has them (HostPcs, in React). */
export function useHostChats(machines: readonly Machine[]): ReadonlyMap<string, HostPc> {
  return useHostChatPcs(machines).pcs;
}

/** useHostChats, with the tracker whose actions (rename, read, done, delete) edit what it shows. */
export function useHostChatPcs(machines: readonly Machine[]): { pcs: ReadonlyMap<string, HostPc>; tracker: HostPcs } {
  const [tracker] = useState(() => new HostPcs());
  const pcs = useSyncExternalStore(tracker.subscribe, tracker.get);
  const online = useMemo(() => machines.filter((machine) => machine.state === "connected").map((machine) => machine.id), [machines]);
  const roster = online.join("\n");
  useEffect(() => { tracker.setRoster(online); }, [roster]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => tracker.listen(), [tracker]);
  return { pcs, tracker };
}

function newestFirst(rows: HostChatRow[]): HostChatRow[] {
  return [...rows].sort((a, b) => modified(b) - modified(a));
}

function withPc(current: ReadonlyMap<string, HostPc>, machineId: string, pc: HostPc): ReadonlyMap<string, HostPc> {
  const previous = current.get(machineId);
  if (previous && JSON.stringify(previous) === JSON.stringify(pc)) return current;
  return new Map(current).set(machineId, pc);
}

function withoutPc(current: ReadonlyMap<string, HostPc>, machineId: string): ReadonlyMap<string, HostPc> {
  if (!current.has(machineId)) return current;
  const next = new Map(current);
  next.delete(machineId);
  return next;
}
