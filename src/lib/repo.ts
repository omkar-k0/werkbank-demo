import "server-only";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import {
  adjudicate,
  anthropicLlm,
  classify,
  CAPABILITIES,
  JOB_TYPES,
  type Capability,
  type Classification,
  type JobType,
  type ShopModels,
} from "./classifier";
import type { GateThresholds } from "./classifier/router";
import { forgetShopModels, recordCorrection, shopModels as correctionModels } from "./corrections";
import { getDb, type Db } from "./db";
import { BadRequest, Forbidden, NotFound } from "./errors";
import { record, type HistoryEvent, type HistoryRow } from "./history";
import { involves, movePrimary, setProgress, split, STATUSES, todayOf, unsplit, viewFor, type Status } from "./progress";
import type { Session } from "./auth";
import { normalizeUsername, USERNAME_RULE } from "./username";

// All tenant data access lives here. Rule: every query filters on the
// caller's shop_id, and workshop users are additionally pinned to their
// own workshop_id. API routes never write SQL themselves.

export { BadRequest, Forbidden, NotFound };

export type Strictness = "strict" | "balanced" | "relaxed";
export const STRICTNESS: Record<Strictness, GateThresholds> = {
  strict: { auto: 0.92, autoMargin: 0.6, check: 0.6 },
  balanced: { auto: 0.85, autoMargin: 0.5, check: 0.55 },
  relaxed: { auto: 0.7, autoMargin: 0.4, check: 0.5 },
};

export { STATUSES, type Status };

export interface Shop { id: string; name: string; plan: string; strictness: Strictness; is_demo: boolean }
export interface Workshop { id: string; shop_id: string; name: string; capabilities: Capability[] }
export interface OrderPart {
  id: string; order_id: string; workshop_id: string; workshop_name: string; is_primary: boolean;
  capability: Capability | null; note: string | null; status: Status; expected_date: string | null; completed_at: string | null;
}
export interface OrderRow {
  id: string; shop_id: string; number: number; customer_name: string; customer_phone: string | null;
  item: string; description: string; due_date: string | null; expected_date: string | null; status: Status;
  workshop_id: string | null; workshop_name?: string | null; capability: Capability | null; secondary: Capability | null;
  gate: "auto" | "check" | "review"; confidence: number; source: string; reason: string;
  evidence: { token: string; capability: Capability; weight: number }[]; probabilities: Record<Capability, number>;
  llm_quote: string | null; job_type: JobType; urgency: string; effort: string; labels: Record<string, unknown>;
  created_at: string; updated_at: string; completed_at: string | null;
  // empty unless the order is split across two workshops (see splitOrder). For a workshop user on a
  // split order, status / expected_date / completed_at above are that workshop's own part.
  parts: OrderPart[];
}

const db = getDb;
const ymd = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : (d as string | null));
function fixDates<T extends object>(row: T): T {
  const r = row as Record<string, unknown>;
  for (const k of ["due_date", "expected_date"]) if (k in r) r[k] = ymd(r[k]);
  for (const k of ["created_at", "updated_at", "completed_at", "at"])
    if (r[k] instanceof Date) r[k] = (r[k] as Date).toISOString();
  return row;
}

// ---------- shops, users, auth ----------

export interface GoogleProfile { sub: string; email: string; name: string }

const PLANS = ["trial", "starter", "pro", "lifetime"];
const isUnique = (e: unknown) => /duplicate|unique/i.test(String((e as Error)?.message));

// Owners only ever sign in through Google. A returning owner is found by their Google id; an owner row
// that predates Google sign-in is claimed once, by its (Google-verified) email.
async function findOwner(d: Db, p: GoogleProfile): Promise<Session | null> {
  const cols = `id, shop_id, role, workshop_id, name`;
  type Row = { id: string; shop_id: string; role: "owner" | "workshop"; workshop_id: string | null; name: string };
  let u = (await d.query<Row>(`SELECT ${cols} FROM users WHERE google_sub = $1`, [p.sub])).rows[0];
  if (!u) {
    u = (await d.query<Row>(`SELECT ${cols} FROM users WHERE role = 'owner' AND google_sub IS NULL AND email = $1`, [p.email.toLowerCase()])).rows[0];
    if (u) await d.query(`UPDATE users SET google_sub = $1 WHERE id = $2 AND google_sub IS NULL`, [p.sub, u.id]);
  }
  return u ? { uid: u.id, shopId: u.shop_id, role: u.role, workshopId: u.workshop_id, name: u.name } : null;
}

