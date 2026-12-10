import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HostTodo } from "../../shared/host-chats.ts";
import { cliSessionOf, forgetSessionTodos, peerChatSdkOf, readSessionTodos, sdkSessionOf, todosSince, type StoredTodo } from "./todos.ts";

const UUID = "1da5c4f1-451b-4845-953f-52a960f82afa";
const SCHEMA = `CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
  status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'done', 'blocked')),
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))`;

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "todos-")); forgetSessionTodos(); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function store(uuid: string, sql: string[]): string {
  const dir = join(home, "session-state", uuid);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "session.db");
  const db = new Database(path);
  for (const statement of sql) db.run(statement);
  db.close();
  return path;
}

const CHAT = "591b2f3f-e34c-4671-a7b8-e46c47c0b43b";

/** VS Code's own store for a chat: session_metadata naming the SDK session it runs on */
function vscodeStore(dir: string, chat: string, value: string): void {
  mkdirSync(join(dir, chat), { recursive: true });
  const db = new Database(join(dir, chat, "session.db"));
  db.run("CREATE TABLE session_metadata (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
  db.run("INSERT INTO session_metadata (key, value) VALUES ('defaultChatProviderData', ?)", [value]);
  db.close();
}

describe("readSessionTodos", () => {
  test("reads todos in the order they were written", () => {
    store(UUID, [SCHEMA,
      "INSERT INTO todos (id, title, status) VALUES ('b-plan', 'Plan', 'done')",
      "INSERT INTO todos (id, title, status) VALUES ('a-build', 'Build', 'in_progress')",
      "INSERT INTO todos (id, title) VALUES ('c-ship', 'Ship')"]);
    const expected: HostTodo[] = [
      { id: "b-plan", title: "Plan", status: "done" },
      { id: "a-build", title: "Build", status: "in_progress" },
      { id: "c-ship", title: "Ship", status: "pending" },
    ];
    const bare = (todos: StoredTodo[] | null) => todos?.map(({ created: _created, ...todo }) => todo) ?? null;
    expect(bare(readSessionTodos(`copilotcli:/${UUID}`, home))).toEqual(expected);
    expect(bare(readSessionTodos(`ahp-session:/${UUID}`, home))).toEqual(expected);
  });

  test("is null without a folder, a database or a todos table", () => {
    expect(readSessionTodos(`copilotcli:/${UUID}`, home)).toBeNull();
    store(UUID, ["CREATE TABLE other (x)"]);
    expect(readSessionTodos(`copilotcli:/${UUID}`, home)).toBeNull();
  });

  test("refuses a session id that is not a uuid", () => {
    store(UUID, [SCHEMA, "INSERT INTO todos (id, title) VALUES ('x', 'X')"]);
    expect(readSessionTodos(`copilotcli:/../session-state/${UUID}`, home)).toBeNull();
    expect(readSessionTodos("copilotcli:/", home)).toBeNull();
  });

  test("keeps the last good list when the store can't be read", () => {
    const path = store(UUID, [SCHEMA, "INSERT INTO todos (id, title) VALUES ('x', 'X')"]);
    expect(readSessionTodos(`copilotcli:/${UUID}`, home)).toMatchObject([{ id: "x", title: "X", status: "pending" }]);
    writeFileSync(path, "not a database at all, just bytes ".repeat(200));
    expect(readSessionTodos(`copilotcli:/${UUID}`, home)).toMatchObject([{ id: "x", title: "X", status: "pending" }]);
  });

  test("reads again once the store changed", () => {
    store(UUID, [SCHEMA, "INSERT INTO todos (id, title) VALUES ('x', 'X')"]);
    expect(readSessionTodos(`copilotcli:/${UUID}`, home)?.[0]?.status).toBe("pending");
    const db = new Database(join(home, "session-state", UUID, "session.db"));
    db.run("UPDATE todos SET status = 'done'");
    db.close();
    expect(readSessionTodos(`copilotcli:/${UUID}`, home)?.[0]?.status).toBe("done");
  });

  test("finds a VS Code chat's todos through the SDK session its own store names (live, 2026-10-24)", () => {
    store(UUID, [SCHEMA, "INSERT INTO todos (id, title, status) VALUES ('t1', 'FICTIONAL plan', 'in_progress')"]);
    const agentDirs = [join(home, "absent"), join(home, "agentSessionData")];
    expect(readSessionTodos(`ahp-session:/${CHAT}`, home, agentDirs)).toBeNull();
    vscodeStore(agentDirs[1]!, CHAT, JSON.stringify({ sdkSessionId: UUID, model: { id: "fictional" } }));
    expect(readSessionTodos(`ahp-session:/${CHAT}`, home, agentDirs)).toMatchObject([{ id: "t1", title: "FICTIONAL plan", status: "in_progress" }]);
    expect(readSessionTodos(`ahp-chat:/${CHAT}`, home, agentDirs)).toMatchObject([{ id: "t1", title: "FICTIONAL plan", status: "in_progress" }]);
  });

  test("finds a session's other chat's todos through its parent's peerChats (ZAC-366)", () => {
    const PEER = "4b1d2c3e-5f60-4718-892a-0b1c2d3e4f50";
    store(UUID, [SCHEMA, "INSERT INTO todos (id, title) VALUES ('h1', 'FICTIONAL handoff step')"]);
    const agentDirs = [join(home, "agentSessionData")];
    mkdirSync(join(agentDirs[0]!, CHAT), { recursive: true });
    const db = new Database(join(agentDirs[0]!, CHAT, "session.db"));
    db.run("CREATE TABLE session_metadata (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
    db.run("INSERT INTO session_metadata (key, value) VALUES ('peerChats', ?)", [JSON.stringify([{ uri: `ahp-chat:/${PEER}`, providerData: JSON.stringify({ sdkSessionId: UUID }), origin: { kind: "user" } }])]);
    db.close();
    expect(readSessionTodos(`ahp-chat:/${PEER}`, home, agentDirs)).toMatchObject([{ id: "h1", title: "FICTIONAL handoff step", status: "pending" }]);
    expect(readSessionTodos(`ahp-chat://${PEER}/${Buffer.from(`copilotcli:/${CHAT}`).toString("base64url")}`, home, agentDirs)).toMatchObject([{ id: "h1" }]);
  });

  test("a VS Code store that names no uuid, or isn't JSON, leads nowhere", () => {
    const agentDirs = [join(home, "agentSessionData")];
    // a store outside session-state, which a name that isn't a uuid could reach
    mkdirSync(join(home, "outside"), { recursive: true });
    const outside = new Database(join(home, "outside", "session.db"));
    outside.run(SCHEMA); outside.run("INSERT INTO todos (id, title) VALUES ('x', 'FICTIONAL elsewhere')"); outside.close();
    vscodeStore(agentDirs[0]!, CHAT, JSON.stringify({ sdkSessionId: "../outside" }));
    expect(readSessionTodos(`ahp-session:/${CHAT}`, home, agentDirs)).toBeNull();
    forgetSessionTodos();
    rmSync(join(agentDirs[0]!, CHAT), { recursive: true });
    vscodeStore(agentDirs[0]!, CHAT, "not json");
    expect(readSessionTodos(`ahp-session:/${CHAT}`, home, agentDirs)).toBeNull();
  });
});

describe("cliSessionOf", () => {
  const SDK = "7c0b5a1e-2d3f-4a5b-8c6d-9e0f1a2b3c4d";
  const PEER = "4b1d2c3e-5f60-4718-892a-0b1c2d3e4f50";
  /** the parent session's VS Code store listing its other chats (`peerChats`) and the SDK session each runs on */
  function parentStore(dir: string, session: string, uri: string, sdk: string): void {
    mkdirSync(join(dir, session), { recursive: true });
    const db = new Database(join(dir, session, "session.db"));
    db.run("CREATE TABLE session_metadata (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
    db.run("INSERT INTO session_metadata (key, value) VALUES ('peerChats', ?)", [JSON.stringify([{ uri, providerData: JSON.stringify({ sdkSessionId: sdk }), origin: { kind: "fork" } }])]);
    db.close();
  }

  test("a CLI chat's own uuid, a VS Code chat's sdkSessionId", () => {
    const agentDirs = [join(home, "agentSessionData")];
    expect(cliSessionOf(`copilotcli:/${UUID}`, home, agentDirs)).toBeNull();
    mkdirSync(join(home, "session-state", UUID), { recursive: true });
    writeFileSync(join(home, "session-state", UUID, "events.jsonl"), "{}\n");
    expect(cliSessionOf(`copilotcli:/${UUID}`, home, agentDirs)).toBe(UUID);
    vscodeStore(agentDirs[0]!, CHAT, JSON.stringify({ sdkSessionId: SDK }));
    expect(cliSessionOf(`ahp-session:/${CHAT}`, home, agentDirs)).toBe(SDK);
  });

  test("a peer chat (ahp-chat://<id>/<b64 parent>) or a fork (ahp-chat:/<uuid>) through its parent's store", () => {
    const agentDirs = [join(home, "agentSessionData")];
    const nested = `ahp-chat://${PEER}/${Buffer.from(`copilotcli:/${CHAT}`).toString("base64url")}`;
    expect(cliSessionOf(nested, home, agentDirs)).toBeNull();
    parentStore(agentDirs[0]!, CHAT, nested, SDK);
    expect(cliSessionOf(nested, home, agentDirs)).toBe(SDK);
    forgetSessionTodos();
    rmSync(join(agentDirs[0]!, CHAT), { recursive: true });
    parentStore(agentDirs[0]!, CHAT, `ahp-chat:/${PEER}`, SDK);
    expect(cliSessionOf(`ahp-chat:/${PEER}`, home, agentDirs, `copilotcli:/${CHAT}`)).toBe(SDK);
    // a session's default chat names no chat of its own: the session's id is what resolves it
    expect(cliSessionOf(`ahp-chat://default/${Buffer.from(`copilotcli:/${CHAT}`).toString("base64url")}`, home, agentDirs)).toBeNull();
  });

  /**
   * VS Code keeps its store in WAL mode: a new row lands in session.db-wal and session.db's mtime
   * holds until a checkpoint. Live, ZAC-326 (2026-11-13): a peer chat looked up before VS Code wrote
   * its peerChats entry kept the miss, and every agent-ask for it answered 404 no_chat.
   */
  function walStore(dir: string, session: string): { path: string; writer: Database } {
    mkdirSync(join(dir, session), { recursive: true });
    const path = join(dir, session, "session.db");
    const setup = new Database(path);
    setup.run("PRAGMA journal_mode = WAL");
    setup.run("CREATE TABLE session_metadata (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
    setup.close();
    // VS Code's own connection, held open and never checkpointing: what it writes stays in the WAL
    const writer = new Database(path);
    writer.run("PRAGMA wal_autocheckpoint = 0");
    return { path, writer };
  }

  test("a peer chat VS Code writes to the WAL after a lookup missed it", () => {
    const agentDirs = [join(home, "agentSessionData")];
    const { path, writer } = walStore(agentDirs[0]!, CHAT);
    try {
      expect(peerChatSdkOf(`ahp-chat:/${PEER}`, agentDirs, `copilotcli:/${CHAT}`)).toBeNull();
      const before = statSync(path).mtimeMs;
      writer.run("INSERT INTO session_metadata (key, value) VALUES ('peerChats', ?)", [JSON.stringify([{ uri: `ahp-chat:/${PEER}`, providerData: JSON.stringify({ sdkSessionId: SDK }), origin: { kind: "user" } }])]);
      expect(statSync(path).mtimeMs).toBe(before);
      expect(existsSync(`${path}-wal`)).toBe(true);
      expect(peerChatSdkOf(`ahp-chat:/${PEER}`, agentDirs, `copilotcli:/${CHAT}`)).toBe(SDK);
    } finally { writer.close(); }
  });

  test("a miss is kept 5 s at most, even under a stamp that did not move", () => {
    const agentDirs = [join(home, "agentSessionData")];
    const { path, writer } = walStore(agentDirs[0]!, CHAT);
    const pin = new Date("2026-01-01T00:00:00Z");
    const pinStamp = () => { utimesSync(path, pin, pin); utimesSync(`${path}-wal`, pin, pin); };
    try {
      writer.run("INSERT INTO session_metadata (key, value) VALUES ('peerChats', '[]')");
      pinStamp();
      const size = statSync(`${path}-wal`).size;
      expect(peerChatSdkOf(`ahp-chat:/${PEER}`, agentDirs, `copilotcli:/${CHAT}`, 1_000)).toBeNull();
      // a checkpoint, then the WAL rewritten from its start: same size, and (a coarse clock) same mtimes
      writer.run("PRAGMA wal_checkpoint(PASSIVE)");
      writer.run("UPDATE session_metadata SET value = ? WHERE key = 'peerChats'", [JSON.stringify([{ uri: `ahp-chat:/${PEER}`, providerData: JSON.stringify({ sdkSessionId: SDK }) }])]);
      pinStamp();
      expect(statSync(`${path}-wal`).size).toBe(size);
      expect(peerChatSdkOf(`ahp-chat:/${PEER}`, agentDirs, `copilotcli:/${CHAT}`, 3_000)).toBeNull();
      expect(peerChatSdkOf(`ahp-chat:/${PEER}`, agentDirs, `copilotcli:/${CHAT}`, 6_001)).toBe(SDK);
    } finally { writer.close(); }
  });

  test("a chat's sdkSessionId VS Code writes to the WAL after a lookup missed it", () => {
    const agentDirs = [join(home, "agentSessionData")];
    const { path, writer } = walStore(agentDirs[0]!, CHAT);
    try {
      expect(sdkSessionOf(CHAT, agentDirs)).toBeNull();
      const before = statSync(path).mtimeMs;
      writer.run("INSERT INTO session_metadata (key, value) VALUES ('defaultChatProviderData', ?)", [JSON.stringify({ sdkSessionId: SDK })]);
      expect(statSync(path).mtimeMs).toBe(before);
      expect(sdkSessionOf(CHAT, agentDirs)).toBe(SDK);
    } finally { writer.close(); }
  });
});

describe("todosSince (VS Code clears the list at each request)", () => {
  test("reads created_at as the UTC time SQLite wrote", () => {
    store(UUID, [SCHEMA, "INSERT INTO todos (id, title, created_at) VALUES ('x', 'X', '2026-10-25 18:14:04')"]);
    expect(readSessionTodos(`copilotcli:/${UUID}`, home)?.[0]?.created).toBe(Date.parse("2026-10-25T18:14:04Z"));
  });

  const at = (iso: string) => Date.parse(iso);
  const todo = (id: string, status: HostTodo["status"], created: number | null): StoredTodo => ({ id, title: id.toUpperCase(), status, created });
  const list = [
    todo("old-done", "done", at("2026-10-25T10:00:00Z")),
    todo("old-open", "pending", at("2026-10-25T10:00:00Z")),
    todo("old-going", "in_progress", at("2026-10-25T10:00:00Z")),
    todo("new-done", "done", at("2026-10-25T12:00:01Z")),
    todo("new-open", "pending", at("2026-10-25T12:00:05Z")),
  ];

  test("the newest message's todos, and older plans still open, whole; a plan all done before it goes", () => {
    expect(todosSince(list, at("2026-10-25T12:00:00Z"), false).map((row) => row.id)).toEqual(["old-done", "old-open", "old-going", "new-done", "new-open"]);
    const finished = [todo("a1", "done", at("2026-10-25T09:00:00Z")), todo("a2", "done", at("2026-10-25T09:00:00Z")), ...list];
    expect(todosSince(finished, at("2026-10-25T12:00:00Z"), false).map((row) => row.id)).not.toContain("a1");
  });

  test("a plan written in one go stays together: T1-T3 checked beside T4 still going (owner, ZAC-233)", () => {
    const plan = at("2026-10-25T10:00:00Z");
    const rows = ["t1", "t2", "t3", "t4", "t5"].map((id, i) => todo(id, i < 3 ? "done" : i === 3 ? "in_progress" : "pending", plan));
    expect(todosSince(rows, at("2026-10-25T12:00:00Z"), false).map((row) => row.id)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  });

  test("the whole list without a turn to cut at, as before", () => {
    expect(todosSince(list, null, false).map((row) => row.id)).toEqual(list.map((row) => row.id));
  });

  test("a stopped turn's list is cleared, as VS Code clears it on cancel", () => {
    expect(todosSince(list, at("2026-10-25T12:00:00Z"), true)).toEqual([]);
  });

  test("a row without a time is kept (an older store), and the stored time never leaves the server", () => {
    const kept = todosSince([todo("unknown", "done", null)], at("2026-10-25T12:00:00Z"), false);
    expect(kept).toEqual([{ id: "unknown", title: "UNKNOWN", status: "done" }]);
  });

  test("seconds: a todo written in the turn's own second counts as the turn's", () => {
    expect(todosSince([todo("same", "done", at("2026-10-25T12:00:00Z"))], at("2026-10-25T12:00:00.700Z"), false).map((row) => row.id)).toEqual(["same"]);
  });
});
