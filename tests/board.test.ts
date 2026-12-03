import { describe, expect, it } from "vitest";
import { isOverdue } from "@/lib/progress";
import { boardSummary, createOrder, getOrder, listWorkshops, signupWithGoogle, splitOrder, updateProgress } from "@/lib/repo";

// The owner board's counts, computed in SQL over every order (not a capped list).
const DAY = 86_400_000;
const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const shop = (sub: string) => signupWithGoogle({ sub, email: `${sub}@test.dev`, name: sub }, `Shop ${sub}`, "pro");
const unclear = { item: "Oak dining table", description: "one leg is loose and the top has deep scratches", skipLlm: true };
const upholstery = { item: "Armchair", description: "fabric torn, cushions sagging, new foam", skipLlm: true };

describe("board summary", () => {
  it("counts open, overdue, review and done this week", async () => {
    const owner = await shop("g-board1");
    const review = await createOrder(owner, { customerName: "R", ...unclear });
    expect(review.workshop_id).toBeNull();
    const late = await createOrder(owner, { customerName: "L", ...upholstery });
    await updateProgress(owner, late.id, { expectedDate: "2020-01-01" });
    const done = await createOrder(owner, { customerName: "D", ...upholstery });
    await updateProgress(owner, done.id, { status: "done" });

    expect(await boardSummary(owner)).toMatchObject({ open: 2, overdue: 1, review: 1, doneThisWeek: 1 });
    expect(await boardSummary(owner, new Date(Date.now() + 10 * DAY))).toMatchObject({ open: 2, overdue: 1, review: 1, doneThisWeek: 0 });
  });

  it("counts each workshop for its own part of a split order", async () => {
    const owner = await shop("g-board2");
    const ws = await listWorkshops(owner);
    const up = ws.find((w) => w.capabilities.includes("upholstery"))!.id;
    const metal = ws.find((w) => w.capabilities.includes("metal"))!.id;
    const o = await createOrder(owner, { customerName: "S", ...upholstery });
    await splitOrder(owner, o.id, metal);
    await updateProgress(owner, o.id, { status: "done", workshopId: metal });

    const { openByWorkshop } = await boardSummary(owner);
    expect(openByWorkshop[metal] ?? 0).toBe(0);
    expect(openByWorkshop[up]).toBe(1);

    await updateProgress(owner, o.id, { status: "done", workshopId: up });
    expect((await boardSummary(owner)).openByWorkshop[up] ?? 0).toBe(0);
  });

  it("does not undercount a shop with more than 500 orders", { timeout: 120_000 }, async () => {
    const owner = await shop("g-board3");
    for (let i = 0; i < 501; i++) await createOrder(owner, { customerName: `C${i}`, ...upholstery });
    expect((await boardSummary(owner)).open).toBe(501);
  });

  it("agrees with the overdue mark on the order row for the same day", async () => {
    const owner = await shop("g-board4");
    const o = await createOrder(owner, { customerName: "T", ...upholstery });
    await updateProgress(owner, o.id, { expectedDate: isoDay(Date.now() + DAY) });
    const row = (await getOrder(owner, o.id))!;
    for (const now of [new Date(), new Date(Date.now() + 3 * DAY)]) {
      expect((await boardSummary(owner, now)).overdue, now.toISOString()).toBe(isOverdue(row, now) ? 1 : 0);
    }
    expect(isOverdue(row, new Date(Date.now() + 3 * DAY))).toBe(true);
  });
});
