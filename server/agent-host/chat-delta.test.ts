import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import type { HostChatRead } from "../../shared/host-chats.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";
import { applyDelta, knownParam, knownQuery, LIVE_ASK, PAGE_MAX_CHARS, prependPage, TAIL_MAX_CHARS } from "../../shared/host-chat-delta.ts";
import { handleMachineRequest } from "../machine-api.ts";
import type { MachineManager } from "../machines.ts";
import { cutRead } from "./chat-parts.ts";
import { PREVIEW_CHARS } from "../../shared/host-chat-parts.ts";
import { clearPrefixCache, DELTA_HEADER, DELTA_LEVEL, deltaRead, liveHashes, pageBefore, PREFIX_CACHE_CHARS, PREFIX_CACHE_ENTRIES, prefixCacheSize, prefixHashes, settledParts, takeLivePasses, takePrefixHashed, WindowMoved } from "./chat-delta.ts";

const turnPair = (i: number, words = `FICTIONAL message ${i}`): ConversationTurn[] => [
  { role: "user", parts: [{ kind: "text", text: words }] } as ConversationTurn,
  { role: "assistant", parts: [{ kind: "text", text: `FICTIONAL reply to ${words}` }] } as ConversationTurn,
];

const chatRead = (pairs: number, overrides: Partial<HostChatRead> = {}): HostChatRead => ({
  session: "copilotcli:/fictional", title: "FICTIONAL chat", status: "idle",
  turns: Array.from({ length: pairs }, (_, i) => turnPair(i)).flat(),
  cursor: null, prompt: null, model: null, agent: null, busy: false, pending: [],
  commands: [{ name: "fictional-skill", description: "FICTIONAL does a thing", kind: "skill" }] as unknown as HostChatRead["commands"],
  background: { subagents: 0, commands: 0 }, confirmations: 0, context: null, message_ids: Array.from({ length: pairs }, (_, i) => `t${i}`),
  checkpoints: [], restored: null, signature: `sig-${pairs}`, ...overrides,
});

const query = (base: HostChatRead | null, extra: Record<string, string> = {}) =>
  new URLSearchParams({ ...(base?.base ? { known: knownParam(base.base) } : {}), ...(base?.commands_hash ? { commands: base.commands_hash } : {}), ...extra });

describe("a chat read's prefix digest (ZAC-340)", () => {
  it("is the digest of JSON.stringify(turns.slice(0, n)) for every n, from one pass", () => {
    const turns = chatRead(3).turns;
    const all = [0, 1, 2, 3, 4, 5, 6];
    const hashes = prefixHashes(turns, all);
    for (const n of all) expect(hashes.get(n)).toBe(createHash("sha256").update(JSON.stringify(turns.slice(0, n))).digest("base64url").slice(0, 22));
    expect(prefixHashes(turns, [7, -1]).size).toBe(0);
  });

  it("a delta applied to the read it was asked against is the full read, deep equal", () => {
    const before = deltaRead(chatRead(5), new URLSearchParams());
    // idle and unchanged
    const same = deltaRead(chatRead(5), query(before));
    expect(same.turns).toEqual([]);
    expect(applyDelta(before, same)).toEqual(before);
    // a new host turn and a changed command list
    const grown = chatRead(6, { commands: [] });
    const delta = deltaRead(grown, query(before));
    expect(delta.delta).toEqual({ from: 10 });
    expect(delta.turns).toEqual(grown.turns.slice(10));
    expect(applyDelta(before, delta)).toEqual(deltaRead(grown, new URLSearchParams()));
  });

  it("a busy chat changing its last turn: the delta resends that turn alone and rebuilds the full read", () => {
    const busy = (words: string) => chatRead(4, { busy: true, status: "working", turns: [...chatRead(3).turns, ...turnPair(3, words)] });
    const before = deltaRead(busy("FICTIONAL working"), new URLSearchParams());
    expect(before.base!.n).toBe(6);
    const later = busy("FICTIONAL working, further on");
    const delta = deltaRead(later, query(before));
    expect(delta.delta).toEqual({ from: 6 });
    expect(delta.turns).toEqual(later.turns.slice(6));
    expect(applyDelta(before, delta)).toEqual(deltaRead(later, new URLSearchParams()));
  });

  it("a delta that cannot be joined to what is held is refused", () => {
    const held = deltaRead(chatRead(1), new URLSearchParams());
    const far = deltaRead(chatRead(5), new URLSearchParams());
    expect(applyDelta(held, { ...far, turns: [], delta: { from: 8 } })).toBeNull();
    expect(applyDelta(null, { ...far, delta: { from: 0 } })).toBeNull();
    const { commands: _commands, ...noCommands } = far;
    expect(applyDelta(null, { ...noCommands, commands_same: true } as HostChatRead)).toBeNull();
  });
});

