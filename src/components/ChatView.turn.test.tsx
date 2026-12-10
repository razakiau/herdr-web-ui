import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ConversationTurn } from "../../shared/protocol.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { changesLine, ChatSourceContext, groupStartsOpen, Turn, standaloneRuns } from "./ChatView.tsx";
import type { ChatSource } from "../lib/chatSource.ts";
import { forgetWholeParts, loadWholePart } from "../lib/wholePart.ts";
import { ChatRowMemoryContext } from "../lib/chatRowState.tsx";
import { readFrom } from "../../server/agent-host/chats.ts";
import { nextTurnText } from "../../server/goals/runner.ts";

const user = (text: string): ConversationTurn => ({ role: "user", ts: null, parts: [{ kind: "text", text }] } as ConversationTurn);
const render = (paneId: string, turn: ConversationTurn): string => {
  const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
  Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
  try {
    return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(Turn, { paneId, turn, live: false, waiting: false, showThinking: false }) }));
  } finally {
    if (saved) Object.defineProperty(navigator, "languages", saved);
    else Reflect.deleteProperty(navigator, "languages");
  }
};

describe("a user turn's images", () => {
  it("a host chat's turn (no pane) reads no file for an @image mention", () => {
    const html = render("", user("FICTIONAL look at @shots/x.png please"));
    expect(html).toContain("FICTIONAL look at");
    expect(html).not.toContain("fs/file");
    expect(html).not.toContain("<img");
  });

  it("a pane's turn shows the mentioned image through its pane", () => {
    const html = render("p-1", user("FICTIONAL look at @shots/x.png please"));
    expect(html).toContain("fs/file");
  });
});

describe("a notice in a turn", () => {
  const agent = (parts: ConversationTurn["parts"]): ConversationTurn => ({ role: "assistant", ts: null, parts });

  it("a host chat's error notice inside an assistant turn is an error row beside the answer, not the whole turn", () => {
    const html = render("", agent([{ kind: "text", text: "FICTIONAL answer" }, { kind: "notice", text: "FICTIONAL boom", source: "error" }]));
    expect(html).toContain("FICTIONAL answer");
    expect(html).toContain("chat-notice-error");
    expect(html).toContain("FICTIONAL boom");
    // the answer comes first, the error row after it, where the host put it
    expect(html.indexOf("FICTIONAL answer")).toBeLessThan(html.indexOf("FICTIONAL boom"));
    expect(html).toContain("chat-turn-agent");
  });

  it("a system notification between tool work and the answer keeps the work block and the answer", () => {
    const html = render("", agent([
      { kind: "tool", name: "Run in terminal", summary: "FICTIONAL ls", input: "ls", output: "a.txt" },
      { kind: "notice", text: "FICTIONAL subagent done", source: "system" },
      { kind: "text", text: "FICTIONAL two files" },
    ]));
    expect(html).toContain("work-block");
    expect(html).toContain("FICTIONAL subagent done");
    expect(html).toContain("FICTIONAL two files");
    expect(html).not.toContain("chat-notice-error");
  });

  it("a user-seat turn that is only a notice is still the quiet divider", () => {
    const html = render("p-1", { role: "user", ts: null, parts: [{ kind: "notice", text: "FICTIONAL job finished", source: "async-result" }] });
    expect(html).toContain("chat-notice");
    expect(html).toContain("Background result delivered");
    expect(html).not.toContain("chat-turn-user");
    expect(html).not.toContain("chat-turn-agent");
  });
});

describe("a goal's check in a chat", () => {
  it("the runner's check message is the judge's row, not the user's bubble", () => {
    const html = render("", user(nextTurnText({ check: 2, reason: "FICTIONAL verify was not run", doneWhen: "FICTIONAL verify passes", spentUsd: 1.5, capUsd: 10 })));
    expect(html).toContain("Judge · not met:");
    expect(html).toContain("FICTIONAL verify was not run");
    expect(html).toContain("chat-turn-agent");
    expect(html).not.toContain("chat-bubble");
  });
});

