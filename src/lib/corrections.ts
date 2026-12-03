import "server-only";
import { buildShopModels, type Capability, type JobType, type ShopModels } from "./classifier";
import type { Db } from "./db";

// A correction is an owner action that tells the model it was wrong (see GLOSSARY.md).
// There are two kinds, and one action can be both:
// - workshop correction: the order goes to a workshop with a different capability, or leaves
//   the review queue. Retrains the routing (capability) model.
// - job-type correction: the job type changes to a different value. Retrains the job-type model.
// Choosing the same value again, or moving between two workshops with the same capability,
// is a planning decision and teaches the model nothing.

export interface CorrectionState {
  workshopId: string | null;
  capability: Capability | null;
  jobType: JobType;
}

export interface CorrectionRow {
  fromCapability: Capability | null;
  toCapability: Capability | null; // set only for a workshop correction
  jobType: JobType | null; // set only for a job-type correction
}

// The rule, pure so the demo seed applies the same one as the app.
export function correctionFor(before: CorrectionState, after: CorrectionState): CorrectionRow | null {
  const routing = after.workshopId !== null && (before.workshopId === null || before.capability !== after.capability);
  const job = before.jobType !== after.jobType;
  if (!routing && !job) return null;
  return {
    fromCapability: before.capability,
    toCapability: routing ? after.capability : null,
    jobType: job ? after.jobType : null,
  };
}

// Records the correction, if the change is one. Returns it, or null when nothing was learned.
export async function recordCorrection(
  d: Db,
  shopId: string,
  orderId: string,
  text: string,
  before: CorrectionState,
  after: CorrectionState,
): Promise<CorrectionRow | null> {
  const c = correctionFor(before, after);
  if (!c) return null;
  await d.query(
    `INSERT INTO corrections (shop_id, order_id, text, from_capability, to_capability, job_type) VALUES ($1,$2,$3,$4,$5,$6)`,
    [shopId, orderId, text, c.fromCapability, c.toCapability, c.jobType],
  );
  return c;
}

// Per-shop model cache. Every correction adds a row, so the row count is the cache version.
// The cache is per server instance; a cold instance rebuilds from the table.
const modelCache = new Map<string, { n: number; models: ShopModels }>();

// Global seed model + this shop's corrections = this shop's model.
export async function shopModels(d: Db, shopId: string): Promise<ShopModels> {
  const r = await d.query<{ text: string; to_capability: Capability | null; job_type: JobType | null }>(
    `SELECT text, to_capability, job_type FROM corrections WHERE shop_id = $1 ORDER BY id`,
    [shopId],
  );
  const hit = modelCache.get(shopId);
  if (hit && hit.n === r.rows.length) return hit.models;
  const models = buildShopModels(r.rows.map((c) => ({ text: c.text, capability: c.to_capability, jobType: c.job_type })));
  modelCache.set(shopId, { n: r.rows.length, models });
  return models;
}

// After a shop's corrections are deleted and rebuilt (demo reset), the row count alone could match.
export function forgetShopModels(shopId: string) {
  modelCache.delete(shopId);
}