describe("CT 208's proxy for a bridge before ZAC-340", () => {
  const servers: { stop(force?: boolean): void }[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

  /** A stand-in bridge: answers each chat read with `read()`, with or without the delta header. */
  function bridge(read: () => HostChatRead, headers: Record<string, string> = {}) {
    const asked: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      asked.push(new URL(request.url).search);
      return new Response(JSON.stringify(read()), { headers: { "content-type": "application/json", ...headers } });
    } });
    servers.push(server);
    const manager = { endpoint: (id: string) => id === "pc" ? { url: `http://127.0.0.1:${server.port}`, token: "FICTIONAL-token" } : null, trackTerminal: () => () => {} } as unknown as MachineManager;
    const get = async (search: string) => (await (await handleMachineRequest(new Request(`http://127.0.0.1/api/machines/pc/host-chats/chat${search}`), manager)).json()) as HostChatRead;
    return { asked, get };
  }

  it("adds the base the old bridge does not, and answers the phone's known with only what changed", async () => {
    let current = chatRead(4);
    const pc = bridge(() => current);
    const first = await pc.get("?session=s");
    expect(first.base).toEqual({ n: 8, hash: expect.any(String) });
    expect(first.turns).toHaveLength(8);
    current = chatRead(5);
    const next = await pc.get(`?session=s&${query(first).toString()}`);
    // the bridge is asked with the same query: a bridge that knows `known` answers it itself
    expect(pc.asked[1]).toContain("known=");
    expect(next.delta).toEqual({ from: 8 });
    expect(next.turns).toEqual(current.turns.slice(8));
    expect(next.commands_same).toBe(true);
    expect(applyDelta(first, next)).toEqual(deltaRead(current, new URLSearchParams()));
  });

  it("an answer that already has its base or a delta is passed on as it is, header or not", async () => {
    const before = deltaRead(chatRead(2), new URLSearchParams());
    const answered = deltaRead(chatRead(3), query(before));
    expect(answered.delta).toEqual({ from: 4 });
    // no header (a proxy or bridge between that drops it): the delta must not be made again over the tail
    const headerless = bridge(() => answered);
    expect(await headerless.get(`?session=s&${query(before).toString()}`)).toEqual(answered);
    const full = deltaRead(chatRead(3), new URLSearchParams());
    const withBase = bridge(() => full);
    expect(await withBase.get(`?session=s&known=${encodeURIComponent("4.AAAAAAAAAAAAAAAAAAAAAA")}`)).toEqual(full);
  });

  it("passes a new bridge's answer and an older page on as they are", async () => {
    const answered = deltaRead(chatRead(2), new URLSearchParams());
    const fresh = bridge(() => answered, { [DELTA_HEADER]: DELTA_LEVEL });
    expect(await fresh.get(`?session=s&${query(answered).toString()}`)).toEqual(answered);
    const old = bridge(() => chatRead(2));
    const page = await old.get(`?session=s&before=c1&${query(answered).toString()}`);
    expect(page.base).toBeUndefined();
    expect(page.turns).toHaveLength(4);
  });
});

