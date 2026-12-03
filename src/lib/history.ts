import type { JobType } from "./classifier/types";
import type { Db } from "./db";
import { translate, type Locale } from "./i18n";
import type { Status } from "./progress";

// An order's history (see GLOSSARY.md). Each line is stored as a message key plus its values,
// and rendered in the reader's language from src/lib/i18n/messages.ts. Codes (status, job type)
// are translated; workshop names, emails and dates are data and shown as they are.
// `detail` keeps the English line for the API and for anything that reads the table directly.
export type HistoryEvent =
  | { key: "event.review"; params: { conf: number } }
  | { key: "event.routed"; params: { ws: string; source: string; conf: number } }
  | { key: "event.routedCheck"; params: { ws: string; source: string; conf: number } }
  | { key: "event.status"; params: { status: Status } }
  | { key: "event.dateSet"; params: { date: string } }
  | { key: "event.dateCleared"; params: Record<string, never> }
  | { key: "event.moved"; params: { ws: string; learns: boolean } }
  | { key: "event.assigned"; params: { ws: string; learns: boolean } }
  | { key: "event.jobType"; params: { job: JobType; learns: boolean } }
  | { key: "event.emailed"; params: { email: string } }
  | { key: "event.split"; params: { ws: string } }
  | { key: "event.unsplit"; params: { ws: string } }
  | { key: "event.partStatus"; params: { ws: string; status: Status } }
  | { key: "event.partDateSet"; params: { ws: string; date: string } }
  | { key: "event.partDateCleared"; params: { ws: string } };

// Confidence as the UI shows it everywhere: never above "99%+".
export const confLabel = (c: number) => (c >= 0.995 ? "99%+" : `${Math.round(c * 100)}%`);

export function renderEvent(locale: Locale, e: HistoryEvent): string {
  const p: Record<string, string | number | boolean> = { ...e.params };
  if ("conf" in e.params) p.conf = confLabel(e.params.conf);
  if ("status" in e.params) {
    const label = translate(locale, `status.${e.params.status}`);
    p.status = locale === "en" ? label.toLowerCase() : label; // English puts the status mid-sentence
  }
  if ("job" in e.params) p.job = translate(locale, `job.${e.params.job}`);
  const learns = "learns" in e.params && e.params.learns ? translate(locale, "event.learns") : "";
  return translate(locale, e.key, p as Record<string, string | number>) + learns;
}

// A stored row: new rows carry key + params; rows from before have only the English detail.
export interface HistoryRow {
  key: HistoryEvent["key"] | null;
  params: HistoryEvent["params"] | null;
  detail: string;
}

export function renderRow(locale: Locale, row: HistoryRow): string {
  return row.key ? renderEvent(locale, { key: row.key, params: row.params } as HistoryEvent) : row.detail;
}

// `kind` is the coarse group the table has always had (routed, status, date, assigned, ...).
const KIND: Record<HistoryEvent["key"], string> = {
  "event.review": "routed",
  "event.routed": "routed",
  "event.routedCheck": "routed",
  "event.status": "status",
  "event.dateSet": "date",
  "event.dateCleared": "date",
  "event.moved": "assigned",
  "event.assigned": "assigned",
  "event.jobType": "job_type",
  "event.emailed": "notified",
  "event.split": "split",
  "event.unsplit": "split",
  "event.partStatus": "status",
  "event.partDateSet": "date",
  "event.partDateCleared": "date",
};

// The row record() writes, also used by the demo seed for its batched insert.
export function historyRow(orderId: string, shopId: string, actor: string, e: HistoryEvent, at: Date) {
  return [orderId, shopId, actor, KIND[e.key], renderEvent("en", e), e.key, JSON.stringify(e.params), at];
}
export const HISTORY_COLUMNS = ["order_id", "shop_id", "actor", "kind", "detail", "key", "params", "at"];

export async function record(d: Db, orderId: string, shopId: string, actor: string, e: HistoryEvent, at = new Date()) {
  await d.query(
    `INSERT INTO order_events (${HISTORY_COLUMNS.join(", ")}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    historyRow(orderId, shopId, actor, e, at),
  );
}