export async function loginWithGoogle(p: GoogleProfile): Promise<Session | null> {
  return findOwner(await db(), p);
}

// First sign-in with Google creates the shop and its owner. Signing up again with the same Google
// account just signs in; it never creates a second shop.
export async function signupWithGoogle(p: GoogleProfile, shopName: string, plan: string): Promise<Session> {
  const d = await db();
  const existing = await findOwner(d, p);
  if (existing) return existing;
  const name = shopName.trim();
  if (name.length < 2 || name.length > 80) throw new BadRequest("Please give your shop a name (2 to 80 characters).");
  const shopId = randomUUID();
  await d.query(`INSERT INTO shops (id, name, plan) VALUES ($1,$2,$3)`, [shopId, name, PLANS.includes(plan) ? plan : "trial"]);
  // sensible default workshops; the owner can rename or change them
  const defaults: [string, Capability[]][] = [
    ["Carpentry", ["carpentry"]],
    ["Upholstery", ["upholstery"]],
    ["Polish & Paint", ["finishing"]],
    ["Metalwork", ["metal"]],
  ];
  for (const [n, caps] of defaults)
    await d.query(`INSERT INTO workshops (id, shop_id, name, capabilities) VALUES ($1,$2,$3,$4)`, [randomUUID(), shopId, n, caps]);
  const uid = randomUUID();
  const display = p.name.trim() || p.email.split("@")[0];
  try {
    await d.query(`INSERT INTO users (id, shop_id, email, name, google_sub, role) VALUES ($1,$2,$3,$4,$5,'owner')`, [uid, shopId, p.email.toLowerCase(), display, p.sub]);
  } catch (e) {
    // two sign-ins from the same Google account raced: drop the shop we just made and use theirs
    await d.query(`DELETE FROM shops WHERE id = $1`, [shopId]);
    const raced = isUnique(e) ? await findOwner(d, p) : null;
    if (raced) return raced;
    if (isUnique(e)) throw new BadRequest("That email already belongs to another Werkbank account.");
    throw e;
  }
  return { uid, shopId, role: "owner" as const, workshopId: null, name: display };
}

// Workshop staff: username + password (owners have neither).
let dummyHash: string | undefined;
export async function login(username: string, password: string): Promise<Session | null> {
  const d = await db();
  const r = await d.query<{ id: string; shop_id: string; role: "owner" | "workshop"; workshop_id: string | null; name: string; password_hash: string | null }>(
    `SELECT id, shop_id, role, workshop_id, name, password_hash FROM users WHERE username = $1`,
    [normalizeUsername(username)],
  );
  const u = r.rows[0];
  // compare against a dummy hash for unknown users so the response time does not reveal who exists
  dummyHash ??= await bcrypt.hash("werkbank-dummy-password", 10);
  const ok = await bcrypt.compare(password, u?.password_hash ?? dummyHash);
  if (!u || !u.password_hash || !ok) return null;
  return { uid: u.id, shopId: u.shop_id, role: u.role, workshopId: u.workshop_id, name: u.name };
}

export async function getShop(s: Session, dIn?: Db): Promise<Shop> {
  const r = await (dIn ?? (await db())).query<Shop>(`SELECT id, name, plan, strictness, is_demo FROM shops WHERE id = $1`, [s.shopId]);
  if (!r.rows[0]) throw new NotFound();
  return r.rows[0];
}

export async function setStrictness(s: Session, v: Strictness) {
  ownerOnly(s);
  if (!(v in STRICTNESS)) throw new BadRequest("Unknown strictness");
  await (await db()).query(`UPDATE shops SET strictness = $1 WHERE id = $2`, [v, s.shopId]);
}

