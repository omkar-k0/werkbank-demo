import { randomUUID } from "node:crypto";
import type { Capability } from "./classifier";
import type { Db } from "./db";
import { BadRequest } from "./errors";
import { record } from "./history";

// Order progress (see GLOSSARY.md). An order that is not split carries its own progress on the
// orders row. A split order has one part per workshop, each with its own progress, and the orders
// row then holds the overall result derived by overallOf. Every write to progress goes through here.

export type Status = "not_started" | "in_progress" | "done";
export const STATUSES: Status[] = ["not_started", "in_progress", "done"];

export interface PartProgress {
  status: Status;
  expectedDate: string | null; // YYYY-MM-DD
  completedAt: Date | null;
}

// The rule for a split order: done only when every part is, expected when the last part is
// expected (no date if no part has one), finished when the last part finished.
export function overallOf(parts: PartProgress[], now = new Date()): PartProgress {
  const status: Status = parts.every((p) => p.status === "done")
    ? "done"
    : parts.every((p) => p.status === "not_started")
      ? "not_started"
      : "in_progress";
  const dates = parts.map((p) => p.expectedDate).filter((d): d is string => !!d).sort();
  const completedAt = status === "done" ? new Date(Math.max(...parts.map((p) => (p.completedAt ?? now).getTime()))) : null;
  return { status, expectedDate: dates.at(-1) ?? null, completedAt };
}

// The shape of an order this module reads. OrderRow in repo.ts satisfies it.
interface Part { id: string; workshop_id: string; workshop_name: string; is_primary: boolean; status: Status; expected_date: string | null; completed_at: string | null }
interface Order { id: string; status: Status; expected_date: string | null; completed_at: string | null; workshop_id: string | null; parts: Part[] }
interface Actor { shopId: string; name: string }

// Does this workshop work on the order (the whole order, or one part of it)?
export const involves = (o: Pick<Order, "workshop_id" | "parts">, workshopId: string) =>
  o.workshop_id === workshopId || o.parts.some((p) => p.workshop_id === workshopId);

// Today's date as the app counts days: UTC, YYYY-MM-DD. The board summary's SQL uses the same value.
export const todayOf = (now = new Date()) => now.toISOString().slice(0, 10);

// Open and past its expected date (else its due date).
export function isOverdue(o: { status: string; expected_date: string | null; due_date: string | null }, now = new Date()) {
  const ref = o.expected_date ?? o.due_date;
  if (!ref || o.status === "done") return false;
  return ref < todayOf(now);
}

// A workshop user sees their own part's progress in place of the overall result.
export function viewFor<T extends Order>(o: T, workshopId: string | null): T {
  const mine = workshopId ? o.parts.find((p) => p.workshop_id === workshopId) : undefined;
  if (mine) Object.assign(o, { status: mine.status, expected_date: mine.expected_date, completed_at: mine.completed_at });
  return o;
}

const ymd = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : (d as string | null));

async function syncOverall(d: Db, orderId: string, shopId: string): Promise<Status> {
  const r = await d.query<{ status: Status; expected_date: unknown; completed_at: Date | null }>(
    `SELECT status, expected_date, completed_at FROM order_parts WHERE order_id = $1 AND shop_id = $2`,
    [orderId, shopId],
  );
  const o = overallOf(r.rows.map((p) => ({ status: p.status, expectedDate: ymd(p.expected_date), completedAt: p.completed_at ? new Date(p.completed_at) : null })));
  await d.query(`UPDATE orders SET status = $1, expected_date = $2, completed_at = $3, updated_at = now() WHERE id = $4 AND shop_id = $5`, [o.status, o.expectedDate, o.completedAt, orderId, shopId]);
  return o.status;
}

