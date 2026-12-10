/**
 * The bridge's half of a read that carries hidden bulk as a preview (ZAC-340 part 4,
 * shared/host-chat-parts.ts): every chat read is cut here before it is hashed, paged or sliced, so
 * a full read, a tail, a page, a delta and a live delta all send, and hash, the same cut parts.
 */
import { CUT_MARK, CUT_OVER, partRef, PREVIEW_CHARS, readUpFront } from "../../shared/host-chat-parts.ts";
import type { HostChatRead } from "../../shared/host-chats.ts";
import { patchText } from "../../shared/patch.ts";
import type { ConversationPart, ConversationTurn } from "../../shared/protocol.ts";

type Tool = Extract<ConversationPart, { kind: "tool" }>;

const preview = (text: string): string => `${text.slice(0, PREVIEW_CHARS)}${CUT_MARK}`;

/** Every string in a JSON value over PREVIEW_CHARS, cut: its keys and short values stay, for the row's line. */
function cutStrings(value: unknown): unknown {
  if (typeof value === "string") return value.length > PREVIEW_CHARS ? preview(value) : value;
  if (Array.isArray(value)) return value.map(cutStrings);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, cutStrings(each)]));
  return value;
}

/**
 * A call's input as the read sends it: whole up to CUT_OVER; past it, still JSON when it was, with
 * its long strings cut. The row's one line reads its input before it opens (its verb, file, query,
 * command: toolGroupSummary, workRowLabel, toolFile), so those must parse. A patch no edit list
 * stands for (the summary counts its files from it) is left whole. Null when nothing is cut.
 */
function cutInput(part: Tool): string | null {
  const input = part.input;
  if (input.length <= CUT_OVER) return null;
  if ((part.edits === undefined || part.edits.length === 0) && patchText(input) !== null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(input); } catch { return preview(input); }
  if (typeof parsed !== "object" || parsed === null) return typeof parsed === "string" ? preview(input) : null;
  const cut = JSON.stringify(cutStrings(parsed));
  return cut.length < input.length ? cut : null;
}

/** One part as a read sends it: a call's long output, input and command, or long reasoning, as a preview with its whole length and ref. */
export function cutPart(part: ConversationPart, ref: string): ConversationPart {
  if (part.kind === "thinking") {
    if (part.text.length <= CUT_OVER) return part;
    return { ...part, text: preview(part.text), text_cut: part.text.length, part_ref: ref };
  }
  if (part.kind !== "tool" || readUpFront(part)) return part;
  const output = part.output.length > CUT_OVER ? preview(part.output) : null;
  const input = cutInput(part);
  // the folded row shows the command on one line (rowCommand): its first characters are what it reads
  const command = part.command !== undefined && part.command.length > CUT_OVER ? preview(part.command) : null;
  if (output === null && input === null && command === null) return part;
  return {
    ...part,
    ...(input !== null ? { input } : {}),
    ...(output !== null ? { output } : {}),
    ...(command !== null ? { command } : {}),
    ...(input !== null ? { input_cut: part.input.length } : {}),
    ...(output !== null ? { output_cut: part.output.length } : {}),
    ...(command !== null ? { command_cut: part.command!.length } : {}),
    part_ref: ref,
  };
}

/**
 * A read's turns cut (cutPart): each host turn is two turns, its message's and its answer's, and
 * the answer's parts are named by the host turn's id (`message_ids`) and their index.
 */
export function cutTurns(turns: readonly ConversationTurn[], messageIds: readonly string[]): ConversationTurn[] {
  return turns.map((turn, at) => {
    const id = messageIds[Math.floor(at / 2)];
    if (turn.role !== "assistant" || id === undefined || !turn.parts.some((part) => part.kind === "thinking" || part.kind === "tool")) return turn;
    let changed = false;
    const parts = turn.parts.map((part, index) => {
      const cut = cutPart(part, partRef(id, index));
      if (cut !== part) changed = true;
      return cut;
    });
    return changed ? { ...turn, parts } : turn;
  });
}

/** A chat read with its turns cut, before chatAnswer hashes and slices it. */
export const cutRead = (read: HostChatRead): HostChatRead => ({ ...read, turns: cutTurns(read.turns, read.message_ids) });
