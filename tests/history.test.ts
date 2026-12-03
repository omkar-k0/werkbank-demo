import { beforeAll, describe, expect, it } from "vitest";
import type { Session } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { renderEvent, renderRow, type HistoryEvent } from "@/lib/history";
import { createOrder, listWorkshops, orderEvents, reassign, signupWithGoogle, splitOrder, updateProgress } from "@/lib/repo";

// One sample per history line. Typed so a new key without a sample fails the type check.
type Samples = { [K in HistoryEvent["key"]]: Extract<HistoryEvent, { key: K }>["params"] };
const SAMPLES: Samples = {
  "event.review": { conf: 0.4 },
  "event.routed": { ws: "Metallbau (Metalwork)", source: "rules+model", conf: 0.997 },
  "event.routedCheck": { ws: "Polsterei", source: "rules+model", conf: 0.7 },
  "event.status": { status: "in_progress" },
  "event.dateSet": { date: "2026-11-03" },
  "event.dateCleared": {},
  "event.moved": { ws: "Lackiererei (Polish & Paint)", learns: true },
  "event.assigned": { ws: "Schreinerei (Carpentry)", learns: false },
  "event.jobType": { job: "custom", learns: true },
  "event.emailed": { email: "demo@werkbank.app" },
  "event.split": { ws: "Polsterei (Upholstery)" },
  "event.unsplit": { ws: "Metallbau (Metalwork)" },
  "event.partStatus": { ws: "Polsterei (Upholstery)", status: "done" },
  "event.partDateSet": { ws: "Polsterei (Upholstery)", date: "2026-11-03" },
  "event.partDateCleared": { ws: "Polsterei (Upholstery)" },
};
const events = Object.entries(SAMPLES).map(([key, params]) => ({ key, params }) as HistoryEvent);

describe("history lines", () => {
  it("every line renders in English and German with nothing left unfilled", () => {
    for (const e of events) {
      const en = renderEvent("en", e);
      const de = renderEvent("de", e);
      expect(en, e.key).not.toMatch(/[{}]|undefined/);
      expect(de, e.key).not.toMatch(/[{}]|undefined/);
      expect(de, e.key).not.toBe(en);
    }
  });

  it("renders the known lines word for word", () => {
    const r = (locale: "en" | "de", e: HistoryEvent) => renderEvent(locale, e);
    expect(r("en", { key: "event.status", params: { status: "in_progress" } })).toBe("Status set to in progress");
    expect(r("de", { key: "event.status", params: { status: "in_progress" } })).toBe("Status gesetzt auf In Arbeit");
    expect(r("en", { key: "event.moved", params: { ws: "Lackiererei", learns: true } })).toBe("Moved to Lackiererei (the model learns from this)");
    expect(r("de", { key: "event.moved", params: { ws: "Lackiererei", learns: true } })).toBe("Verschoben nach Lackiererei (das Modell lernt daraus)");
    expect(r("en", { key: "event.assigned", params: { ws: "Polsterei", learns: false } })).toBe("Assigned to Polsterei");
    expect(r("de", { key: "event.routedCheck", params: { ws: "Polsterei", source: "rules+model", conf: 0.7 } })).toBe(
      "An Polsterei zugewiesen per rules+model (70% Sicherheit, zur Kontrolle markiert)",
    );
    expect(r("en", { key: "event.routed", params: { ws: "Metalwork", source: "rules+model", conf: 0.997 } })).toBe(
      "Routed to Metalwork by rules+model (99%+ confidence)",
    );
    expect(r("de", { key: "event.jobType", params: { job: "custom", learns: true } })).toBe("Auftragsart gesetzt auf Sonderanfertigung (das Modell lernt daraus)");
    expect(r("de", { key: "event.partStatus", params: { ws: "Polsterei", status: "done" } })).toBe("Polsterei: Status gesetzt auf Erledigt");
  });
});

describe("an order's history in the app", () => {
  let owner: Session;
  let ws: { id: string; name: string; capabilities: string[] }[];
  const find = (cap: string) => ws.find((w) => w.capabilities.includes(cap))!;

  beforeAll(async () => {
    owner = await signupWithGoogle({ sub: "g-ella", email: "e@test.dev", name: "Ella" }, "Shop E", "pro");
    ws = await listWorkshops(owner);
  });

  it("stores each line as a key and values, with the English line as detail", async () => {
    const o = await createOrder(owner, { customerName: "H1", item: "Armchair", description: "fabric torn, cushions sagging, new foam", skipLlm: true });
    await splitOrder(owner, o.id, find("metal").id);
    await updateProgress(owner, o.id, { status: "done", workshopId: find("metal").id });

    const last = (await orderEvents(owner, o.id)).at(-1)!;
    expect(last.key).toBe("event.partStatus");
    expect(last.params).toEqual({ ws: "Metalwork", status: "done" });
    expect(last.detail).toBe("Metalwork: status set to done");
    expect(renderRow("de", last)).toBe("Metalwork: Status gesetzt auf Erledigt");
  });

  it("a move that teaches the model says so in both languages", async () => {
    const o = await createOrder(owner, { customerName: "H2", item: "Armchair", description: "torn fabric, new foam", skipLlm: true });
    await reassign(owner, o.id, find("carpentry").id);

    const last = (await orderEvents(owner, o.id)).at(-1)!;
    expect(last.params).toEqual({ ws: "Carpentry", learns: true });
    expect(renderRow("en", last)).toBe("Moved to Carpentry (the model learns from this)");
    expect(renderRow("de", last)).toBe("Verschoben nach Carpentry (das Modell lernt daraus)");
  });

  it("a line written before this change shows its stored text in both languages", async () => {
    const o = await createOrder(owner, { customerName: "H3", item: "Sofa", description: "torn fabric", skipLlm: true });
    const d = await getDb();
    await d.query(`INSERT INTO order_events (order_id, shop_id, actor, kind, detail) VALUES ($1,$2,'Ella','status','Status set to done')`, [o.id, owner.shopId]);

    const last = (await orderEvents(owner, o.id)).at(-1)!;
    expect(last.key).toBeNull();
    expect(renderRow("en", last)).toBe("Status set to done");
    expect(renderRow("de", last)).toBe("Status set to done");
  });
});