export async function setPlan(s: Session, plan: string) {
  ownerOnly(s);
  if (!["trial", "starter", "pro", "lifetime"].includes(plan)) throw new BadRequest("Unknown plan");
  await (await db()).query(`UPDATE shops SET plan = $1 WHERE id = $2`, [plan, s.shopId]);
}

function ownerOnly(s: Session) {
  if (s.role !== "owner") throw new Forbidden("Only the shop owner can do this.");
}

// ---------- workshops ----------

export async function listWorkshops(s: Session, dIn?: Db): Promise<Workshop[]> {
  const r = await (dIn ?? (await db())).query<Workshop>(
    `SELECT id, shop_id, name, capabilities FROM workshops WHERE shop_id = $1 ORDER BY created_at, name`,
    [s.shopId],
  );
  return r.rows;
}

export async function createWorkshop(s: Session, name: string, capabilities: Capability[]) {
  ownerOnly(s);
  const caps = capabilities.filter((c) => CAPABILITIES.includes(c));
  if (!name.trim() || !caps.length) throw new BadRequest("A workshop needs a name and at least one capability.");
  const id = randomUUID();
  await (await db()).query(`INSERT INTO workshops (id, shop_id, name, capabilities) VALUES ($1,$2,$3,$4)`, [id, s.shopId, name.trim(), caps]);
  return id;
}

export async function updateWorkshop(s: Session, id: string, name: string, capabilities: Capability[]) {
  ownerOnly(s);
  const caps = capabilities.filter((c) => CAPABILITIES.includes(c));
  if (!name.trim() || !caps.length) throw new BadRequest("A workshop needs a name and at least one capability.");
  const r = await (await db()).query(`UPDATE workshops SET name = $1, capabilities = $2 WHERE id = $3 AND shop_id = $4 RETURNING id`, [name.trim(), caps, id, s.shopId]);
  if (!r.rows.length) throw new NotFound();
}

export async function workshopUsers(s: Session) {
  ownerOnly(s);
  const r = await (await db()).query<{ id: string; username: string | null; name: string; workshop_id: string }>(
    `SELECT id, username, name, workshop_id FROM users WHERE shop_id = $1 AND role = 'workshop' ORDER BY name`,
    [s.shopId],
  );
  return r.rows;
}

function checkPassword(password: string) {
  if (password.length < 8) throw new BadRequest("Password must be at least 8 characters.");
  if (password.length > 200) throw new BadRequest("Password is too long.");
}

export async function createWorkshopUser(s: Session, workshopId: string, name: string, username: string, password: string) {
  ownerOnly(s);
  const d = await db();
  const w = await d.query(`SELECT 1 FROM workshops WHERE id = $1 AND shop_id = $2`, [workshopId, s.shopId]);
  if (!w.rows.length) throw new NotFound();
  if (!name.trim()) throw new BadRequest("Please enter a name.");
  checkPassword(password);
  const u = normalizeUsername(username);
  if (!USERNAME_RULE.test(u)) throw new BadRequest("Username must be 3 to 40 characters: lowercase letters, numbers, dot, dash or underscore.");
  const hash = await bcrypt.hash(password, 10);
  try {
    await d.query(
      `INSERT INTO users (id, shop_id, username, name, password_hash, role, workshop_id) VALUES ($1,$2,$3,$4,$5,'workshop',$6)`,
      [randomUUID(), s.shopId, u, name.trim(), hash, workshopId],
    );
  } catch (e) {
    if (isUnique(e)) throw new BadRequest("That username is taken. Usernames are shared by every shop, so try adding your shop name.");
    throw e;
  }
}

// The owner sets a new password for one of their staff. There is no email reset: staff may not have an email.
export async function resetWorkshopUserPassword(s: Session, userId: string, password: string) {
  ownerOnly(s);
  checkPassword(password);
  const r = await (await db()).query(
    `UPDATE users SET password_hash = $1 WHERE id = $2 AND shop_id = $3 AND role = 'workshop' RETURNING id`,
    [await bcrypt.hash(password, 10), userId, s.shopId],
  );
  if (!r.rows.length) throw new NotFound();
}

// ---------- classification ----------

