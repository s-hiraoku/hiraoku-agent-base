/**
 * The Claude Code screen (ADR-021, ADR-039).
 *
 * - Display: the status line. Claude Code runs the configured `statusLine.command` with the
 *   session's JSON (including `session_id`) on stdin and shows what it prints; nothing goes
 *   to the model. `hab-notify statusline` prints the notices waiting for a choice, but only
 *   when the `session_id` is the bound one. Set `refreshInterval` so a notice appears while
 *   the session is idle.
 * - Handoff: Claude Code has no verified session-bound push entrance (the earlier
 *   `hab-claude-channel` research-preview adapter could not verify live session identity and
 *   was retired in ADR-039), so `claudeCodeHandoff` always answers `unsupported`.
 */
import type { HandoffResult, NoticeRecord, PeekedMessage } from "./contract.ts";

export interface ClaudeCodeBinding {
  /** The Claude Code session that shows the notices (the status line's `session_id`). */
  session_id: string;
}

export const claudeCodeTarget = (binding: ClaudeCodeBinding) =>
  `claude-code:${binding.session_id}`;

export function claudeCodeHandoff(
  _binding: ClaudeCodeBinding,
  _message: PeekedMessage,
): Promise<HandoffResult> {
  void _binding;
  void _message;
  return Promise.resolve("unsupported");
}

/** The status line's input, as far as HAB reads it. */
export interface StatusLineInput {
  session_id?: unknown;
}

const MAX_LINES = 14;

/** A deadline as month/day hour:minute in the machine's time zone, or as given. */
const shortTime = (value: string) => {
  const time = Date.parse(value);
  return Number.isFinite(time)
    ? new Date(time).toLocaleString("ja-JP", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : value;
};

/**
 * The lines for one notice. With HAB's presentation (ADR-026) the status line, which has
 * only text, puts the gist on the first line (`✉ HAB` mark, heading, kind, deadline) and the
 * body right under it, without the choice list the hint line repeats. Without it: the display.
 */
function statusLines(message: PeekedMessage): string[] {
  const p = message.presentation;
  if (!p || typeof message.text !== "string")
    return message.display.split("\n");
  const facts = [
    p.kind_label,
    p.is_reply
      ? "あなたが送ったメッセージへの返事"
      : `返信期限 ${shortTime(p.reply_by)}`,
  ];
  return [
    `✉ HAB ${p.heading}（${facts.join("・")}）`,
    ...message.text.split("\n"),
    ...(p.hidden_data_parts > 0
      ? [`（表示していない構造化データが ${p.hidden_data_parts} 件あります）`]
      : []),
  ];
}

/**
 * The status line for one session: the oldest notice waiting for a choice in full, and a
 * count of the rest. Empty for any other session, and for notices put off with あとで.
 * `command` is the runnable hab-notify prefix (with its `--config`) shown in the hints; the
 * hints name the sender too, since two senders may use the same message ID.
 */
export function claudeCodeStatusLine(
  records: NoticeRecord[],
  binding: ClaudeCodeBinding,
  input: StatusLineInput,
  command = "hab-notify",
): string {
  if (input.session_id !== binding.session_id) return "";
  const waiting = records.filter((record) => record.state === "shown");
  if (!waiting.length) return "";
  const [first, ...rest] = waiting;
  const lines = statusLines(first!.message);
  const shown =
    lines.length > MAX_LINES
      ? [
          ...lines.slice(0, MAX_LINES - 1),
          `…（続きは ${command} show ${first!.message_id} ${first!.sender_id} で読めます）`,
        ]
      : lines;
  shown.push(
    `選択: ${command} decide ${first!.message_id} accept|later|decline ${first!.sender_id}`,
  );
  if (rest.length) shown.push(`ほかに ${rest.length} 件の選択待ちがあります。`);
  return shown.join("\n");
}