describe("the first open of a chat: its last turns, the older ones paged in (ZAC-340 part 2)", () => {
  const big = (i: number, chars: number) => turnPair(i, `FICTIONAL ${i} ${"w".repeat(chars)}`);
  const sized = (pairs: number, chars: (i: number) => number, overrides: Partial<HostChatRead> = {}) =>
    chatRead(pairs, { turns: Array.from({ length: pairs }, (_, i) => big(i, chars(i))).flat(), ...overrides });
  const tail = new URLSearchParams({ tail: "1" });
  const chars = (turns: unknown[]) => turns.reduce<number>((sum, turn) => sum + JSON.stringify(turn).length, 0);

  it("a tail holds the last 10 host turns, fewer past 150 KB, and never less than the last host turn", () => {
    const small = deltaRead(chatRead(30), tail);
    expect(small.offset).toBe(40);
    expect(small.turns).toEqual(chatRead(30).turns.slice(40));
    expect(small.base).toEqual({ from: 40, n: 60, hash: expect.any(String), anchor: "t20" });
    const heavy = sized(30, () => 40_000);
    const cut = deltaRead(heavy, tail);
    expect(cut.turns.length).toBeLessThan(20);
    expect(chars(cut.turns)).toBeLessThanOrEqual(TAIL_MAX_CHARS);
    expect(chars(heavy.turns.slice(cut.offset! - 2))).toBeGreaterThan(TAIL_MAX_CHARS);
    const huge = deltaRead(sized(5, () => 400_000), tail);
    expect(huge.turns).toHaveLength(2);
    expect(huge.offset).toBe(8);
    // a chat with fewer turns than a tail is read whole
    expect(deltaRead(chatRead(3), tail).offset).toBeUndefined();
  });

  it("paging the turns before the tail back in gives the full read's turns, deep equal", () => {
    const whole = sized(120, (i) => (i * 7919) % 60_000);
    let held = applyDelta(null, deltaRead(whole, tail))!;
    expect(held.offset).toBeGreaterThan(0);
    let pages = 0;
    while ((held.offset ?? 0) > 0) {
      const page = pageBefore(whole, held.message_ids[held.offset! / 2]!);
      // a page holds up to 600 KB (a tail 150 KB), one host turn at least
      expect(chars(page.turns) <= PAGE_MAX_CHARS || page.turns.length === 2).toBe(true);
      // cut by size, not by count: one host turn more would have been over
      if (page.offset > 0 && page.turns.length < 20) expect(chars(whole.turns.slice(page.offset - 2, page.offset + page.turns.length))).toBeGreaterThan(PAGE_MAX_CHARS);
      held = prependPage(held, page)!;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);
    expect(held.turns).toEqual(whole.turns);
    expect(held.offset).toBeUndefined();
  });

  it("a tail chat read again is a delta from its range, idle, busy, and after the window grew before it", () => {
    // as the client holds it: a first open's tail, its commands deferred
    const before = applyDelta(null, deltaRead(chatRead(30), tail))!;
    expect(before.commands).toEqual([]);
    // as the client asks: no commands digest while it holds none
    const known = (read: HostChatRead) => new URLSearchParams({ ...knownQuery(read.base!), ...(read.commands_deferred ? {} : { commands: read.commands_hash! }), tail: "1" });
    // idle, unchanged: the commands come now
    const same = deltaRead(chatRead(30), known(before));
    expect(same.delta).toEqual({ from: 60 });
    expect(same.anchor_at).toBe(40);
    expect(same.turns).toEqual([]);
    const { commands_deferred: _deferred, ...fuller } = before;
    expect(applyDelta(before, same)).toEqual({ ...fuller, commands: chatRead(30).commands });
    // a new host turn, then busy with it running
    const grown = deltaRead(chatRead(31, { busy: true, status: "working" }), known(before));
    expect(grown.turns).toEqual(chatRead(31).turns.slice(60));
    const held = applyDelta(before, grown)!;
    expect(held.turns).toEqual(chatRead(31).turns.slice(40));
    expect(held.base).toEqual({ from: 40, n: 60, hash: expect.any(String), anchor: "t20" });
    // the host loaded 4 older host turns ahead of the window: the held turns move with their anchor
    const older = chatRead(35, { message_ids: [...["o1", "o2", "o3", "o4"], ...Array.from({ length: 31 }, (_, i) => `t${i}`)] });
    older.turns = [...chatRead(4).turns, ...chatRead(31).turns];
    const moved = deltaRead(older, known(held));
    expect(moved.anchor_at).toBe(48);
    const after = applyDelta(held, moved)!;
    expect(after.offset).toBe(48);
    expect(after.turns).toEqual(older.turns.slice(48));
  });

  it("a first open's tail leaves the commands for the next read, which brings them; a read knowing anything never defers them", () => {
    const first = deltaRead(chatRead(30), tail);
    expect("commands" in first).toBe(false);
    expect(first.commands_deferred).toBe(true);
    const next = deltaRead(chatRead(30), new URLSearchParams({ ...knownQuery(first.base!), tail: "1" }));
    expect(next.delta).toEqual({ from: 60 });
    expect(next.commands).toEqual(chatRead(30).commands);
    expect(next.commands_deferred).toBeUndefined();
    // a known that no longer matches gets a tail again, with its commands
    const stale = deltaRead(chatRead(30), new URLSearchParams({ known: "40.60.AAAAAAAAAAAAAAAAAAAAAA", anchor: "t20", tail: "1" }));
    expect(stale.offset).toBe(40);
    expect(stale.commands).toEqual(chatRead(30).commands);
    // a whole read (no tail) is never without them
    expect(deltaRead(chatRead(30), new URLSearchParams()).commands).toEqual(chatRead(30).commands);
  });

  it("a page before a turn the window no longer has is refused: 409 history_changed at the route", () => {
    expect(() => pageBefore(chatRead(5), "t-gone")).toThrow(WindowMoved);
    // a pending message's id is no turn
    expect(() => pageBefore(chatRead(2, { message_ids: ["t0", "t1", "pending-1"] }), "pending-1")).toThrow(WindowMoved);
  });
});