async function shopModels(d: Db, shopId: string, strictness: Strictness): Promise<ShopModels> {
  return { ...(await correctionModels(d, shopId)), thresholds: STRICTNESS[strictness] ?? STRICTNESS.balanced };
}

export function orderText(item: string, description: string) {
  return `${item}. ${description}`;
}

export async function preview(s: Session, item: string, description: string, dueDate?: string | null): Promise<Classification & { workshop: Workshop | null }> {
  ownerOnly(s);
  const d = await db();
  const shop = await getShop(s);
  const workshops = await listWorkshops(s);
  const available = [...new Set(workshops.flatMap((w) => w.capabilities))];
  const c = classify(orderText(item, description), await shopModels(d, s.shopId, shop.strictness), {
    available,
    dueDate: dueDate ? new Date(dueDate) : null,
  });
  const workshop = c.routing.capability ? workshops.find((w) => w.capabilities.includes(c.routing.capability!)) ?? null : null;
  return { ...c, workshop };
}

// ---------- orders ----------

export interface NewOrder {
  customerName: string;
  customerPhone?: string;
  item: string;
  description: string;
  dueDate?: string | null;
  createdAt?: Date; // seeding only
  status?: Status; // seeding only
  skipLlm?: boolean; // seeding only
}

// The "routed" line shown in an order's history.
export function routingEvent(routing: Classification["routing"], workshopName?: string): HistoryEvent {
  const conf = routing.confidence;
  if (routing.gate === "review") return { key: "event.review", params: { conf } };
  const params = { ws: workshopName ?? "", source: routing.source, conf };
  return routing.gate === "check" ? { key: "event.routedCheck", params } : { key: "event.routed", params };
}

// dIn is only passed by the demo seeder, which runs while the
// connection is still being set up.
export async function createOrder(s: Session, input: NewOrder, dIn?: Db): Promise<OrderRow> {
  ownerOnly(s);
  if (!input.customerName?.trim() || !input.item?.trim() || !input.description?.trim())
    throw new BadRequest("Customer, item and description are required.");
  if (input.description.length > 4000 || input.item.length > 200) throw new BadRequest("Description is too long.");
  const d = dIn ?? (await db());
  const shop = await getShop(s, d);
  const workshops = await listWorkshops(s, d);
  const available = [...new Set(workshops.flatMap((w) => w.capabilities))];
  const text = orderText(input.item, input.description);
  const now = input.createdAt ?? new Date();
  const c = classify(text, await shopModels(d, s.shopId, shop.strictness), {
    available,
    dueDate: input.dueDate ? new Date(input.dueDate) : null,
    now,
  });
  // the LLM only ever sees what the cheap layers could not decide
  const routing = input.skipLlm ? c.routing : await adjudicate(text, c.routing, available, anthropicLlm());
  const ws = routing.capability ? workshops.find((w) => w.capabilities.includes(routing.capability!)) ?? null : null;

  const id = randomUUID();
  const status = input.status ?? "not_started";
  // Order numbers are per shop; retry if two orders race for the same number.
  for (let attempt = 0; ; attempt++) {
    const num = await d.query<{ n: number }>(`SELECT COALESCE(MAX(number), 1000) + 1 AS n FROM orders WHERE shop_id = $1`, [s.shopId]);
    try {
      await d.query(
        `INSERT INTO orders (id, shop_id, number, customer_name, customer_phone, item, description, due_date, status, workshop_id,
          capability, secondary, gate, confidence, source, reason, evidence, probabilities, llm_quote, job_type, urgency, effort, labels,
          created_at, updated_at, completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$24,$25)`,
        [
          id, s.shopId, Number(num.rows[0].n), input.customerName.trim(), input.customerPhone?.trim() || null, input.item.trim(),
          input.description.trim(), input.dueDate || null, status, ws?.id ?? null, routing.capability, routing.secondary,
          routing.gate, routing.confidence, routing.source, routing.reason, JSON.stringify(routing.evidence),
          JSON.stringify(routing.probabilities), routing.llmQuote ?? null, c.labels.jobType, c.labels.urgency, c.labels.effort,
          JSON.stringify(c.labels), now, status === "done" ? now : null,
        ],
      );
      break;
    } catch (e) {
      if (attempt < 3 && /duplicate|unique/i.test(String((e as Error).message))) continue;
      throw e;
    }
  }
  await record(d, id, s.shopId, "system", routingEvent(routing, ws?.name), now);
  return (await getOrder(s, id, d))!;
}

