/**
 * A part a host chat's read sent cut (ZAC-340 part 4, shared/host-chat-parts.ts), whole once its
 * row opens: read once from GET host-chats/chat/part, kept here, and laid over the cut part. Until
 * it comes, and when it cannot, the row shows the preview the read sent.
 */
import { useCallback, useEffect, useState } from "react";
import { CUT_MARK, isCut } from "../../shared/host-chat-parts.ts";
import type { ConversationPart } from "../../shared/protocol.ts";
import type { ChatSource } from "./chatSource.ts";

/** How many whole parts are kept, newest last: a long turn's opened rows, and a few turns more. */
export const WHOLE_PARTS_KEPT = 200;
const kept = new Map<string, ConversationPart>();
const asking = new Map<string, Promise<ConversationPart>>();

type Source = Pick<ChatSource, "key" | "part">;
type Cuttable = Extract<ConversationPart, { kind: "tool" | "thinking" }>;

/** The chat, the part and how long its fields were: a part still running that grew is read again. */
function keyOf(source: Source, part: ConversationPart): string | null {
  if (!isCut(part)) return null;
  const lengths = part.kind === "tool" ? `${part.output_cut ?? ""}/${part.input_cut ?? ""}/${part.command_cut ?? ""}` : `${part.text_cut}`;
  return `${source.key}\n${part.part_ref}\n${lengths}`;
}

/** What a cut field held of the whole one: its preview without the cut mark. */
const previewOf = (text: string): string => text.endsWith(CUT_MARK) ? text.slice(0, -CUT_MARK.length) : text;

const keysOf = (json: string): string | null => {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? JSON.stringify(Object.keys(value)) : null;
  } catch { return null; }
};

/**
 * Whether a whole input is the one its cut stands for: it starts with the preview. A JSON input is
 * cut inside its strings, not at its end: it is the one when it has the cut's keys and the length
 * the cut said.
 */
function inputHolds(cut: string, length: number, whole: string): boolean {
  if (whole.startsWith(previewOf(cut))) return true;
  const keys = keysOf(cut);
  return keys !== null && keys === keysOf(whole) && whole.length === length;
}

/**
 * The cut part with the whole one's fields; null when the answer is not that part: another kind or
 * tool, or fields that do not start as the preview did (a running turn's parts can move under a ref).
 */
function laidOver<T extends ConversationPart>(cut: T, whole: ConversationPart): T | null {
  if (cut.kind === "thinking" && whole.kind === "thinking") {
    if (!whole.text.startsWith(previewOf(cut.text))) return null;
    const { text_cut: _cut, part_ref: _ref, ...rest } = cut;
    return { ...rest, text: whole.text } as T;
  }
  if (cut.kind === "tool" && whole.kind === "tool" && whole.name === cut.name && whole.tool_id === cut.tool_id) {
    // an output not cut may still grow while its call runs: the whole one starts with it
    if (!whole.output.startsWith(cut.output_cut === undefined ? cut.output : previewOf(cut.output))) return null;
    if (cut.input_cut !== undefined ? !inputHolds(cut.input, cut.input_cut, whole.input) : whole.input !== cut.input) return null;
    if (cut.command_cut !== undefined ? !(whole.command ?? "").startsWith(previewOf(cut.command ?? "")) : whole.command !== cut.command) return null;
    const { output_cut: _output, input_cut: _input, command_cut: _command, part_ref: _ref, output_ref: _outputRef, output_size: _outputSize, command: _cutCommand, ...rest } = cut;
    return {
      ...rest, input: whole.input, output: whole.output,
      ...(whole.command !== undefined ? { command: whole.command } : {}),
      ...(whole.output_ref !== undefined ? { output_ref: whole.output_ref } : {}),
      ...(whole.output_size !== undefined ? { output_size: whole.output_size } : {}),
    } as T;
  }
  return null;
}

/** The whole part already read, laid over `part`; the part itself when it came whole; null when it is still to read. */
export function keptWholePart<T extends ConversationPart>(source: Source | null, part: T): T | null {
  if (!isCut(part)) return part;
  const key = source === null ? null : keyOf(source, part);
  const whole = key === null ? undefined : kept.get(key);
  if (whole === undefined) return null;
  // the most recently used goes last: the cache drops the least recently used first
  kept.delete(key!);
  kept.set(key!, whole);
  return laidOver(part, whole);
}

/**
 * Reads a cut part whole, once: rows that ask together share one read, and a part read is kept
 * (WHOLE_PARTS_KEPT). Rejects when the source reads no parts, the read fails, or its answer is
 * not the part (a kind or a tool that does not match).
 */
export async function loadWholePart<T extends ConversationPart>(source: Source, part: T): Promise<T> {
  const key = keyOf(source, part);
  if (key === null) return part;
  const known = keptWholePart(source, part);
  if (known !== null) return known;
  if (source.part === undefined) throw new Error("this chat reads no parts");
  let read = asking.get(key);
  if (read === undefined) {
    read = source.part((part as Cuttable & { part_ref: string }).part_ref).then((whole) => {
      kept.delete(key);
      kept.set(key, whole);
      while (kept.size > WHOLE_PARTS_KEPT) kept.delete(kept.keys().next().value!);
      return whole;
    }).finally(() => { asking.delete(key); });
    asking.set(key, read);
  }
  const whole = laidOver(part, await read);
  if (whole === null) throw new Error("the answer is another part");
  return whole;
}

/** Forgets every whole part (tests). */
export function forgetWholeParts(): void { kept.clear(); asking.clear(); }

/**
 * A row's part, whole once the row is open: `loading` while it is read, `failed` (with `retry`)
 * when it could not be, the preview shown meanwhile. A part that came whole is shown as it is.
 */
export function useWholePart<T extends ConversationPart>(source: Source | null, part: T, open: boolean): { part: T; state: "whole" | "loading" | "failed"; retry: () => void } {
  const key = source === null ? null : keyOf(source, part);
  const known = keptWholePart(source, part);
  const [failed, setFailed] = useState<{ key: string; attempt: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [, setLoaded] = useState(0);
  const wanted = open && key !== null && known === null && source !== null;
  useEffect(() => {
    if (!wanted || source === null) return;
    let live = true;
    loadWholePart(source, part).then(
      () => { if (live) setLoaded((n) => n + 1); },
      () => { if (live) setFailed({ key: key!, attempt }); },
    );
    return () => { live = false; };
    // the part's key names what is read: a new object for the same part reads nothing again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, key, attempt]);
  const retry = useCallback(() => { setFailed(null); setAttempt((n) => n + 1); }, []);
  if (known !== null) return { part: known, state: "whole", retry };
  const state = failed !== null && failed.key === key && failed.attempt === attempt ? "failed" : "loading";
  return { part, state, retry };
}