describe("CT 208's proxy, first open, for a bridge before bundle 1105", () => {
  const servers: { stop(force?: boolean): void }[] = [];
  afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });
  const proxy = (read: () => HostChatRead, headers: Record<string, string> = {}) => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(JSON.stringify(read()), { headers: { "content-type": "application/json", ...headers } }) });
    servers.push(server);
    const manager = { endpoint: () => ({ url: `http://127.0.0.1:${server.port}`, token: "FICTIONAL-token" }), trackTerminal: () => () => {} } as unknown as MachineManager;
    return async (search: string) => {
      const response = await handleMachineRequest(new Request(`http://127.0.0.1/api/machines/pc/host-chats/chat?session=s&${search}`), manager);
      return { status: response.status, body: await response.json() as any };
    };
  };

  it("cuts the tail, pages, and answers a range's delta itself; a page past the window is 409", async () => {
    for (const headers of [{}, { [DELTA_HEADER]: "1" }] as Record<string, string>[]) {
      // bundle 1104 adds a plain base to its whole read; older bundles none
      const answer = () => "x-ovis-chat-base" in headers ? deltaRead(chatRead(30), new URLSearchParams()) : chatRead(30);
      const get = proxy(answer, headers);
      const first = (await get("tail=1")).body as HostChatRead;
      expect(first.offset).toBe(40);
      expect(first.turns).toEqual(chatRead(30).turns.slice(40));
      expect(first.commands_deferred).toBe(true);
      expect("commands" in first).toBe(false);
      const again = (await get(new URLSearchParams({ ...knownQuery(first.base!), tail: "1" }).toString())).body as HostChatRead;
      expect(again.delta).toEqual({ from: 60 });
      expect(again.turns).toEqual([]);
      const page = (await get("page_before=t20")).body;
      expect(page).toMatchObject({ page: true, offset: 20, message_ids: Array.from({ length: 10 }, (_, i) => `t${i + 10}`) });
      expect(page.turns).toEqual(chatRead(30).turns.slice(20, 40));
      const gone = await get("page_before=t-gone");
      expect({ status: gone.status, code: gone.body.error.code }).toEqual({ status: 409, code: "history_changed" });
    }
  });

  it("a 1104 bridge is asked only what it understands: a tail chat's third read is still a delta, never the whole window", async () => {
    const asked: URLSearchParams[] = [];
    // bundle 1104: plain `known` and `commands` only, a ranged known not one (a whole read, commands left out if they match)
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
      const query = new URL(request.url).searchParams;
      asked.push(query);
      const plain = /^\d+\.[A-Za-z0-9_-]{8,64}$/.test(query.get("known") ?? "");
      const old = new URLSearchParams({ ...(plain ? { known: query.get("known")! } : {}), ...(query.has("commands") ? { commands: query.get("commands")! } : {}) });
      return new Response(JSON.stringify(deltaRead(chatRead(30), old)), { headers: { "content-type": "application/json", [DELTA_HEADER]: "1" } });
    } });
    servers.push(server);
    const manager = { endpoint: () => ({ url: `http://127.0.0.1:${server.port}`, token: "FICTIONAL-token" }), trackTerminal: () => () => {} } as unknown as MachineManager;
    const get = async (query: Record<string, string>) => await (await handleMachineRequest(new Request(`http://127.0.0.1/api/machines/pc/host-chats/chat?${new URLSearchParams({ session: "s", ...query }).toString()}`), manager)).json() as HostChatRead;
    const first = await get({ tail: "1" });
    expect(first).toMatchObject({ offset: 40, commands_deferred: true });
    const second = await get({ ...knownQuery(first.base!), tail: "1" });
    expect(second).toMatchObject({ delta: { from: 60 }, turns: [] });
    expect(second.commands).toEqual(chatRead(30).commands);
    const third = await get({ ...knownQuery(second.base!), commands: second.commands_hash!, tail: "1" });
    expect(third).toMatchObject({ delta: { from: 60 }, turns: [], commands_same: true });
    // the bridge never saw the range nor the digest
    expect(asked.map((query) => [query.has("known"), query.has("anchor"), query.has("commands")])).toEqual([[false, false, false], [false, false, false], [false, false, false]]);
  });

  it("a 1105 bridge's tail goes through as it is", async () => {
    const made = deltaRead(chatRead(30), new URLSearchParams({ tail: "1" }));
    const get = proxy(() => made, { [DELTA_HEADER]: DELTA_LEVEL });
    expect((await get("tail=1")).body).toEqual(made);
  });
});