export async function resetDemo(s: Session) {
  ownerOnly(s);
  const shop = await getShop(s);
  if (!shop.is_demo) throw new Forbidden("Only the demo shop can be reset.");
  const d = await db();
  await d.query(`DELETE FROM shops WHERE id = $1`, [s.shopId]);
  forgetShopModels(s.shopId);
  const { seedDemo } = await import("./seed");
  await seedDemo(d);
}

// Loads the parts of the given orders (one query) and, for a workshop user, swaps the order's
// progress fields for that workshop's own part.
async function attachParts(d: Db, s: Session, rows: OrderRow[]): Promise<OrderRow[]> {
  for (const o of rows) o.parts = [];
  const split = rows.filter((o) => (o as { split?: boolean }).split);
  if (split.length) {
    const r = await d.query<OrderPart>(
      `SELECT p.id, p.order_id, p.workshop_id, w.name AS workshop_name, p.is_primary, p.capability, p.note, p.status, p.expected_date, p.completed_at
       FROM order_parts p JOIN workshops w ON w.id = p.workshop_id
       WHERE p.shop_id = $1 AND p.order_id = ANY($2) ORDER BY p.is_primary DESC, p.created_at`,
      [s.shopId, split.map((o) => o.id)],
    );
    const byOrder = new Map<string, OrderPart[]>();
    for (const p of r.rows) {
      fixDates(p);
      byOrder.set(p.order_id, [...(byOrder.get(p.order_id) ?? []), p]);
    }
    for (const o of split) o.parts = byOrder.get(o.id) ?? [];
  }
  for (const o of rows) {
    delete (o as { split?: boolean }).split;
    if (s.role === "workshop") viewFor(o, s.workshopId);
  }
  return rows;
}

const ORDER_SELECT = `SELECT o.*, w.name AS workshop_name, EXISTS (SELECT 1 FROM order_parts p WHERE p.order_id = o.id) AS split FROM orders o LEFT JOIN workshops w ON w.id = o.workshop_id`;

export interface OrderFilter {
  status?: Status | "open" | "all";
  workshopId?: string;
  gate?: "review";
  q?: string;
}

