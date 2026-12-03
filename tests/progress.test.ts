import { beforeAll, describe, expect, it } from "vitest";
import type { Session } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { overallOf } from "@/lib/progress";
import { createOrder, getOrder, listOrders, listWorkshops, signupWithGoogle, splitOrder, updateProgress } from "@/lib/repo";
import { DEMO } from "@/lib/seed";

// The overall progress of an order split across two workshops, from its parts.
const part = (status: "not_started" | "in_progress" | "done", expectedDate: string | null = null, completedAt: string | null = null) => ({
  status,
  expectedDate,
  completedAt: completedAt ? new Date(completedAt) : null,
});

describe("overall progress of a split order", () => {
  it("is done only when every part is, finished when the last part finished", () => {
    const o = overallOf([part("done", null, "2026-11-05T09:00:00Z"), part("done", null, "2026-11-03T10:00:00Z")]);
    expect(o.status).toBe("done");
    expect(o.completedAt?.toISOString()).toBe("2026-11-05T09:00:00.000Z");
  });

  it("is in progress while any part is started and not all are done", () => {
    expect(overallOf([part("done", null, "2026-11-05T09:00:00Z"), part("not_started")])).toEqual({ status: "in_progress", expectedDate: null, completedAt: null });
    expect(overallOf([part("in_progress"), part("not_started")]).status).toBe("in_progress");
  });

  it("is not started while no part is", () => {
    expect(overallOf([part("not_started"), part("not_started")]).status).toBe("not_started");
  });

  it("is expected when the last part is expected, and has no date when no part has one", () => {
    expect(overallOf([part("in_progress", "2026-11-10"), part("in_progress", "2026-11-02")]).expectedDate).toBe("2026-11-10");
    expect(overallOf([part("in_progress", "2026-11-10"), part("not_started")]).expectedDate).toBe("2026-11-10");
    expect(overallOf([part("in_progress"), part("not_started")]).expectedDate).toBeNull();
  });
});

describe("the demo shop", () => {
  it("shows its split orders the way the app would derive them", async () => {
    await getDb(); // seeds the demo shop
    const owner: Session = { uid: "demo-owner", shopId: DEMO.shopId, role: "owner", workshopId: null, name: "Demo owner" };
    const split = (await listOrders(owner, { status: "all" })).filter((o) => o.parts.length);
    expect(split.length).toBeGreaterThanOrEqual(4);
    for (const o of split) {
      const want = overallOf(
        o.parts.map((p) => ({ status: p.status, expectedDate: p.expected_date, completedAt: p.completed_at ? new Date(p.completed_at) : null })),
      );
      expect({ status: o.status, expected: o.expected_date, completed: o.completed_at }, `order #${o.number}`).toEqual({
        status: want.status,
        expected: want.expectedDate,
        completed: want.completedAt?.toISOString() ?? null,
      });
    }
  });
});

describe("a split order in the app", () => {
  let owner: Session;
  let ids: { up: string; metal: string };
  let id: string;

  beforeAll(async () => {
    owner = await signupWithGoogle({ sub: "g-dora", email: "d@test.dev", name: "Dora" }, "Shop D", "pro");
    const ws = await listWorkshops(owner);
    const find = (cap: string) => ws.find((w) => w.capabilities.includes(cap as never))!.id;
    ids = { up: find("upholstery"), metal: find("metal") };
    const o = await createOrder(owner, { customerName: "S1", item: "Armchair", description: "fabric torn, cushions sagging, new foam", skipLlm: true });
    expect(o.workshop_id).toBe(ids.up);
    id = o.id;
    await splitOrder(owner, id, ids.metal, "weld the armrest");
  });

  it("is expected when its last part is, and loses the date when both parts clear theirs", async () => {
    await updateProgress(owner, id, { expectedDate: "2030-01-10", workshopId: ids.metal });
    await updateProgress(owner, id, { expectedDate: "2030-01-05", workshopId: ids.up });
    expect((await getOrder(owner, id))!.expected_date).toBe("2030-01-10");
    await updateProgress(owner, id, { expectedDate: null, workshopId: ids.metal });
    await updateProgress(owner, id, { expectedDate: null, workshopId: ids.up });
    expect((await getOrder(owner, id))!.expected_date).toBeNull();
  });

  it("a workshop finishing its part leaves the order in progress", async () => {
    await updateProgress(owner, id, { status: "done", workshopId: ids.metal });
    expect((await getOrder(owner, id))!.status).toBe("in_progress");
  });

  it("is finished when its last part finished", async () => {
    await updateProgress(owner, id, { status: "done", workshopId: ids.up });
    const o = (await getOrder(owner, id))!;
    expect(o.status).toBe("done");
    const last = o.parts.map((p) => p.completed_at!).sort().at(-1);
    expect(o.completed_at).toBe(last);
  });
});