describe("a busy chat's poll moves only its running turn's new parts (ZAC-340 part 3)", () => {
  type Part = ConversationTurn["parts"][number];
  const tool = (i: number, state?: "running"): Part => ({
    kind: "tool", name: "Run in terminal", tool_id: "bash", summary: `FICTIONAL step ${i}`, input: `fictional-command --step ${i} ${"-v ".repeat(40)}`,
    // as little alike as real output, so gzip finds no more to fold than it would there
    output: state ? "" : Array.from({ length: 30 }, (_, line) => `FICTIONAL ${i}:${line} ${createHash("sha256").update(`${i}:${line}`).digest("hex")}`).join("\n"), command: `fictional-command --step ${i}`, ...(state ? { state } : { exit_code: 0, past: `Ran step ${i}` }),
  } as Part);
  /** A chat of `pairs` idle host turns, then one running: `done` tool calls done, the last one running, then streaming text. */
  const working = (done: number, words = "FICTIONAL thinking", pairs = 3): HostChatRead => {
    const parts: Part[] = [{ kind: "text", text: "FICTIONAL plan" }, ...Array.from({ length: done }, (_, i) => tool(i)), tool(done, "running"), { kind: "text", text: words }];
    return chatRead(pairs + 1, { busy: true, status: "working", turns: [...chatRead(pairs).turns, turnPair(pairs, "FICTIONAL do the work")[0]!, { role: "assistant", ts: null, parts } as ConversationTurn] });
  };
  const asked = (held: HostChatRead, extra: Record<string, string> = {}) => new URLSearchParams({ ...knownQuery(held.base!), commands: held.commands_hash!, ...extra });
  /** A whole read as a client of bundle 1109 asks it: with LIVE_ASK. */
  const whole = (read: HostChatRead) => deltaRead(read, new URLSearchParams({ live: LIVE_ASK }));
  const bytes = (read: unknown) => JSON.stringify(read).length;

  it("names the running turn's settled parts: up to the first call still running, never the streaming last part", () => {
    expect(settledParts(working(5).turns.at(-1)!.parts)).toBe(6);
    expect(settledParts([{ kind: "text", text: "a" }])).toBe(0);
    expect(settledParts([{ kind: "text", text: "a" }, { kind: "text", text: "b" }])).toBe(1);
    const base = whole(working(5)).base!;
    expect(base).toEqual({ n: 6, hash: expect.any(String), live: { turn: 1, parts: 6, hash: expect.any(String) } });
    // idle: the base holds every turn, nothing is live
    expect(whole(chatRead(4)).base!.live).toBeUndefined();
  });

  it("a poll answers the running turn from its first part the client lacks, and the merge is the full read, deep equal", () => {
    let held = applyDelta(null, whole(working(5)))!;
    // the call that ran is done, a new one runs, the text streams on
    for (let done = 6; done < 12; done++) {
      const now = working(done, `FICTIONAL thinking ${done}`);
      const answer = deltaRead(now, asked(held));
      expect(answer.delta).toEqual({ from: 6, at: 7, parts: held.base!.live!.parts });
      expect(answer.turns).toHaveLength(1);
      expect(answer.turns[0]!.parts).toEqual(now.turns[7]!.parts.slice(held.base!.live!.parts));
      held = applyDelta(held, answer)!;
      expect(held).toEqual(whole(now));
    }
  });

  it("an earlier part that changed after all (a settled call's output rewritten) resends the turn whole", () => {
    const held = applyDelta(null, whole(working(5)))!;
    const now = working(6);
    const parts = now.turns[7]!.parts;
    parts[2] = { ...parts[2]!, output: "FICTIONAL rewritten" } as Part;
    const answer = deltaRead(now, asked(held));
    expect(answer.delta).toEqual({ from: 6 });
    expect(answer.turns).toEqual(now.turns.slice(6));
    expect(applyDelta(held, answer)).toEqual(whole(now));
  });

  it("goes on when the turn ended and the next one started; a client that sends no live gets the turn whole, as before", () => {
    const held = applyDelta(null, whole(working(5)))!;
    const ended = working(6);
    const turn = ended.turns[7]!;
    turn.parts = turn.parts.map((part) => part.kind === "tool" && part.state === "running" ? tool(6) : part);
    const next = chatRead(5, { busy: true, status: "working", turns: [...ended.turns, ...turnPair(4, "FICTIONAL next")] });
    const answer = deltaRead(next, asked(held));
    expect(answer.delta).toEqual({ from: 6, at: 7, parts: 6 });
    expect(answer.turns).toHaveLength(3);
    expect(applyDelta(held, answer)).toEqual(whole(next));
    const { live: _live, ...plain } = knownQuery(held.base!);
    const old = deltaRead(next, new URLSearchParams(plain));
    expect(old.delta).toEqual({ from: 6 });
    expect(old.turns).toEqual(next.turns.slice(6));
  });

  it("a ranged (tail) base's live delta follows its anchor", () => {
    const chat = (done: number) => { const read = working(done, "FICTIONAL tail", 30); read.message_ids = Array.from({ length: 31 }, (_, i) => `t${i}`); return read; };
    const held = applyDelta(null, deltaRead(chat(5), new URLSearchParams({ tail: "1", live: LIVE_ASK })))!;
    expect(held.base).toMatchObject({ from: 42, n: 60, anchor: "t21", live: { turn: 1, parts: 6 } });
    const answer = deltaRead(chat(7), asked(held, { tail: "1" }));
    expect(answer).toMatchObject({ delta: { from: 60, at: 61, parts: 6 }, anchor_at: 42 });
    const merged = applyDelta(held, answer)!;
    expect(merged.offset).toBe(42);
    expect(merged.turns).toEqual(chat(7).turns.slice(42));
    expect(merged.base!.live).toEqual(whole(chat(7)).base!.live);
  });

  it("a live delta that does not answer the held base's live is refused (the client reads again)", () => {
    const held = applyDelta(null, whole(working(5)))!;
    const answer = deltaRead(working(6), asked(held));
    expect(applyDelta({ ...held, base: { ...held.base!, live: undefined } }, answer)).toBeNull();
    expect(applyDelta(held, { ...answer, delta: { ...answer.delta!, parts: 2 } })).toBeNull();
    expect(applyDelta({ ...held, turns: held.turns.slice(0, 7) }, answer)).toBeNull();
  });

  it("CT 208's proxy passes live on to the bridge, and answers it itself for a bridge that adds no base", async () => {
    let now = working(5);
    const seen: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => { seen.push(new URL(request.url).search); return Response.json(now); } });
    try {
      const manager = { endpoint: () => ({ url: `http://127.0.0.1:${server.port}`, token: "FICTIONAL-token" }), trackTerminal: () => () => {} } as unknown as MachineManager;
      const get = async (query: URLSearchParams) => await (await handleMachineRequest(new Request(`http://127.0.0.1/api/machines/pc/host-chats/chat?session=s&${query.toString()}`), manager)).json() as HostChatRead;
      const held = applyDelta(null, await get(new URLSearchParams({ live: LIVE_ASK })))!;
      now = working(6);
      const answer = await get(asked(held));
      expect(seen[1]).toContain("live=");
      expect(answer.delta).toEqual({ from: 6, at: 7, parts: 6 });
      expect(applyDelta(held, answer)).toEqual(whole(now));
    } finally { server.stop(true); }
  });

  it("hashes live once per poll, and not at all for a client that sends none", () => {
    const turns = working(8).turns;
    const plain = (k: number) => createHash("sha256").update(JSON.stringify([turns.slice(6, 7), turns[7]!.parts.slice(0, k)])).digest("base64url").slice(0, 22);
    const both = liveHashes(turns, 6, 1, [0, 3, 9]);
    expect([...both]).toEqual([[0, plain(0)], [3, plain(3)], [9, plain(9)]]);
    const held = applyDelta(null, whole(working(5)))!;
    takeLivePasses();
    // the client's live and the answer's own, over the same turns: one pass for both
    expect(deltaRead(working(6), asked(held)).delta).toEqual({ from: 6, at: 7, parts: 6 });
    expect(takeLivePasses()).toBe(1);
    const { live: _live, ...plainQuery } = knownQuery(held.base!);
    const old = deltaRead(working(6), new URLSearchParams(plainQuery));
    expect(old.base!.live).toBeUndefined();
    expect(takeLivePasses()).toBe(0);
  });

  it("a live delta whose answer's base has no live (the turn ended: busy, then idle) merges to the idle read", () => {
    const held = applyDelta(null, whole(working(5)))!;
    const done = working(6);
    done.busy = false;
    done.status = "idle";
    done.turns[7]!.parts = done.turns[7]!.parts.map((part) => part.kind === "tool" && part.state === "running" ? tool(6) : part);
    const answer = deltaRead(done, asked(held));
    expect(answer.delta).toEqual({ from: 6, at: 7, parts: 6 });
    expect(answer.base).toEqual({ n: 8, hash: expect.any(String) });
    const merged = applyDelta(held, answer)!;
    expect(merged).toEqual(whole(done));
    expect(merged.base!.live).toBeUndefined();
  });

  it("a live delta over a tail window that moved (anchor_at is not the held base's from) follows its anchor", () => {
    const ids = (older: number) => [...Array.from({ length: older }, (_, i) => `o${i}`), ...Array.from({ length: 31 }, (_, i) => `t${i}`)];
    const held = applyDelta(null, deltaRead({ ...working(5, "FICTIONAL tail", 30), message_ids: ids(0) }, new URLSearchParams({ tail: "1", live: LIVE_ASK })))!;
    expect(held.base).toMatchObject({ from: 42, anchor: "t21" });
    // the host loaded 4 older host turns ahead of the window
    const moved = working(7, "FICTIONAL tail", 30);
    const now = { ...moved, turns: [...chatRead(4).turns, ...moved.turns], message_ids: ids(4) };
    const answer = deltaRead(now, asked(held, { tail: "1" }));
    expect(answer).toMatchObject({ delta: { from: 68, at: 69, parts: 6 }, anchor_at: 50 });
    expect(answer.anchor_at).not.toBe(held.base!.from);
    const merged = applyDelta(held, answer)!;
    expect(merged.offset).toBe(50);
    expect(merged.turns).toEqual(now.turns.slice(50));
    expect(merged.base!.live).toEqual(answer.base!.live);
  });

  it("the prefix cache stays within its caps, and a window larger than it still finds its leading turns again", () => {
    clearPrefixCache();
    const turns = Array.from({ length: 400 }, (_, i) => turnPair(i, `FICTIONAL ${i} ${"w".repeat(8000)}`)).flat();
    const total = bytes(turns) - 2 - (turns.length - 1);
    expect(total).toBeGreaterThan(PREFIX_CACHE_CHARS);
    prefixHashes(turns, [turns.length]);
    expect(takePrefixHashed()).toBe(total);
    const size = prefixCacheSize();
    expect(size.chars).toBeLessThanOrEqual(PREFIX_CACHE_CHARS);
    expect(size.entries).toBeLessThanOrEqual(PREFIX_CACHE_ENTRIES);
    // the next poll: the cached leading turns hit, only the rest is hashed again
    expect(prefixHashes(turns, [turns.length]).get(turns.length)).toBe(createHash("sha256").update(JSON.stringify(turns)).digest("base64url").slice(0, 22));
    expect(takePrefixHashed()).toBe(total - size.chars);
    expect(prefixCacheSize()).toEqual(size);
    // many small turns: the entry cap holds
    clearPrefixCache();
    prefixHashes(chatRead(4000).turns, [8000]);
    expect(prefixCacheSize().entries).toBe(PREFIX_CACHE_ENTRIES);
  });

  it("re-hashes only what changed: a poll of a busy chat does not hash its unchanged known prefix again", () => {
    clearPrefixCache();
    const turns = working(40, "FICTIONAL", 30).turns;
    const plain = (n: number) => createHash("sha256").update(JSON.stringify(turns.slice(0, n))).digest("base64url").slice(0, 22);
    expect(prefixHashes(turns, [60, 62]).get(60)).toBe(plain(60));
    expect(takePrefixHashed()).toBe(bytes(turns) - 2 - 61);
    expect(prefixHashes(turns, [60, 62]).get(62)).toBe(plain(62));
    expect(takePrefixHashed()).toBe(0);
    // a changed turn is never served from the cache: it and the turns after it are hashed again
    turns[10] = { ...turns[10]!, parts: [{ kind: "text", text: "FICTIONAL changed" }] };
    expect(prefixHashes(turns, [60, 62]).get(62)).toBe(plain(62));
    expect(takePrefixHashed()).toBe(bytes(turns.slice(10)) - 2 - (turns.length - 10 - 1));
  });

  it("measures the bytes a busy chat's poll moves, with many tool calls (printed: before / after)", () => {
    const rows: string[] = ["| tool calls in the running turn | poll before (whole turn) | poll after (live) | gzip before | gzip after |", "|---:|---:|---:|---:|---:|"];
    const gzip = (read: unknown) => Bun.gzipSync(JSON.stringify(read)).length;
    for (const done of [10, 50, 150]) {
      const held = applyDelta(null, whole(working(done)))!;
      const now = working(done + 1, "FICTIONAL thinking on");
      const { live: _live, ...plain } = knownQuery(held.base!);
      const old = deltaRead(now, new URLSearchParams({ ...plain, commands: held.commands_hash! }));
      const live = deltaRead(now, asked(held));
      const [before, after] = [bytes(old), bytes(live)];
      rows.push(`| ${done + 2} | ${before} B | ${after} B | ${gzip(old)} B | ${gzip(live)} B |`);
      // what is left is the read's other fields, the same however long the turn grew
      expect(after * 5).toBeLessThan(before);
    }
    console.log(rows.join("\n"));
  });
});