export async function listOrders(s: Session, f: OrderFilter = {}): Promise<OrderRow[]> {
  const where = ["o.shop_id = $1"];
  const params: unknown[] = [s.shopId];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replaceAll("?", `$${params.length}`));
  };
  // a workshop is involved through the order's main workshop or through its part of a split order
  const involved = (wsId: string) => add("(o.workshop_id = ? OR EXISTS (SELECT 1 FROM order_parts p WHERE p.order_id = o.id AND p.workshop_id = ?))", wsId);
  if (s.role === "workshop") involved(s.workshopId ?? "__none__");
  else if (f.workshopId) involved(f.workshopId);
  if (f.status === "open") where.push("o.status <> 'done'");
  else if (f.status && f.status !== "all") add("o.status = ?", f.status);
  if (f.gate === "review") where.push("o.workshop_id IS NULL");
  if (f.q) {
    params.push(`%${f.q}%`);
    const p = `$${params.length}`;
    where.push(`(o.customer_name ILIKE ${p} OR o.item ILIKE ${p} OR o.description ILIKE ${p} OR o.number::text = $${params.length + 1})`);
    params.push(f.q.replace(/^#/, ""));
  }
  const r = await (await db()).query<OrderRow>(
    `${ORDER_SELECT} WHERE ${where.join(" AND ")}
     ORDER BY (o.status = 'done'), (o.urgency = 'high') DESC, o.due_date NULLS LAST, o.created_at DESC LIMIT 500`,
    params,
  );
  return attachParts(await db(), s, r.rows.map(fixDates));
}

export async function getOrder(s: Session, id: string, dIn?: Db): Promise<OrderRow | null> {
  const r = await (dIn ?? (await db())).query<OrderRow>(`${ORDER_SELECT} WHERE o.id = $1 AND o.shop_id = $2`, [id, s.shopId]);
  const o = r.rows[0];
  if (!o) return null;
  const [withParts] = await attachParts(dIn ?? (await db()), s, [fixDates(o)]);
  if (s.role === "workshop" && !involves(withParts, s.workshopId ?? "__none__")) return null;
  return withParts;
}

export async function orderEvents(s: Session, id: string) {
  if (!(await getOrder(s, id))) throw new NotFound();
  const r = await (await db()).query<HistoryRow & { actor: string; kind: string; at: string }>(
    `SELECT actor, kind, detail, key, params, at FROM order_events WHERE order_id = $1 AND shop_id = $2 ORDER BY at, id`,
    [id, s.shopId],
  );
  return r.rows.map(fixDates);
}

// For a split order, `workshopId` names the part (owners must say which; a workshop user's own part is implied).
export async function updateProgress(s: Session, id: string, patch: { status?: Status; expectedDate?: string | null; workshopId?: string }) {
  const o = await getOrder(s, id);
  if (!o) throw new NotFound();
  if (!o.workshop_id) throw new BadRequest("Assign this order to a workshop first.");
  // staff always update their own part; the owner names the part of a split order
  const part = s.role === "workshop" ? s.workshopId : patch.workshopId;
  const { becameDone } = await setProgress(await db(), { shopId: s.shopId, name: s.name }, o, part, patch);
  if (becameDone) await notifyDone(s, o);
}

// Owner moves the order to a workshop. A workshop correction when the capability changes or the
// order leaves the review queue; a move between two workshops with the same capability is planning.
export async function reassign(s: Session, id: string, workshopId: string) {
  ownerOnly(s);
  const o = await getOrder(s, id);
  if (!o) throw new NotFound();
  const ws = (await listWorkshops(s)).find((w) => w.id === workshopId);
  if (!ws) throw new NotFound();
  if (ws.id === o.workshop_id) return;
  if (o.parts.some((p) => p.workshop_id === ws.id)) throw new BadRequest("That workshop already has a part of this order.");
  const d = await db();
  const cap: Capability = o.capability && ws.capabilities.includes(o.capability) ? o.capability : ws.capabilities[0];
  await d.query(
    `UPDATE orders SET workshop_id = $1, capability = $2, source = 'manual', gate = 'auto', updated_at = now() WHERE id = $3 AND shop_id = $4`,
    [ws.id, cap, id, s.shopId],
  );
  await movePrimary(d, s.shopId, o, ws.id, cap);
  const c = await recordCorrection(
    d, s.shopId, id, orderText(o.item, o.description),
    { workshopId: o.workshop_id, capability: o.capability, jobType: o.job_type },
    { workshopId: ws.id, capability: cap, jobType: o.job_type },
  );
  await record(d, id, s.shopId, s.name, { key: o.workshop_id ? "event.moved" : "event.assigned", params: { ws: ws.name, learns: !!c } });
}

// Owner fixes the job type. A job-type correction: it retrains only the job-type model.
export async function setJobType(s: Session, id: string, jobType: JobType) {
  ownerOnly(s);
  if (!JOB_TYPES.includes(jobType)) throw new BadRequest("Unknown job type.");
  const o = await getOrder(s, id);
  if (!o) throw new NotFound();
  if (o.job_type === jobType) return;
  const d = await db();
  await d.query(`UPDATE orders SET job_type = $1, updated_at = now() WHERE id = $2 AND shop_id = $3`, [jobType, id, s.shopId]);
  const state = { workshopId: o.workshop_id, capability: o.capability };
  const c = await recordCorrection(d, s.shopId, id, orderText(o.item, o.description), { ...state, jobType: o.job_type }, { ...state, jobType });
  await record(d, id, s.shopId, s.name, { key: "event.jobType", params: { job: jobType, learns: !!c } });
}

// Splits one order across two workshops that work in parallel, each with its own progress.
// This is a planning decision, not a routing mistake, so it is not stored as a correction.
export async function splitOrder(s: Session, id: string, workshopId: string, note?: string) {
  ownerOnly(s);
  const o = await getOrder(s, id);
  if (!o) throw new NotFound();
  if (!o.workshop_id) throw new BadRequest("Assign this order to a workshop before splitting it.");
  if (o.parts.length) throw new BadRequest("This order is already split across two workshops.");
  if (workshopId === o.workshop_id) throw new BadRequest("Pick a different workshop for the second part.");
  const ws = (await listWorkshops(s)).find((w) => w.id === workshopId);
  if (!ws) throw new NotFound();
  const text = note?.trim().slice(0, 300) || null;
  const cap: Capability = o.secondary && ws.capabilities.includes(o.secondary) ? o.secondary : ws.capabilities[0];
  await split(await db(), { shopId: s.shopId, name: s.name }, o, { id: ws.id, name: ws.name, capability: cap }, text);
}

// Takes the second workshop off the order again; the order goes back to the main workshop's progress.
export async function unsplitOrder(s: Session, id: string) {
  ownerOnly(s);
  const o = await getOrder(s, id);
  if (!o) throw new NotFound();
  await unsplit(await db(), { shopId: s.shopId, name: s.name }, o);
}

async function notifyDone(s: Session, o: OrderRow) {
  // Email the owner when RESEND_API_KEY is configured; otherwise the
  // dashboard (which refreshes every few seconds) is the notification.
  const key = process.env.RESEND_API_KEY;
  const d = await db();
  const owner = await d.query<{ email: string }>(`SELECT email FROM users WHERE shop_id = $1 AND role = 'owner' LIMIT 1`, [s.shopId]);
  if (!key || !owner.rows[0]) return;
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: process.env.MAIL_FROM || "Werkbank <onboarding@resend.dev>",
        to: owner.rows[0].email,
        subject: `Order #${o.number} is done`,
        text: `${o.parts.length ? o.parts.map((p) => p.workshop_name).join(" and ") : o.workshop_name} finished order #${o.number} for ${o.customer_name}: ${o.item}.`,
      }),
      signal: AbortSignal.timeout(5000),
    });
    await record(d, o.id, s.shopId, "system", { key: "event.emailed", params: { email: owner.rows[0].email } });
  } catch {
    /* notification is best-effort */
  }
}

