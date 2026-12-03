import { describe, expect, it } from "vitest";
import { adjudicate, LlmFailed, type Llm } from "@/lib/classifier/llm";
import type { RoutingDecision } from "@/lib/classifier/types";

// The optional LLM check for review-queue requests, tested with a fake adapter in place of the API.
const text = "Old garden chair. The paint is flaking and the seat springs poke through";
const review: RoutingDecision = {
  capability: null,
  secondary: null,
  confidence: 0.41,
  margin: 0.05,
  gate: "review",
  source: "rules+model",
  probabilities: { carpentry: 0.1, upholstery: 0.41, finishing: 0.36, metal: 0.13 },
  evidence: [],
  reason: "Too close to call between Upholstery and Polish & Paint.",
};
const all = ["carpentry", "upholstery", "finishing", "metal"] as const;
const answer = (s: string): Llm => async () => s;
const json = (capability: string, quote: string) => answer(JSON.stringify({ capability, quote }));

describe("LLM check", () => {
  it("routes with a word-for-word quote, flagged for a check", async () => {
    const r = await adjudicate(text, review, [...all], json("upholstery", "seat springs poke through"));
    expect(r).toMatchObject({ capability: "upholstery", gate: "check", source: "llm", llmQuote: "seat springs poke through" });
    expect(r.reason).toBe('Routed by the LLM, citing: "seat springs poke through".');
  });

  it("ignores an answer whose quote is not in the request", async () => {
    const r = await adjudicate(text, review, [...all], json("upholstery", "the cushion is torn"));
    expect(r).toMatchObject({ capability: null, gate: "review", source: "rules+model" });
    expect(r.reason).toBe(`${review.reason} The LLM's citation was not in the request, so it was ignored.`);
  });

  it("keeps the order in review when the LLM is unsure or picks a workshop the shop lacks", async () => {
    const unsure = await adjudicate(text, review, [...all], json("unclear", ""));
    expect(unsure).toMatchObject({ gate: "review", reason: `${review.reason} The LLM also found it unclear.` });
    const missing = await adjudicate(text, review, ["carpentry", "finishing"], json("upholstery", "seat springs poke through"));
    expect(missing).toMatchObject({ gate: "review", reason: `${review.reason} The LLM picked a workshop this shop does not have.` });
  });

  it("reads JSON wrapped in prose, and treats a reply without JSON as unavailable", async () => {
    const wrapped = await adjudicate(text, review, [...all], answer('Sure: {"capability": "finishing", "quote": "paint is flaking"} Hope that helps.'));
    expect(wrapped).toMatchObject({ capability: "finishing", gate: "check" });
    const garbage = await adjudicate(text, review, [...all], answer("I cannot help with that."));
    expect(garbage).toMatchObject({ gate: "review", reason: `${review.reason} (LLM check unavailable)` });
  });

  it("names the HTTP status when the API call fails", async () => {
    const failing: Llm = async () => {
      throw new LlmFailed(529);
    };
    expect((await adjudicate(text, review, [...all], failing)).reason).toBe(`${review.reason} (LLM check failed: HTTP 529)`);
  });

  it("is never asked about an order that is not in review, or when there is no LLM", async () => {
    let calls = 0;
    const counting: Llm = async () => {
      calls++;
      return "{}";
    };
    const auto = { ...review, gate: "auto" as const, capability: "upholstery" as const };
    expect(await adjudicate(text, auto, [...all], counting)).toBe(auto);
    expect(calls).toBe(0);
    expect(await adjudicate(text, review, [...all], null)).toBe(review);
  });
});
