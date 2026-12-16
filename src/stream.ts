/** Shared parsing of pi `--mode json` JSONL streams: event iteration, cost accounting,
 * the model's JSON reply, and last-assistant text/deliverable extraction. */

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** The text blocks of a pi message/tool content value; non-text blocks are dropped. */
export function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block["type"] === "text" && block["text"]) {
        parts.push(String(block["text"]));
      }
    }
  }
  return parts.join("\n");
}

/** Every parseable JSON object event in a JSONL capture, in order. Non-JSON lines and
 * non-object rows are skipped defensively across pi versions. */
export function jsonEvents(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const ln of (raw ?? "").split("\n")) {
    const s = ln.trim();
    if (!s.startsWith("{")) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(s);
    } catch {
      continue;
    }
    if (isRecord(ev)) out.push(ev);
  }
  return out;
}

/** usage.cost.total from one usage record, or 0 when the shape is not what the docs promise. */
export function usageCost(usage: unknown): number {
  if (!isRecord(usage) || !isRecord(usage["cost"])) return 0;
  const t = usage["cost"]["total"];
  return typeof t === "number" ? t : 0;
}

/** Summed usage.cost.total across a whole JSONL capture. */
export function costUsdOf(stdout: string): number {
  let total = 0;
  for (const ev of jsonEvents(stdout)) {
    const msgUsage = isRecord(ev["message"]) ? ev["message"]["usage"] : undefined;
    total += usageCost(ev["usage"]) + usageCost(msgUsage);
  }
  return total;
}

function balancedEnd(s: string, open: number): number {
  let depth = 0;
  let inString = false;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The model's one JSON object from a `pi --mode json` capture: prefers assistant
 * message_end text, then scans the raw capture for the first balanced parseable object. */
export function parsePiJson(stdout: string): string | null {
  const texts: string[] = [];
  for (const ev of jsonEvents(stdout)) {
    if (ev["type"] !== "message_end") continue;
    const msg = isRecord(ev["message"]) ? ev["message"] : {};
    if (msg["role"] !== "assistant") continue;
    const txt = blockText(msg["content"]);
    if (txt.trim()) texts.push(txt);
  }
  const source = texts.length > 0 ? texts.join("\n") : (stdout ?? "");
  for (let i = source.indexOf("{"); i !== -1; i = source.indexOf("{", i + 1)) {
    const end = balancedEnd(source, i);
    if (end === -1) continue;
    const candidate = source.slice(i, end + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/** The last assistant message_end text in a capture, or "" when there is none. */
export function lastAssistantText(raw: string): string {
  const events = jsonEvents(raw);
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev["type"] !== "message_end") continue;
    const msg = isRecord(ev["message"]) ? ev["message"] : {};
    if (msg["role"] !== "assistant") continue;
    const text = blockText(msg["content"]);
    if (text.trim()) return text;
  }
  return "";
}