// ---------- first-run guidance ----------

// What a brand-new owner still has to do, so the board can show a short checklist.
export async function onboardingStatus(s: Session) {
  ownerOnly(s);
  const d = await db();
  const n = async (sql: string) => Number((await d.query<{ n: number }>(sql, [s.shopId])).rows[0].n);
  const [orders, staff] = await Promise.all([
    n(`SELECT COUNT(*)::int AS n FROM orders WHERE shop_id = $1`),
    n(`SELECT COUNT(*)::int AS n FROM users WHERE shop_id = $1 AND role = 'workshop'`),
  ]);
  return { orders, staff };
}

// ---------- reports ----------

// One work item per order, or per part for a split order, so each workshop is counted for its own
// share. Expects the shop id as $1. Used by the board summary and the reports.
const WORK_ITEMS = `
  SELECT o.id, o.workshop_id, o.status, o.expected_date, o.due_date, o.completed_at, o.created_at
  FROM orders o WHERE o.shop_id = $1 AND NOT EXISTS (SELECT 1 FROM order_parts p WHERE p.order_id = o.id)
  UNION ALL
  SELECT o.id, p.workshop_id, p.status, p.expected_date, o.due_date, p.completed_at, o.created_at
  FROM order_parts p JOIN orders o ON o.id = p.order_id WHERE p.shop_id = $1`;

export interface BoardSummary {
  open: number;
  overdue: number;
  review: number;
  doneThisWeek: number;
  openByWorkshop: Record<string, number>; // workshop id -> open orders or open parts
}

