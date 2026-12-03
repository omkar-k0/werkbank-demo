import { CAPABILITIES, type Capability } from "../classifier/types";
import { translate, type Locale, type MsgKey } from "./index";

// Routing reasons are written in English by the classifier and stored as plain text.
// To show them in German, each known template is matched here and re-rendered; anything
// unrecognised is shown as stored. (Order history no longer needs this: see src/lib/history.ts.)
// tests/i18n.test.ts feeds the real generators through these so a changed
// English template cannot silently stop translating.

const esc = (s: string) => s.replace(/[.*+?^${}()[\]\\|]/g, "\\$&");

const ENGLISH_CAP = Object.fromEntries(CAPABILITIES.map((c) => [translate("en", `cap.${c}`), c])) as Record<string, Capability>;
const CAP_ALT = Object.keys(ENGLISH_CAP).map(esc).join("|");

// Builds a global regex from an English template: {a} / {b} match a capability
// label, other placeholders match free text.
function pattern(key: MsgKey, slots: Record<string, string>): RegExp {
  const src = esc(translate("en", key)).replace(/\\\{(\w+)\\\}/g, (_, name) => `(?<${name}>${slots[name] ?? ".+?"})`);
  return new RegExp(src, "g");
}

const capSlots = { a: CAP_ALT, b: CAP_ALT };

const REASONS: [MsgKey, Record<string, string>][] = [
  ["reason.noWords", {}],
  ["reason.disagree", capSlots],
  ["reason.clear", capSlots],
  ["reason.probably", capSlots],
  ["reason.close", capSlots],
  ["reason.noWorkshop", capSlots],
  ["reason.llmUnclear", {}],
  ["reason.llmNoWorkshop", {}],
  ["reason.llmBadQuote", {}],
  ["reason.llmUnavailable", {}],
  ["reason.llmFailed", { code: "\\d+" }],
  ["reason.llmRouted", { quote: ".*" }],
];

export function localizeReason(locale: Locale, reason: string): string {
  if (locale === "en") return reason;
  let out = reason;
  for (const [key, slots] of REASONS) {
    out = out.replace(pattern(key, slots), (...args) => {
      const last = args[args.length - 1];
      const g = (typeof last === "object" ? last : {}) as Record<string, string>; // groups exist only when the template has placeholders
      const params: Record<string, string> = { ...g };
      for (const k of ["a", "b"]) if (g[k]) params[k] = translate(locale, `cap.${ENGLISH_CAP[g[k]]}`);
      return translate(locale, key, params);
    });
  }
  return out;
}