describe("a turn's style", () => {
  const settled = (parts: ConversationTurn["parts"]): ConversationTurn => ({ role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts } as ConversationTurn);
  const styled = (turn: ConversationTurn, style?: "vscode" | "classic"): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(Turn, { paneId: "p-1", turn, live: false, waiting: false, showThinking: false, ...(style ? { style } : {}) }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };
  const work = settled([
    { kind: "tool", name: "Edit", summary: "src/x.ts", input: JSON.stringify({ file_path: "src/x.ts", old_string: "a", new_string: "b" }), output: "", edits: [{ path: "src/x.ts", added: 28, removed: 3 }] },
    { kind: "tool", name: "Read", summary: "docs/y.md", input: JSON.stringify({ file_path: "docs/y.md" }), output: "" },
    { kind: "tool", name: "Read", summary: "docs/z.md", input: JSON.stringify({ file_path: "docs/z.md" }), output: "" },
    { kind: "text", text: "FICTIONAL done" },
  ]);

  it("classic is today's header, with or without the prop", () => {
    const html = styled(work, "classic");
    expect(html).toContain('<span class="work-block-title">Worked for 7s</span><span class="work-block-summary">· 1 edit · 2 file reads</span>');
    expect(styled(work)).toBe(html);
    expect(html).not.toContain("Edited x.ts");
  });

  it("vscode sums the work up in VS Code's sentence, its edits and time on the right", () => {
    const html = styled(work, "vscode");
    expect(html).toContain("Edited");
    expect(html).toContain("x.ts, read 2 files");
    expect(html).toContain("work-title-detail");
    expect(html).toContain("+28");
    expect(html).toContain("−3");
    expect(html).not.toContain("1 edit · 2 file reads");
    // the time is the answer's, once, in its footer: never on a group's head (ZAC-228)
    expect(html).not.toContain("work-block-time");
    expect(html.match(/Worked for 7s/g)?.length).toBe(1);
    expect(html.indexOf("Worked for 7s")).toBeGreaterThan(html.indexOf("chat-agent-meta"));
  });

  it("vscode shows a tool's pictures under the block, outside the fold", () => {
    const html = styled(settled([
      { kind: "tool", name: "view", tool_id: "view", summary: "shot.png", input: JSON.stringify({ path: "/r/shot.png" }), output: "", images: [{ media_type: "image/png", ref: "c1:0" }] },
      { kind: "text", text: "FICTIONAL seen" },
    ]), "vscode");
    expect(html).toContain("is-folded");
    expect(html).toContain("work-images");
    expect(html).toContain("c1%3A0");
    // classic keeps them in the opened row: folded, none drawn
    expect(styled(settled([
      { kind: "tool", name: "view", summary: "shot.png", input: "{}", output: "", images: [{ media_type: "image/png", ref: "c1:0" }] },
      { kind: "text", text: "FICTIONAL seen" },
    ]), "classic")).not.toContain("c1%3A0");
  });

  it("vscode keeps a question and a subagent where they came in the turn, between the tool groups", () => {
    const html = styled(settled([
      { kind: "tool", name: "Run in terminal", tool_id: "bash", summary: "Running", input: "make one", output: "", command: "make one", exit_code: 0 },
      { kind: "question", text: "FICTIONAL which config?", options: ["a", "b"], chosen: ["a"], custom: null, skipped: false },
      { kind: "tool", name: "Run in terminal", tool_id: "bash", summary: "Running", input: "make two", output: "", command: "make two", exit_code: 0 },
      { kind: "subagent", id: "s-1", agent: "explore", description: "FICTIONAL look around", model: null, started: null, ended: null, status: "done" },
      { kind: "tool", name: "Run in terminal", tool_id: "bash", summary: "Running", input: "make three", output: "", command: "make three", exit_code: 0 },
      { kind: "text", text: "FICTIONAL done" },
    ] as ConversationTurn["parts"]), "vscode");
    // each run of calls between them is its own group: three groups of one, the rows between them
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toMatch(/Ran 1 command .*FICTIONAL which config\? .*Ran 1 command .*FICTIONAL look around .*Ran 1 command .*FICTIONAL done/);
  });

  it("vscode draws a host's system notification where it came, as VS Code's check row with its Markdown", () => {
    const html = styled(settled([
      { kind: "tool", name: "Run in terminal", tool_id: "bash", summary: "Running", input: "make one", output: "", command: "make one", exit_code: 0 },
      { kind: "notice", text: "Subagent `FICTIONAL task` has completed.", source: "system" },
      { kind: "tool", name: "Run in terminal", tool_id: "bash", summary: "Running", input: "make two", output: "", command: "make two", exit_code: 0 },
      { kind: "text", text: "FICTIONAL done" },
    ] as ConversationTurn["parts"]), "vscode");
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toMatch(/Ran 1 command .*Subagent FICTIONAL task has completed\. .*Ran 1 command .*FICTIONAL done/);
    expect(html).toContain("<code>FICTIONAL task</code>");
    expect(html).toContain("chat-system-notification");
    expect(html).not.toContain("chat-notice-label");
  });

  it("vscode names the MCP tool a call ran and its server, like VS Code (ZAC-228)", () => {
    const call = { kind: "tool" as const, name: "mcp_tool_call", tool_id: "lab-search-mcp_tool_call", summary: "mcp_tool_call", past: "mcp_tool_call",
      input: JSON.stringify({ tool_name: "mobbin-search_screens", arguments: { query: "FICTIONAL composer" } }), output: "FICTIONAL 6 screens" };
    const html = styled(settled([call, { kind: "text", text: "FICTIONAL done" }]), "vscode");
    expect(html).toContain("Ran <code>mobbin-search_screens</code>");
    expect(html).toContain('<span class="work-row-server">lab-search</span>');
    expect(html.replace(/<[^>]+>/g, " ")).not.toContain("mcp_tool_call");
    const failed = styled(settled([{ ...call, error: true }, { kind: "text", text: "FICTIONAL done" }]), "vscode");
    expect(failed).toContain("Failed <code>mobbin-search_screens</code>");
    expect(failed).toContain("lucide-circle-x");
  });

  it("vscode keeps an MCP call out of the fold, its own row after the block", () => {
    const html = styled(settled([
      { kind: "tool", name: "bash", tool_id: "bash", summary: "ls", input: "ls", output: "", command: "ls" },
      { kind: "tool", name: "FICTIONAL issue", tool_id: "mcp_github_issue", summary: "FICTIONAL opened #1", input: "{}", output: "" },
      { kind: "text", text: "FICTIONAL done" },
    ]), "vscode");
    expect(html).toContain("is-folded");
    expect(html).toContain("FICTIONAL opened #1");
    expect(html).not.toContain(">ls<");
  });
});