describe("every read carries a long turn's hidden bulk as a preview, and its digests are over what it sends (ZAC-340 part 4)", () => {
  type Part = ConversationTurn["parts"][number];
  /** Text as little alike as real output and reasoning, so gzip finds no more to fold than it would there. */
  const noise = (seed: string, chars: number, words = false): string => {
    const lines: string[] = [];
    let size = 0;
    for (let line = 0; size < chars; line++) {
      const hex = createHash("sha256").update(`${seed}:${line}`).digest("hex");
      const text = words ? `FICTIONAL the agent weighs option ${hex.slice(0, 6)} against ${hex.slice(6, 12)}, then checks ${hex.slice(12, 20)}.` : `src/fictional/${hex.slice(0, 6)}.ts:${line}: const v${hex.slice(6, 10)} = read("${hex.slice(10, 30)}");`;
      lines.push(text);
      size += text.length + 1;
    }
    return lines.join("\n").slice(0, chars);
  };
  /** A call shaped as the host's: error, input, intention, kind, name, output, past, summary, tool_id. */
  const call = (i: number, output = 3040, input?: string, state?: "running"): Part => ({
    kind: "tool", name: "Run in terminal", tool_id: "bash", summary: `FICTIONAL step ${i}`,
    input: input ?? JSON.stringify({ command: `fictional-command --step ${i}`, description: noise(`d${i}`, 200, true) }),
    output: state ? "" : noise(`o${i}`, output), error: false, intention: `FICTIONAL checking step ${i}`,
    ...(state ? { state } : { past: `Ran step ${i}` }),
  } as Part);
  const thought = (i: number, chars = 1490): Part => ({ kind: "thinking", text: noise(`r${i}`, chars, true) });
  /** A chat of `pairs` idle host turns, then one whose answer is `parts`; busy while its last call runs. */
  const chatOf = (parts: Part[], busy: boolean, pairs = 3): HostChatRead =>
    chatRead(pairs + 1, { busy, status: busy ? "working" : "idle", turns: [...chatRead(pairs).turns, turnPair(pairs, "FICTIONAL do the work")[0]!, { role: "assistant", ts: null, parts } as ConversationTurn] });
  /** A running turn: reasoning before each call, `done` calls done, one running, then streaming text. */
  const running = (done: number): HostChatRead => chatOf([
    ...Array.from({ length: done }, (_, i) => [thought(i), call(i)]).flat(), call(done, 0, undefined, "running"), { kind: "text", text: `FICTIONAL thinking ${done}` },
  ], true);
  /** What the bridge sends: its read cut, then answered (routes.ts readChat, newestRead). */
  const sent = (read: HostChatRead, query = new URLSearchParams({ live: LIVE_ASK })) => deltaRead(cutRead(read), query);
  const asked = (held: HostChatRead, extra: Record<string, string> = {}) => new URLSearchParams({ ...knownQuery(held.base!), commands: held.commands_hash!, ...extra });
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);

  it("cuts a call's output and input, and reasoning, past CUT_OVER only, with their lengths and a ref by host turn and index", () => {
    const big = JSON.stringify({ filePath: "/tmp/fictional/x.ts", content: noise("c", 41_000) });
    const read = cutRead(chatOf([thought(0), thought(1, 900), call(0), call(1, 800), call(2, 800, big), { kind: "text", text: noise("t", 5000, true) }], false));
    const parts = read.turns.at(-1)!.parts;
    expect(parts[0]).toMatchObject({ text_cut: 1490, part_ref: "t3:0" });
    expect((parts[0] as { text: string }).text).toHaveLength(PREVIEW_CHARS + 1);
    expect(parts[1]).toEqual(thought(1, 900));
    expect(parts[2]).toMatchObject({ output_cut: 3040, part_ref: "t3:2" });
    expect(parts[2]).not.toHaveProperty("input_cut");
    expect(parts[3]).toEqual(call(1, 800));
    expect(parts[4]).toMatchObject({ input_cut: big.length, part_ref: "t3:4" });
    expect(JSON.parse((parts[4] as { input: string }).input).filePath).toBe("/tmp/fictional/x.ts");
    // an answer's words are never cut, nor a user's turn
    expect(parts[5]).toEqual({ kind: "text", text: noise("t", 5000, true) });
    expect(read.turns.slice(0, -1)).toEqual(chatOf([], false).turns.slice(0, -1));
  });

  it("a read's base and live digests are over the cut turns it sends", () => {
    const answer = sent(running(6));
    expect(answer.turns).toEqual(cutRead(running(6)).turns);
    expect(answer.base!.hash).toBe(sha(answer.turns.slice(0, answer.base!.n)));
    const live = answer.base!.live!;
    expect(live.hash).toBe(sha([answer.turns.slice(answer.base!.n, answer.base!.n + live.turn), answer.turns[answer.base!.n + live.turn]!.parts.slice(0, live.parts)]));
  });

  it("delta and live delta merges, cut, are the full cut read, deep equal: poll by poll, through the end of the turn, and from a tail", () => {
    let held = applyDelta(null, sent(running(4)))!;
    for (let done = 5; done < 12; done++) {
      const answer = sent(running(done), asked(held));
      expect(answer.delta).toEqual({ from: 6, at: 7, parts: held.base!.live!.parts });
      held = applyDelta(held, answer)!;
      expect(held).toEqual(sent(running(done)));
    }
    // the turn ends, idle: a live delta to the idle read; then a new host turn, a prefix delta
    const ended = chatOf(running(12).turns.at(-1)!.parts.map((part) => part.kind === "tool" && part.state === "running" ? call(12) : part), false);
    held = applyDelta(held, sent(ended, asked(held)))!;
    expect(held).toEqual(sent(ended));
    const next = chatRead(5, { turns: [...ended.turns, ...turnPair(4, "FICTIONAL next")] });
    const answer = sent(next, asked(held));
    expect(answer.delta).toEqual({ from: 8 });
    expect(applyDelta(held, answer)).toEqual(sent(next));
    // a tail of a long chat, then its delta
    const long = (done: number) => { const read = running(done); const pairs = 30; return { ...read, turns: [...chatRead(pairs).turns, ...read.turns.slice(-2)], message_ids: Array.from({ length: pairs + 1 }, (_, i) => `t${i}`) }; };
    let tail = applyDelta(null, sent(long(5), new URLSearchParams({ tail: "1", live: LIVE_ASK })))!;
    expect(tail.offset).toBeGreaterThan(0);
    const step = sent(long(7), asked(tail, { tail: "1" }));
    expect(step.delta).toMatchObject({ at: 61 });
    tail = applyDelta(tail, step)!;
    expect(tail.turns).toEqual(cutRead(long(7)).turns.slice(tail.offset));
  });

  it("a held uncut read (a bridge before bundle 1110) is never joined to cut parts: a prefix or live that held them does not match", () => {
    // the running turn held uncut: its live does not match, the turn comes again, cut
    const held = applyDelta(null, deltaRead(running(5), new URLSearchParams({ live: LIVE_ASK })))!;
    const answer = sent(running(6), asked(held));
    expect(answer.delta).toEqual({ from: 6 });
    expect(applyDelta(held, answer)).toEqual(sent(running(6)));
    // an ended long turn held uncut in the prefix: no delta, the whole read
    const ended = chatOf(running(6).turns.at(-1)!.parts.slice(0, -2), false);
    const idle = applyDelta(null, deltaRead(ended, new URLSearchParams({ live: LIVE_ASK })))!;
    const again = sent(ended, asked(idle));
    expect(again.delta).toBeUndefined();
    expect(applyDelta(idle, again)).toEqual(sent(ended));
  });

  it("measures a long turn shaped as the measured one: 104 calls, 69 reasoning parts, 1 answer (printed: before / after)", () => {
    // 2026-12-10's astrolabe turn: 104 calls 409 KB (the largest 41 KB), 69 reasoning parts 103 KB, 518 KB raw
    const big = JSON.stringify({ filePath: "/tmp/fictional/big.ts", content: noise("big", 40_400) });
    const parts: Part[] = [
      ...Array.from({ length: 69 }, (_, i) => [thought(i), call(i)]).flat(),
      ...Array.from({ length: 34 }, (_, i) => call(69 + i)), call(103, 400, big),
      { kind: "text", text: noise("answer", 1200, true) },
    ];
    const read = chatOf(parts, false, 0);
    const turn = read.turns.at(-1)!;
    expect([turn.parts.filter((part) => part.kind === "tool").length, turn.parts.filter((part) => part.kind === "thinking").length]).toEqual([104, 69]);
    const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
    const gzip = (value: unknown) => Bun.gzipSync(JSON.stringify(value)).length;
    const size = (value: unknown) => JSON.stringify(value).length;
    const tools = (value: ConversationTurn) => value.parts.filter((part) => part.kind === "tool");
    const thoughts = (value: ConversationTurn) => value.parts.filter((part) => part.kind === "thinking");
    const before = deltaRead(read, new URLSearchParams({ tail: "1" }));
    const after = sent(read, new URLSearchParams({ tail: "1" }));
    const cutTurn = after.turns.at(-1)!;
    const rows = [
      "| what | raw before | raw after | gzip before | gzip after |", "|---|---:|---:|---:|---:|",
      `| 104 tool parts | ${kb(size(tools(turn)))} | ${kb(size(tools(cutTurn)))} | ${kb(gzip(tools(turn)))} | ${kb(gzip(tools(cutTurn)))} |`,
      `| 69 thinking parts | ${kb(size(thoughts(turn)))} | ${kb(size(thoughts(cutTurn)))} | ${kb(gzip(thoughts(turn)))} | ${kb(gzip(thoughts(cutTurn)))} |`,
      `| the turn | ${kb(size(turn))} | ${kb(size(cutTurn))} | ${kb(gzip(turn))} | ${kb(gzip(cutTurn))} |`,
      `| first open (tail read) | ${kb(size(before))} | ${kb(size(after))} | ${kb(gzip(before))} | ${kb(gzip(after))} |`,
      `| one part opened (chat/part, the 41 KB call) | | ${kb(size({ part: call(103, 400, big) }))} | | ${kb(gzip({ part: call(103, 400, big) }))} |`,
    ];
    console.log(rows.join("\n"));
    expect(size(turn)).toBeGreaterThan(500 * 1024);
    expect(gzip(after) * 4).toBeLessThan(gzip(before));
  });
});
