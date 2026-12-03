import { beforeAll, describe, expect, it } from "vitest";
import type { Session } from "@/lib/auth";
import { renderRow } from "@/lib/history";
import { JOB_TYPES, type JobType } from "@/lib/classifier";
import {
  BadRequest,
  createOrder,
  createWorkshop,
  createWorkshopUser,
  Forbidden,
  listWorkshops,
  login,
  orderEvents,
  preview,
  reassign,
  setJobType,
  signupWithGoogle,
} from "@/lib/repo";

// A correction is an owner action that tells the model it was wrong. See GLOSSARY.md.
// Runs against an in-memory PGlite Postgres (NODE_ENV=test).
let owner: Session;

beforeAll(async () => {
  owner = await signupWithGoogle({ sub: "g-cora", email: "c@test.dev", name: "Cora" }, "Shop C", "pro");
});

describe("job-type correction", () => {
  it("retrains the job-type model but not the routing model", async () => {
    const item = "Armchair";
    const description = "the fabric is torn and the cushions need new foam, please reupholster";
    const o = await createOrder(owner, { customerName: "D1", item, description, skipLlm: true });
    expect(o.workshop_id).toBeTruthy();
    const before = await preview(owner, item, description);
    const other = JOB_TYPES.find((j) => j !== o.job_type)!;

    await setJobType(owner, o.id, other);

    const after = await preview(owner, item, description);
    expect(after.routing.probabilities).toEqual(before.routing.probabilities);
    const moved =
      after.labels.jobType === other ||
      (after.labels.jobType === before.labels.jobType && after.labels.jobTypeConfidence < before.labels.jobTypeConfidence);
    expect(moved).toBe(true);
  });
});

describe("not a correction", () => {
  it("choosing the same workshop or the same job type again records nothing", async () => {
    const item = "Garden bench";
    const description = "the iron frame is rusty and one weld is broken";
    const o = await createOrder(owner, { customerName: "D2", item, description, skipLlm: true });
    expect(o.workshop_id).toBeTruthy();
    const before = await preview(owner, item, description);
    const events = (await orderEvents(owner, o.id)).length;

    await reassign(owner, o.id, o.workshop_id!);
    await setJobType(owner, o.id, o.job_type);

    expect((await orderEvents(owner, o.id)).length).toBe(events);
    const after = await preview(owner, item, description);
    expect(after.routing.probabilities).toEqual(before.routing.probabilities);
    expect(after.labels.jobTypeConfidence).toBe(before.labels.jobTypeConfidence);
  });

  it("moving between two workshops with the same capability teaches nothing", async () => {
    const item = "Sofa";
    const description = "torn fabric and sagging cushions, needs new foam";
    const o = await createOrder(owner, { customerName: "D3", item, description, skipLlm: true });
    expect(o.capability).toBeTruthy();
    const twin = await createWorkshop(owner, "Second bench", [o.capability!]);
    const before = await preview(owner, item, description);

    await reassign(owner, o.id, twin);

    const after = await preview(owner, item, description);
    expect(after.routing.probabilities).toEqual(before.routing.probabilities);
    const last = (await orderEvents(owner, o.id)).at(-1)!;
    expect(last.detail).toBe("Moved to Second bench");
  });
});

describe("workshop correction", () => {
  it("assigning an order from the review queue retrains routing but not the job type", async () => {
    const item = "Oak dining table";
    const description = "one leg is loose and the top has deep scratches";
    const o = await createOrder(owner, { customerName: "D4", item, description, skipLlm: true });
    expect(o.workshop_id).toBeNull(); // in the review queue
    const carpentry = (await listWorkshops(owner)).find((w) => w.capabilities.includes("carpentry"))!;
    const before = await preview(owner, item, description);

    await reassign(owner, o.id, carpentry.id);

    const after = await preview(owner, item, description);
    expect(after.routing.probabilities.carpentry).toBeGreaterThan(before.routing.probabilities.carpentry);
    expect(after.labels.jobTypeConfidence).toBe(before.labels.jobTypeConfidence);
    const last = (await orderEvents(owner, o.id)).at(-1)!;
    expect(last.detail).toBe(`Assigned to ${carpentry.name} (the model learns from this)`);
  });
});

describe("who may correct", () => {
  it("rejects an unknown job type and refuses workshop staff", async () => {
    const o = await createOrder(owner, { customerName: "D5", item: "Armchair", description: "torn fabric, needs new foam", skipLlm: true });
    await expect(setJobType(owner, o.id, "teleport" as JobType)).rejects.toBeInstanceOf(BadRequest);

    await createWorkshopUser(owner, o.workshop_id!, "Pia", "pia.shopc", "password-p");
    const staff = (await login("pia.shopc", "password-p"))!;
    await expect(setJobType(staff, o.id, "custom")).rejects.toBeInstanceOf(Forbidden);
  });
});

describe("history line", () => {
  it("the job-type line from the real generator translates to German", async () => {
    const o = await createOrder(owner, { customerName: "D6", item: "Armchair", description: "torn fabric, needs new foam", skipLlm: true });
    const [target, de] = o.job_type === "custom" ? ["repair", "Reparatur"] : ["custom", "Sonderanfertigung"];
    await setJobType(owner, o.id, target as JobType);
    const row = (await orderEvents(owner, o.id)).at(-1)!;

    expect(row.detail).toBe(`Job type set to ${target} (the model learns from this)`);
    expect(renderRow("de", row)).toBe(`Auftragsart gesetzt auf ${de} (das Modell lernt daraus)`);
  });
});