// Updates the order's progress, or one workshop's part of a split order (partWorkshopId).
// Tells the caller when the whole order has just become done, so the owner can be told once.
export async function setProgress(
  d: Db,
  actor: Actor,
  o: Order,
  partWorkshopId: string | null | undefined,
  change: { status?: Status; expectedDate?: string | null },
): Promise<{ becameDone: boolean }> {
  if (change.status && !STATUSES.includes(change.status)) throw new BadRequest("Unknown status");
  const { shopId, name } = actor;

  if (o.parts.length) {
    const part = o.parts.find((p) => p.workshop_id === partWorkshopId);
    if (!part) throw new BadRequest("This order is split: say which workshop's part to update.");
    // o may be a workshop user's view, so read the overall status from the row itself
    const prev = (await d.query<{ status: Status }>(`SELECT status FROM orders WHERE id = $1 AND shop_id = $2`, [o.id, shopId])).rows[0].status;
    if (change.status && change.status !== part.status) {
      await d.query(
        `UPDATE order_parts SET status = $1, completed_at = CASE WHEN $1 = 'done' THEN now() ELSE NULL END WHERE id = $2 AND shop_id = $3`,
        [change.status, part.id, shopId],
      );
      await record(d, o.id, shopId, name, { key: "event.partStatus", params: { ws: part.workshop_name, status: change.status } });
    }
    if (change.expectedDate !== undefined && change.expectedDate !== part.expected_date) {
      await d.query(`UPDATE order_parts SET expected_date = $1 WHERE id = $2 AND shop_id = $3`, [change.expectedDate || null, part.id, shopId]);
      await record(d, o.id, shopId, name, change.expectedDate
        ? { key: "event.partDateSet", params: { ws: part.workshop_name, date: change.expectedDate } }
        : { key: "event.partDateCleared", params: { ws: part.workshop_name } });
    }
    const now = await syncOverall(d, o.id, shopId);
    return { becameDone: now === "done" && prev !== "done" };
  }

  let becameDone = false;
  if (change.status && change.status !== o.status) {
    await d.query(
      `UPDATE orders SET status = $1, updated_at = now(), completed_at = CASE WHEN $1 = 'done' THEN now() ELSE NULL END WHERE id = $2 AND shop_id = $3`,
      [change.status, o.id, shopId],
    );
    await record(d, o.id, shopId, name, { key: "event.status", params: { status: change.status } });
    becameDone = change.status === "done";
  }
  if (change.expectedDate !== undefined && change.expectedDate !== o.expected_date) {
    await d.query(`UPDATE orders SET expected_date = $1, updated_at = now() WHERE id = $2 AND shop_id = $3`, [change.expectedDate || null, o.id, shopId]);
    await record(d, o.id, shopId, name, change.expectedDate ? { key: "event.dateSet", params: { date: change.expectedDate } } : { key: "event.dateCleared", params: {} });
  }
  return { becameDone };
}

// Sends a second part of the order to another workshop. The main workshop's part starts with
// the order's progress so far; the new part starts fresh.
export async function split(
  d: Db,
  actor: Actor,
  o: Order & { capability: Capability | null },
  second: { id: string; name: string; capability: Capability },
  note: string | null,
) {
  await d.query(
    `INSERT INTO order_parts (id, order_id, shop_id, workshop_id, is_primary, capability, status, expected_date, completed_at)
     VALUES ($1,$2,$3,$4,TRUE,$5,$6,$7,$8)`,
    [randomUUID(), o.id, actor.shopId, o.workshop_id, o.capability, o.status, o.expected_date, o.completed_at],
  );
  await d.query(
    `INSERT INTO order_parts (id, order_id, shop_id, workshop_id, is_primary, capability, note) VALUES ($1,$2,$3,$4,FALSE,$5,$6)`,
    [randomUUID(), o.id, actor.shopId, second.id, second.capability, note],
  );
  await syncOverall(d, o.id, actor.shopId);
  await record(d, o.id, actor.shopId, actor.name, { key: "event.split", params: { ws: second.name } });
}

// Takes the second workshop off the order; the order goes back to the main workshop's progress.
// No done email even if that makes the order done: the owner did it and already knows.
export async function unsplit(d: Db, actor: Actor, o: Order) {
  const main = o.parts.find((p) => p.is_primary);
  const other = o.parts.find((p) => !p.is_primary);
  if (!main || !other) throw new BadRequest("This order is not split.");
  await d.query(
    `UPDATE orders SET status = $1, expected_date = $2, completed_at = $3, updated_at = now() WHERE id = $4 AND shop_id = $5`,
    [main.status, main.expected_date, main.completed_at, o.id, actor.shopId],
  );
  await d.query(`DELETE FROM order_parts WHERE order_id = $1 AND shop_id = $2`, [o.id, actor.shopId]);
  await record(d, o.id, actor.shopId, actor.name, { key: "event.unsplit", params: { ws: other.workshop_name } });
}

// The order's main workshop changed: its part of a split order moves with it.
export async function movePrimary(d: Db, shopId: string, o: Order, workshopId: string, capability: Capability) {
  if (o.parts.length)
    await d.query(`UPDATE order_parts SET workshop_id = $1, capability = $2 WHERE order_id = $3 AND shop_id = $4 AND is_primary`, [workshopId, capability, o.id, shopId]);
}
