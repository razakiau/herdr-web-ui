/**
 * A host chat's read carries a long turn's hidden bulk as a preview (ZAC-340 part 4): a tool call's
 * `output` and `input`, and a reasoning part's `text`, over CUT_OVER characters. The chat shows a
 * tool call as one line and reasoning as its first line until a row is opened, so the rest would
 * only cross the line to sit unseen: one turn of 104 calls and 69 reasoning parts was 518 KB, sent
 * on every open of the chat. A terminal call's `command` is cut too (bundle 1111): a heredoc ran to
 * 15 KB, and the folded row shows one line of it. A cut field says how long it was (`output_cut`,
 * `input_cut`, `command_cut`, `text_cut`), and the cut part names itself (`part_ref`) for GET host-chats/chat/part, which
 * answers it whole when a row is opened.
 *
 * The bridge cuts its own read before anything hashes it (server/agent-host/chat-parts.ts), so a
 * delta's digests are over what is sent. A client before bundle 1110 shows the preview; a cut
 * output over the old 4000-character page cut keeps its `output_ref` for the whole of it.
 */
import type { ConversationPart } from "./protocol.ts";

/** The route that answers one cut part whole: `?session=<chat>&ref=<part_ref>`. */
export const PART_ROUTE = "chat/part";

/** A field over this many characters is cut: one that short opens at once, without a fetch… */
export const CUT_OVER = 1024;
/** …to its first this many characters: a collapsed row shows one line of it at most (a reasoning part's first line). */
export const PREVIEW_CHARS = 256;
/** A cut field's preview ends with this, so a client before bundle 1110 shows it is not all. */
export const CUT_MARK = "…";

/** GET host-chats/chat/part: the part a `part_ref` names, as the read had it before the cut. */
export interface HostChatPart { part: ConversationPart }

/** `<host turn id>:<index of the part in the turn's assistant half>`: the turn's id stays when the window moves. */
export const partRef = (turnId: string, index: number): string => `${turnId}:${index}`;

/** A part_ref's turn id and part index; null when it is not one. */
export function parsePartRef(ref: string): { turn: string; index: number } | null {
  const at = ref.lastIndexOf(":");
  if (at <= 0) return null;
  const digits = ref.slice(at + 1);
  if (!/^(?:0|[1-9]\d{0,5})$/.test(digits)) return null;
  return { turn: ref.slice(0, at), index: Number(digits) };
}

type Tool = Extract<ConversationPart, { kind: "tool" }>;

/**
 * Tools whose fields the chat reads before any row opens, left whole: the todo calls (the work
 * block's plan row reads their list) and omo's goal calls (the goal card reads their answer).
 * The names are src/lib/todos.ts toolKind's and src/lib/goals.ts's.
 */
const UP_FRONT = new Set(["TodoWrite", "update_plan", "todo", "todo_write", "manage_todo_list", "update_todo", "create_goal", "update_goal", "get_goal"]);
export function readUpFront(part: Pick<Tool, "name" | "tool_id">): boolean {
  return [part.name, part.tool_id].some((name) => name !== undefined && (UP_FRONT.has(name) || /^mcp__.+__todo$/.test(name)));
}

/** Whether a part came cut, and needs GET host-chats/chat/part to show whole. */
export function isCut(part: ConversationPart): part is (Tool | Extract<ConversationPart, { kind: "thinking" }>) & { part_ref: string } {
  if (part.kind === "tool") return part.part_ref !== undefined && (part.output_cut !== undefined || part.input_cut !== undefined || part.command_cut !== undefined);
  if (part.kind === "thinking") return part.part_ref !== undefined && part.text_cut !== undefined;
  return false;
}
