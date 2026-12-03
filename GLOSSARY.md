# Glossary

Domain terms for Werkbank. Code, tests, issues and docs use these words with these meanings.

## Shop

One furniture business using Werkbank, with its own workshops, orders and model. The public **demo shop** "Lindenholz Möbel" is fictional.
_Avoid_: "tenant", "account", "customer" when you mean the shop inside the software.

## Workshop

A room or team inside a shop that does the work, with its own staff logins. A shop names its workshops freely and maps each one onto one or more capabilities.
_Avoid_: "section", "department".

## Capability

A kind of work the classifier routes requests to, such as carpentry or upholstery. There are four: carpentry, upholstery, finishing and metal, each with seed training data.
_Avoid_: "category", "section", "workshop" (several workshops can share a capability).

## Correction

An owner action that tells a shop's model it was wrong. Each correction is stored as a training example that counts 4 times as much as a synthetic seed example, for that shop only. There are two kinds, and one action can be both:

- **Workshop correction**: the owner moves an order to a workshop with a different capability, or assigns an order out of the review queue. It retrains the routing (capability) model.
- **Job-type correction**: the owner changes an order's job type to a different value. It retrains only the job-type model.

Choosing the same workshop or job type again, or moving an order between two workshops with the same capability, is a planning decision, not a correction. Splitting an order is not a correction either.

The rule lives in `src/lib/corrections.ts` (`correctionFor`); the demo seed uses the same function.
_Avoid_: "feedback" or "training" for the single owner action; "reassignment" when you mean a workshop correction (not every reassignment is one).

## Part

One workshop's share of an order that is split across two workshops (at most two, working in parallel). Each part has its own status, expected date, note and finish time. The main workshop's part is the **primary** part. An order that is not split has no parts: its progress is on the order itself.
_Avoid_: "sub-order", "task".

## Order progress

An order's status (not started, in progress, done), expected date and finish time. For a split order it is derived from its parts: done only when every part is, expected when the last part is expected (no date if no part has one), finished when the last part finished. A workshop user sees their own part's progress in place of the overall result. A workshop still has an order **open** while its own part (or the unsplit order) is not done.
An order is **overdue** when it is open and past its expected date, else its due date (UTC days).

The rules live in `src/lib/progress.ts` (`overallOf`, `isOverdue`); the demo seed uses the same function, and the owner board's counts (`boardSummary` in `src/lib/repo.ts`) apply the same definitions in SQL.

## History

The list of lines on an order page that says what happened to the order and who did it: routed, moved, status and date changes, split, email sent. Each line is stored as a message key plus its values and rendered in the reader's language; the English line is also kept in `detail` for the API. Lines written before this existed have only `detail` and show as stored.

The line types live in `src/lib/history.ts` (`HistoryEvent`).
_Avoid_: "log", "audit trail" (nothing here is tamper-proof).