describe("a Copilot pane's turn (no fixture for one: rendered here)", () => {
  const turn = { role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts: [
    { kind: "tool", name: "view", summary: "/r/src/a.ts", input: JSON.stringify({ path: "/r/src/a.ts" }), output: "" },
    { kind: "tool", name: "run_in_terminal", summary: "bun test", input: JSON.stringify({ command: "bun test" }), output: "" },
    { kind: "text", text: "FICTIONAL green" },
  ] } as ConversationTurn;
  // live and with nothing written after it yet, the block is open and its rows are drawn
  const html = (style: "vscode" | "classic", live = false) => {
    const shown = live ? { ...turn, parts: turn.parts.slice(0, 2) } : turn;
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(Turn, { paneId: "p-1", turn: shown, live, waiting: false, showThinking: false, style }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };

  it("sums its work up by the app's tool names", () => {
    expect(html("vscode")).toContain('<span class="work-block-title">Ran<span class="work-title-detail"> 1 command, read a.ts</span></span>');
    expect(html("classic")).toContain('<span class="work-block-title">Worked for 7s</span><span class="work-block-summary">· 1 file read · 1 command</span>');
  });

  it("reads its rows with the command as a chip and the file as a pill", () => {
    const out = html("vscode", true);
    expect(out).toContain("Ran <code>bun test</code>");
    expect(out).toContain("work-file-pill");
    expect(out).toContain("<span>a.ts</span>");
  });

  it("classic keeps the verb rows of today", () => {
    const out = html("classic", true);
    expect(out).toContain('<span class="work-row-name is-verb">Ran</span> <span class="work-row-summary">bun test</span>');
    expect(out).not.toContain("work-file-pill");
  });
});

describe("subagents and answered questions in a Copilot turn", () => {
  const settled = (parts: ConversationTurn["parts"]): ConversationTurn => ({ role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts });
  const styled = (turn: ConversationTurn, style: "vscode" | "classic"): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(Turn, { paneId: "", turn, live: false, waiting: false, showThinking: false, style }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };
  const subagent: ConversationTurn["parts"][number] = { kind: "subagent", id: "c3", agent: "explore", description: "FICTIONAL find the config", model: null, started: "2026-01-01T00:00:00.000Z", ended: "2026-01-01T00:00:05.000Z", status: "done", chat: "ahp-chat://default/fictional-sub" };
  const question: ConversationTurn["parts"][number] = { kind: "question", text: "FICTIONAL which color?", options: ["Red", "Blue"], chosen: ["Blue"], custom: null, skipped: false };
  const parts: ConversationTurn["parts"] = [
    { kind: "tool", name: "bash", tool_id: "bash", summary: "", input: "{}", output: "", command: "make" },
    subagent,
    question,
    { kind: "text", text: "FICTIONAL done" },
  ];

  it("a subagent is its own row and a question its summary, never inside the work block, in their place", () => {
    const html = styled(settled(parts), "vscode");
    expect(html).toContain("subagent-row");
    expect(html).toContain("question-summary");
    // the block counts only its own call
    expect(html.replace(/<[^>]+>/g, "")).toContain("Ran 1 command");
    expect(html.indexOf("Worked for 7s")).toBeGreaterThan(html.indexOf("chat-agent-meta"));
    expect(html).not.toContain("other step");
    const block = html.indexOf("work-block");
    expect(block).toBeLessThan(html.indexOf("subagent-row"));
    expect(html.indexOf("subagent-row")).toBeLessThan(html.indexOf("question-summary"));
    expect(html.indexOf("question-summary")).toBeLessThan(html.indexOf("FICTIONAL done"));
  });

  it("drops the host's \"has completed\" line for a subagent the turn shows as a card, and keeps any other (ZAC-228)", () => {
    const done = { kind: "notice" as const, text: "Subagent `explore` has completed.", source: "system" as const };
    const other = { kind: "notice" as const, text: "Subagent `FICTIONAL other` has completed.", source: "system" as const };
    const background = { kind: "notice" as const, text: "Background agent `FICTIONAL find the config` is complete", source: "system" as const };
    const html = styled(settled([subagent, done, background, other, { kind: "text", text: "FICTIONAL done" }]), "vscode");
    expect(html).not.toContain("<code>FICTIONAL find the config</code>");
    expect(html).toContain("subagent-card");
    expect(html).not.toContain("<code>explore</code><span> has completed");
    expect(html).toContain("<code>FICTIONAL other</code><span> has completed");
    expect(html).toContain("FICTIONAL other");
  });

  it("a turn that is only a subagent and a question has no work block, and its answer still reads", () => {
    const html = styled(settled([subagent, question, { kind: "text", text: "FICTIONAL done" }]), "vscode");
    expect(html).not.toContain("work-block");
    expect(html).toContain("FICTIONAL done");
  });
});

describe("a Copilot call's intention and outcome", () => {
  const settled = (parts: ConversationTurn["parts"]): ConversationTurn => ({ role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts });
  const open = (turn: ConversationTurn, style: "vscode" | "classic"): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    const memory = { toggles: new Map<string, boolean | null>([["work", true]]), outputs: new Map<string, string>() };
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(ChatRowMemoryContext.Provider, { value: memory, children: createElement(Turn, { paneId: "", turn, live: false, waiting: false, showThinking: false, style }) }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, "");
  const call = (extra: Partial<Extract<ConversationTurn["parts"][number], { kind: "tool" }>>) => ({ kind: "tool" as const, name: "bash", tool_id: "bash", summary: "", input: "{}", output: "", command: "make test", ...extra });

  it("an intention comes before the command, as VS Code titles a terminal call", () => {
    const html = open(settled([call({ intention: "FICTIONAL check the build" }), { kind: "text", text: "ok" }]), "vscode");
    expect(text(html)).toContain("FICTIONAL check the build make test");
    expect(html).toContain("<code>make test</code>");
  });

  it("a skipped call says Skipped with circle-slash, and the head counts it", () => {
    const html = open(settled([call({ state: "skipped", intention: "FICTIONAL not shown" }), { kind: "text", text: "ok" }]), "vscode");
    expect(text(html)).toContain("Skipped make test");
    expect(text(html)).not.toContain("FICTIONAL not shown");
    expect(html).toContain("lucide-circle-slash");
    expect(text(html)).toContain("1 tool call skipped");
  });

  it("a call waiting for a yes or no stays out of the fold", () => {
    const html = open(settled([call({ command: "ls" }), call({ state: "awaiting", command: "rm x" }), { kind: "text", text: "ok" }]), "vscode");
    expect(html.indexOf("rm x")).toBeGreaterThan(html.indexOf("work-standalone"));
    expect(text(html)).toContain("Ran 1 command");
  });
});

describe("a Copilot turn's tools grouped between its words, as VS Code does", () => {
  const settled = (parts: ConversationTurn["parts"]): ConversationTurn => ({ role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts });
  const render = (turn: ConversationTurn, style: "vscode" | "classic", live = false): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(Turn, { paneId: "", turn, live, waiting: false, showThinking: false, style }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, "");
  const bash = (command: string) => ({ kind: "tool" as const, name: "bash", tool_id: "bash", summary: "", input: "{}", output: "", command });
  const parts: ConversationTurn["parts"] = [
    bash("ls"), bash("pwd"),
    { kind: "text", text: "FICTIONAL next I read the list" },
    bash("cat a"),
    { kind: "text", text: "FICTIONAL all done" },
  ];

  it("vscode: one folded group per run of tools, the words between them in the open", () => {
    const html = render(settled(parts), "vscode");
    expect(html.match(/class="work-block is-vscode/g)?.length).toBe(2);
    const plain = text(html);
    expect(plain).toContain("Ran 2 commands");
    expect(plain).toContain("Ran 1 command");
    // the narration is outside every fold, between the two groups, and the time is on the last group
    const first = html.indexOf("work-block is-vscode");
    const words = html.indexOf("FICTIONAL next I read the list");
    const second = html.indexOf("work-block is-vscode", first + 1);
    expect(first).toBeLessThan(words);
    expect(words).toBeLessThan(second);
    expect(html.slice(first, second)).not.toContain("Worked for");
    expect(html.indexOf("FICTIONAL all done")).toBeGreaterThan(second);
    // a finished turn's groups are all folded (ZAC-228)
    expect(html.match(/work-block is-vscode[^"]*is-folded/g)?.length).toBe(2);
  });

  it("vscode, live: only the last group is open, and it folds once words follow it", () => {
    const open = (html: string) => html.match(/class="work-block is-vscode[^"]*"/g)!.map((cls) => !cls.includes("is-folded"));
    expect(open(render(settled(parts.slice(0, 4)), "vscode", true))).toEqual([false, true]);
    expect(open(render(settled(parts), "vscode", true))).toEqual([false, false]);
  });

  it("vscode, live: only the last group says Working…, the earlier one its sentence", () => {
    const html = render(settled(parts.slice(0, 4)), "vscode", true);
    const plain = text(html);
    expect(plain).toContain("Ran 2 commands");
    expect(plain.match(/Working…/g)?.length).toBe(1);
    expect(plain.indexOf("Ran 2 commands")).toBeLessThan(plain.indexOf("Working…"));
  });

  it("classic keeps one block with the words inside it", () => {
    const html = render(settled(parts), "classic");
    expect(html.match(/class="work-block( |")/g)?.length).toBe(1);
  });
});


describe("groupStartsOpen", () => {
  it("opens only the live turn's last group, while nothing is written after it", () => {
    expect(groupStartsOpen(true, true, false)).toBe(true);
    expect(groupStartsOpen(false, true, false)).toBe(false);
    expect(groupStartsOpen(true, true, true)).toBe(false);
    expect(groupStartsOpen(true, false, false)).toBe(false);
  });
});

describe("the end of a host answer (ZAC-228)", () => {
  const agent = (parts: ConversationTurn["parts"]): ConversationTurn => ({ role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts });
  const draw = (turn: ConversationTurn, extra: Record<string, unknown> = {}): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(Turn, { paneId: "", turn, live: false, waiting: false, showThinking: false, style: "vscode", ...extra }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };
  const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const answer = agent([{ kind: "text", text: "FICTIONAL done" }]);
  const files = [{ path: "/r/src/a.ts", added: 28, removed: 3 }, { path: "/r/src/b.ts", added: 2, removed: 0 }, { path: "/r/logo.png", added: 0, removed: 0 }];

  it("sums what the answer changed", () => {
    expect(changesLine(files)).toEqual({ files: 3, added: 30, removed: 3 });
  });

  it("closes an answer that changed files with its count, its lines and View", () => {
    const html = draw(answer, { changes: files, onViewChanges: () => undefined });
    expect(plain(html)).toContain("3 files changed +30 −3 View");
    expect(draw(answer, { changes: [files[2]!], onViewChanges: () => undefined })).not.toMatch(/\+0|−0/);
    expect(draw(answer)).not.toContain("chat-turn-changes");
    expect(draw(answer, { changes: [], onViewChanges: () => undefined })).not.toContain("chat-turn-changes");
  });

  it("draws a checkpoint line after an answer that changed files, when a message follows", () => {
    expect(draw(answer, { changes: files, checkpointAfter: "t2", onCheckpoint: () => undefined })).toContain("chat-checkpoint-line");
    expect(draw(answer, { changes: files, onCheckpoint: () => undefined })).not.toContain("chat-checkpoint-line");
    expect(draw(answer, { checkpointAfter: "t2", onCheckpoint: () => undefined })).not.toContain("chat-checkpoint-line");
  });

  it("an answer's footer names its model, with its maker's mark when one is known", () => {
    expect(plain(draw({ ...answer, model: "FICTIONAL Model A" }))).toContain("FICTIONAL Model A");
    expect(draw({ ...answer, model: "FICTIONAL Model A" })).not.toContain("agent-mark");
    expect(draw({ ...answer, model: "Claude FICTIONAL 9" })).toMatch(/chat-meta-model"><span aria-hidden="true"><span class="agent-mark claude/);
    expect(draw(answer)).not.toContain("chat-meta-model");
  });

  it("names a gateway's MCP call by the tool it ran, though the read gives the full id as its name", () => {
    const mcp = agent([{ kind: "tool", name: "lab-search-mcp_tool_call", tool_id: "lab-search-mcp_tool_call", summary: "mcp_tool_call", past: '"mcp_tool_call" failed',
      input: JSON.stringify({ tool_name: "fictional-search", arguments: {} }), output: "", error: true }, { kind: "text", text: "FICTIONAL after" }]);
    const html = plain(draw(mcp));
    expect(html).toContain("Failed fictional-search lab-search");
    expect(html).not.toContain("mcp_tool_call");
  });

  it("a running call reads the host's own words, a link as its name, never its tool name before them", () => {
    // live crawl on a phone (ZAC-228): "Create File Creating [payload.json](file:///home/coder/pr…"
    const running = agent([{ kind: "tool", name: "Create File", tool_id: "create_file", summary: "Creating [payload.json](file:///home/coder/project/payload.json)",
      input: JSON.stringify({ filePath: "/home/coder/project/payload.json" }), output: "", error: false, state: "running" }]);
    const html = plain(draw(running, { live: true }));
    expect(html).toContain("Creating payload.json");
    expect(html.match(/payload\.json/g)?.length).toBe(1);
    expect(html).not.toContain("Create File Creating");
    expect(html).not.toContain("](file://");
  });

  it("folds three MCP calls in a row into one line, and leaves two, or one waiting for you, alone", () => {
    const call = (tool: string, extra: Record<string, unknown> = {}) => ({ kind: "tool" as const, name: "mcp_tool_call", tool_id: "lab-search-mcp_tool_call", summary: "mcp_tool_call",
      input: JSON.stringify({ tool_name: tool, arguments: {} }), output: "", error: false, ...extra });
    const three = plain(draw(agent([call("fictional-a"), call("fictional-b"), call("fictional-c", { error: true }), { kind: "text", text: "FICTIONAL after" }])));
    expect(three).toContain("Ran 3 MCP tools lab-search 1 failed");
    expect(three).not.toContain("fictional-a");
    const two = plain(draw(agent([call("fictional-a"), call("fictional-b"), { kind: "text", text: "FICTIONAL after" }])));
    expect(two).toContain("Ran fictional-a lab-search");
    expect(two).not.toContain("MCP tools");
    const runs = standaloneRuns([call("a"), call("b"), call("c", { state: "awaiting" }), call("d")] as Parameters<typeof standaloneRuns>[0]);
    expect(runs.map((run) => run.length)).toEqual([2, 1, 1]);
  });

  it("a running group wears the sidebar's breathing dot, a finished one its check", () => {
    const work = agent([{ kind: "tool", name: "bash", tool_id: "bash", summary: "Running", input: JSON.stringify({ command: "ls" }), output: "", error: false }]);
    const live = draw(work, { live: true });
    expect(live).toContain('class="work-block-dot"');
    expect(live).not.toContain("work-block-icon");
    const done = draw({ ...work, parts: [...work.parts, { kind: "text", text: "FICTIONAL done" }] });
    expect(done).not.toContain("work-block-dot");
    expect(done).toContain("lucide-check work-block-icon");
  });

  it("an answer's footer has one ⋯ and no restore or fork", () => {
    const html = draw(answer, { changes: files, onCheckpoint: () => undefined, onFork: () => undefined });
    expect(html.match(/aria-label="More actions"/g)?.length).toBe(1);
    expect(html).not.toContain("Restore");
    expect(html).not.toContain("Fork");
  });

  it("a host message keeps restore and fork behind its ⋯, not as buttons of their own", () => {
    const html = draw(user("FICTIONAL go"), { checkpoint: { turn: "t1", first: false, files: [], faded: false }, onCheckpoint: () => undefined, onFork: () => undefined });
    expect(html).toContain('aria-label="More actions"');
    expect(html).not.toContain("chat-checkpoint-btn");
    expect(html).not.toContain("chat-fork-btn");
  });
});

describe("an answered async question in a user turn (ask_user_async, ZAC-326)", () => {
  type Part = ConversationTurn["parts"][number];
  const ID = "ask-0a1b2c3d";
  const assumed: Part = { kind: "question", text: "FICTIONAL keep the table?", options: ["FICTIONAL keep", "FICTIONAL drop"], chosen: ["FICTIONAL drop"], custom: null, skipped: false, assumed: true, correctable: { session: "copilotcli:/FICTIONAL", async_id: ID } };
  const said = (parts: Part[]): ConversationTurn => ({ role: "user", ts: "2026-01-01T00:00:00.000Z", parts });
  const styled = (turn: ConversationTurn, style: "vscode" | "classic", extra: Record<string, unknown> = {}): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(Turn, { paneId: "", turn, live: false, waiting: false, showThinking: false, style, ...extra }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };
  const words = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  it("a turn that is only an assumed answer draws its question row with Assumed: and Change, and no empty bubble or user row", () => {
    for (const style of ["vscode", "classic"] as const) {
      const html = styled(said([assumed]), style);
      expect(html).toContain("question-summary");
      expect(words(html)).toContain("Assumed: FICTIONAL drop");
      expect(html).toMatch(/<button[^>]*class="question-summary-change"[^>]*>Change<\/button>/);
      expect(html).not.toContain("chat-bubble");
      // its time stays, in a row of its own after the question (M1 below)
      expect(html.indexOf("question-summary")).toBeLessThan(html.indexOf("chat-turn-meta"));
      expect(html.match(/<time /g)).toHaveLength(1);
    }
    // a turn with nothing for that row (no time, no controls) draws the question alone
    const bare = styled({ ...said([assumed]), ts: null }, "vscode");
    expect(bare).not.toContain("chat-turn-user");
    expect(bare).not.toContain("chat-user-row");
  });

  it("a turn that is only an answer keeps its time and Restore, after the question row and with no empty bubble (M1)", () => {
    const checkpointed = { checkpoint: { turn: "t1", first: false, faded: false }, onCheckpoint: () => {}, onFork: () => {} };
    const classic = styled(said([assumed]), "classic", checkpointed);
    expect(classic).toContain("question-summary");
    expect(classic).not.toContain("chat-bubble");
    expect(classic).toMatch(/<button[^>]*class="chat-meta-btn chat-checkpoint-btn"[^>]*aria-label="Restore Checkpoint"/);
    expect(classic).toContain("chat-fork-btn");
    expect(classic).toContain("<time ");
    expect(classic.indexOf("question-summary")).toBeLessThan(classic.indexOf("chat-checkpoint-btn"));
    // nothing to copy: no Copy or Rewind
    expect(classic).not.toContain("chat-copy");
    // the first request offers Start Over; VS Code's style keeps them behind its ⋯
    expect(styled(said([assumed]), "classic", { ...checkpointed, checkpoint: { turn: "t1", first: true, faded: false } })).toContain('aria-label="Start Over"');
    const vscode = styled(said([assumed]), "vscode", checkpointed);
    expect(vscode).toContain("chat-more-btn");
    expect(vscode).not.toContain("chat-bubble");
  });

  it("a turn with two bubbles shows its time once, under the first (M2)", () => {
    for (const style of ["vscode", "classic"] as const) {
      const html = styled(said([{ kind: "text", text: "FICTIONAL one" }, assumed, { kind: "text", text: "FICTIONAL two" }]), style);
      expect(html.match(/class="chat-bubble"/g)).toHaveLength(2);
      expect(html.match(/<time /g)).toHaveLength(1);
      expect(html.indexOf("<time ")).toBeLessThan(html.indexOf("question-summary"));
    }
  });

  it("a steer joined to the answer draws its bubble, then the question row, in order; the answer is never in a bubble", () => {
    for (const style of ["vscode", "classic"] as const) {
      const html = styled(said([{ kind: "text", text: "FICTIONAL also do X" }, assumed]), style);
      expect(html).toContain("chat-turn-user");
      expect(html.indexOf("FICTIONAL also do X")).toBeGreaterThan(-1);
      expect(html.indexOf("FICTIONAL also do X")).toBeLessThan(html.indexOf("question-summary"));
      expect(html.match(/class="chat-bubble"/g)).toHaveLength(1);
      expect(html).not.toContain("Assumed answer to");
      const reversed = styled(said([assumed, { kind: "text", text: "FICTIONAL also do X" }]), style);
      expect(reversed.indexOf("question-summary")).toBeLessThan(reversed.indexOf("FICTIONAL also do X"));
      const both = styled(said([{ kind: "text", text: "FICTIONAL one" }, assumed, { kind: "text", text: "FICTIONAL two" }]), style);
      expect(both.indexOf("FICTIONAL one")).toBeLessThan(both.indexOf("question-summary"));
      expect(both.indexOf("question-summary")).toBeLessThan(both.indexOf("FICTIONAL two"));
      expect(both.match(/class="chat-bubble"/g)).toHaveLength(2);
    }
  });

  it("a plain user turn draws exactly as before (markup taken at 84048663)", () => {
    const plain: ConversationTurn = { role: "user", ts: null, parts: [{ kind: "text", text: "FICTIONAL plain words" }] };
    const checkpointed = { checkpoint: { turn: "t1", first: false, faded: false }, onCheckpoint: () => {}, onFork: () => {} };
    const svg = (cls: string, body: string): string => `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="${cls}" aria-hidden="true">${body}</svg>`;
    const bubble = '<article class="chat-turn chat-turn-user"><div class="chat-user-row"><div class="chat-bubble"><div class="chat-bubble-body"><div class="markdown"><p><span><span>FICTIONAL plain words</span></span></p></div></div></div>';
    expect(styled(plain, "vscode", checkpointed)).toBe(`${bubble}<div class="chat-turn-meta"><button type="button" class="chat-meta-btn chat-more-btn" aria-label="More actions" title="More actions" aria-haspopup="menu" aria-expanded="false">`
      + `${svg("lucide lucide-ellipsis lucide-more-horizontal", '<circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle>')}</button></div></div></article>`);
    expect(styled(plain, "classic", checkpointed)).toBe(`${bubble}<div class="chat-turn-meta">`
      + `<button type="button" class="chat-meta-btn chat-checkpoint-btn" title="Restore Checkpoint" aria-label="Restore Checkpoint">${svg("lucide lucide-rotate-ccw", '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path>')}<span class="chat-checkpoint-word">Restore</span></button>`
      + `<button type="button" class="chat-meta-btn chat-fork-btn" title="Fork Conversation" aria-label="Fork Conversation">${svg("lucide lucide-git-fork", '<circle cx="12" cy="18" r="3"></circle><circle cx="6" cy="6" r="3"></circle><circle cx="18" cy="6" r="3"></circle><path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9"></path><path d="M12 12v3"></path>')}</button>`
      + `<button type="button" class="icon-button chat-copy" aria-label="Copy message" title="Copy message">${svg("lucide lucide-copy", '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path>')}</button></div></div></article>`);
  });

  it("from the host's chat to the visible Assumed: (readChat's turns through the Turn)", () => {
    const asked = { id: ID, session: "copilotcli:/FICTIONAL", question: "FICTIONAL keep the table?", options: [{ label: "FICTIONAL keep" }, { label: "FICTIONAL drop" }], recommended: 1, kind: "optional" as const, askedAt: 0, answer: { label: "FICTIONAL drop", assumed: true, at: 1 } };
    const chat = {
      resource: "ahp-chat://default/fictional", title: "FICTIONAL_chat", status: 1, modifiedAt: "2026-01-01T00:00:00.000Z",
      turns: [{ id: "t1", startedAt: "2026-01-01T00:00:00.000Z", duration: 1, state: "complete", usage: undefined, responseParts: [],
        message: { text: `FICTIONAL also do X\n\nAssumed answer to ${ID} ("FICTIONAL keep the table?"): FICTIONAL drop (you were away)`, origin: { kind: "user" } } }],
    } as unknown as Parameters<typeof readFrom>[2];
    const read = readFrom("copilotcli:/FICTIONAL", "FICTIONAL_chat", chat, { chat: () => undefined, modelName: (id) => id, asyncAsk: (id) => id === ID ? asked : null });
    const html = styled(read.turns[0]!, "vscode");
    expect(words(html)).toContain("FICTIONAL also do X");
    expect(words(html)).toContain("Assumed: FICTIONAL drop");
    expect(words(html)).toContain("You were away · Change");
    expect(html).not.toContain("Assumed answer to");
    expect(html.indexOf("FICTIONAL also do X")).toBeLessThan(html.indexOf("Assumed:"));
  });
});

describe("a host chat's cut part, opened (ZAC-340 part 4)", () => {
  const WHOLE_INPUT = "{\"filePath\":\"/tmp/x.ts\",\"content\":\"FICTIONAL whole content\"}";
  const cutCall = { kind: "tool" as const, name: "create", tool_id: "create", summary: "FICTIONAL creating", past: "FICTIONAL created x.ts", input: "{\"filePath\":\"/tmp/x.ts\",\"content\":\"FICTIONAL preview…\"}", output: "FICTIONAL output preview…", output_cut: 5000, input_cut: WHOLE_INPUT.length, part_ref: "turn-1:1" };
  const cutThought = { kind: "thinking" as const, text: "FICTIONAL first line\nFICTIONAL preview…", text_cut: 3000, part_ref: "turn-1:0" };
  const turn: ConversationTurn = { role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts: [cutThought, cutCall, { kind: "text", text: "FICTIONAL done" }] };
  const asked: string[] = [];
  const source = { key: "host:m:s", image: () => "", toolOutput: async () => "", read: async () => { throw new Error("unused"); },
    part: async (ref: string) => { asked.push(ref); return ref === "turn-1:0" ? { kind: "thinking", text: "FICTIONAL first line\nFICTIONAL preview, then the FICTIONAL whole thought" } : { ...cutCall, output_cut: undefined, input_cut: undefined, part_ref: undefined, input: WHOLE_INPUT, output: "FICTIONAL output preview, then the FICTIONAL whole output" }; } } as unknown as ChatSource;
  const shown = (style: "vscode" | "classic", rows: Record<string, boolean>): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    const memory = { toggles: new Map<string, boolean | null>([["work", true], ...Object.entries(rows)]), outputs: new Map<string, string>() };
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(ChatSourceContext.Provider, { value: source, children: createElement(ChatRowMemoryContext.Provider, { value: memory, children: createElement(Turn, { paneId: "", turn, live: false, waiting: false, showThinking: true, style }) }) }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };

  it("closed, the rows show the preview and its first line; opened, the rest loads, then shows whole", async () => {
    forgetWholeParts();
    for (const style of ["vscode", "classic"] as const) {
      const closed = shown(style, {});
      expect(closed).not.toContain("Loading the rest");
      expect(closed).not.toContain("FICTIONAL whole");
      const opening = shown(style, { "tool:1": true, "thinking:0": true });
      expect(opening).toContain("Loading the rest…");
      expect(opening).toContain("FICTIONAL output preview…");
    }
    expect(shown("vscode", {})).toContain("FICTIONAL first line");
    await loadWholePart(source, cutCall);
    await loadWholePart(source, cutThought);
    expect(asked).toEqual(["turn-1:1", "turn-1:0"]);
    for (const style of ["vscode", "classic"] as const) {
      const open = shown(style, { "tool:1": true, "thinking:0": true });
      expect(open).not.toContain("Loading the rest");
      expect(open).toContain("FICTIONAL whole output");
      expect(open).toContain("FICTIONAL whole content");
      expect(open).toContain("FICTIONAL whole thought");
      expect(open).not.toContain("FICTIONAL output preview…");
    }
  });
});

describe("a host chat's cut command, opened (bundle 1111)", () => {
  const WHOLE = `cat > /tmp/fictional/run.sh <<'EOF'\n${"echo FICTIONAL step\n".repeat(80)}EOF\nbash /tmp/fictional/run.sh FICTIONAL-last-line`;
  const cut = { kind: "tool" as const, name: "Run in terminal", tool_id: "bash", summary: "FICTIONAL run", input: "{\"command\":\"cat > /tmp/fictional/run.sh <<'EOF'…\"}", output: "FICTIONAL ok",
    command: `${WHOLE.slice(0, 256)}…`, command_cut: WHOLE.length, input_cut: JSON.stringify({ command: WHOLE }).length, exit_code: 0, part_ref: "turn-2:0" };
  const turn: ConversationTurn = { role: "assistant", ts: "2026-01-01T00:00:00.000Z", end_ts: "2026-01-01T00:00:07.000Z", parts: [cut, { kind: "text", text: "FICTIONAL done" }] };
  const source = { key: "host:m:cmd", image: () => "", toolOutput: async () => "", read: async () => { throw new Error("unused"); },
    part: async () => ({ ...cut, command_cut: undefined, input_cut: undefined, part_ref: undefined, command: WHOLE, input: JSON.stringify({ command: WHOLE }) }) } as unknown as ChatSource;
  const shown = (rows: Record<string, boolean>): string => {
    const saved = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["en"] });
    const memory = { toggles: new Map<string, boolean | null>([["work", true], ...Object.entries(rows)]), outputs: new Map<string, string>() };
    try {
      return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(ChatSourceContext.Provider, { value: source, children: createElement(ChatRowMemoryContext.Provider, { value: memory, children: createElement(Turn, { paneId: "", turn, live: false, waiting: false, showThinking: true, style: "vscode" }) }) }) }));
    } finally {
      if (saved) Object.defineProperty(navigator, "languages", saved);
      else Reflect.deleteProperty(navigator, "languages");
    }
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&gt;/g, ">").replace(/&lt;/g, "<");

  it("folded, the row reads Ran and the command's first characters, and the block still counts it; opened, the whole command once read", async () => {
    forgetWholeParts();
    const folded = text(shown({}));
    expect(folded).toContain("Ran 1 command");
    expect(folded).toContain("Ran cat > /tmp/fictional/run.sh <<'EOF'");
    expect(folded).not.toContain("FICTIONAL-last-line");
    expect(text(shown({ "tool:0": true }))).toContain("Loading the rest…");
    await loadWholePart(source, cut);
    const open = text(shown({ "tool:0": true }));
    expect(open).toContain("FICTIONAL-last-line");
    expect(open).not.toContain("Loading the rest");
  });
});