// The owner board's counts over every order of the shop. Definitions: open = not done (a split
// order by its overall status); review = open with no workshop; overdue = open and past its
// expected date, else its due date (same rule and day as isOverdue); done this week = finished in
// the last 7 days. `now` is a parameter so tests can move the clock.
export async function boardSummary(s: Session, now = new Date()): Promise<BoardSummary> {
  ownerOnly(s);
  const d = await db();
  const totals = await d.query<Omit<BoardSummary, "openByWorkshop">>(
    `SELECT
       COUNT(*) FILTER (WHERE status <> 'done')::int AS open,
       COUNT(*) FILTER (WHERE status <> 'done' AND COALESCE(expected_date, due_date) < $2::date)::int AS overdue,
       COUNT(*) FILTER (WHERE status <> 'done' AND workshop_id IS NULL)::int AS review,
       COUNT(*) FILTER (WHERE status = 'done' AND completed_at >= $3)::int AS "doneThisWeek"
     FROM orders WHERE shop_id = $1`,
    [s.shopId, todayOf(now), new Date(now.getTime() - 7 * 86_400_000)],
  );
  const perWs = await d.query<{ workshop_id: string; n: number }>(
    `WITH items AS (${WORK_ITEMS})
     SELECT workshop_id, COUNT(*)::int AS n FROM items WHERE status <> 'done' AND workshop_id IS NOT NULL GROUP BY workshop_id`,
    [s.shopId],
  );
  return { ...totals.rows[0], openByWorkshop: Object.fromEntries(perWs.rows.map((r) => [r.workshop_id, r.n])) };
}

export async function report(s: Session) {
  ownerOnly(s);
  const d = await db();
  const id = s.shopId;
  const perWorkshop = await d.query<{ name: string; open: number; overdue: number; done: number; avg_days: number | null }>(
    `WITH items AS (${WORK_ITEMS})
     SELECT w.name,
       COUNT(o.id) FILTER (WHERE o.status <> 'done')::int AS open,
       COUNT(o.id) FILTER (WHERE o.status <> 'done' AND COALESCE(o.expected_date, o.due_date) < CURRENT_DATE)::int AS overdue,
       COUNT(o.id) FILTER (WHERE o.status = 'done')::int AS done,
       ROUND(AVG(EXTRACT(EPOCH FROM (o.completed_at - o.created_at)) / 86400) FILTER (WHERE o.status = 'done')::numeric, 1)::float AS avg_days
     FROM workshops w LEFT JOIN items o ON o.workshop_id = w.id
     WHERE w.shop_id = $1 GROUP BY w.id, w.name, w.created_at ORDER BY w.created_at`,
    [id],
  );
  const monthly = await d.query<{ month: string; n: number }>(
    `SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS month, COUNT(*)::int AS n
     FROM orders WHERE shop_id = $1 GROUP BY 1 ORDER BY 1 DESC LIMIT 12`,
    [id],
  );
  const routing = await d.query<{ gate: string; source: string; n: number }>(
    `SELECT gate, source, COUNT(*)::int AS n FROM orders WHERE shop_id = $1 GROUP BY 1, 2`,
    [id],
  );
  const corr = await d.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM corrections WHERE shop_id = $1`, [id]);
  const total = routing.rows.reduce((a, r) => a + r.n, 0);
  const auto = routing.rows.filter((r) => r.source !== "manual" && r.gate === "auto").reduce((a, r) => a + r.n, 0);
  return {
    perWorkshop: perWorkshop.rows,
    monthly: monthly.rows.reverse(),
    total,
    autoShare: total ? auto / total : 0,
    corrections: corr.rows[0].n,
    correctionRate: total ? corr.rows[0].n / total : 0,
  };
}

export async function exportCsv(s: Session): Promise<string> {
  ownerOnly(s);
  const rows = await listOrders(s, { status: "all" });
  const head = ["number", "created", "customer", "phone", "item", "description", "workshop", "status", "job_type", "urgency", "effort", "due_date", "expected_date", "confidence", "routed_by"];
  const esc = (v: unknown) => {
    const t = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const lines = rows.map((o) =>
    [o.number, o.created_at.slice(0, 10), o.customer_name, o.customer_phone, o.item, o.description, o.parts.length ? o.parts.map((p) => p.workshop_name).join(" + ") : (o.workshop_name ?? "REVIEW"), o.status, o.job_type, o.urgency, o.effort, o.due_date, o.expected_date, o.confidence.toFixed(2), o.source]
      .map(esc)
      .join(","),
  );
  return [head.join(","), ...lines].join("\n");
}

