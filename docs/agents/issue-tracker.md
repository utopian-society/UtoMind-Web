# Issue tracker: Local Markdown

Working issues and specs live in the Git-ignored `.scratch/`, with one directory per feature. Record shipped decisions and compatibility requirements in the relevant version handoff under `docs/releases/` so they are available from a fresh clone.

## Conventions

- **Spec:** `.scratch/<feature-slug>/spec.md`.
- **Tickets:** `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, one file per ticket.
- **Triage:** Record the ticket's state in a `Status:` line near the top. Use the values in [Triage labels](triage-labels.md).
- **Comments:** Append conversation history under `## Comments` at the bottom of the ticket.

## Publish or fetch

- **Publish:** Write the spec or ticket to its path above, creating directories as needed.
- **Fetch:** Read the referenced file. If given only a ticket number, resolve it within the relevant feature directory.

## Wayfinding operations

- **Map:** `.scratch/<effort>/map.md`, holding Notes, Decisions-so-far, and Fog.
- **Child ticket:** `.scratch/<effort>/issues/<NN>-<slug>.md`, numbered from `01`, with the question in the body. Record `Type:` as `research`, `prototype`, `grilling`, or `task`. Wayfinding tickets use `claimed` and `resolved` as `Status:` values.
- **Blocking:** Use a `Blocked by: NN, NN` line near the top. A ticket is unblocked when every listed blocker is `resolved`.
- **Frontier:** Take the lowest-numbered ticket that is unclaimed, unresolved, and unblocked.
- **Claim:** Save `Status: claimed` before starting work.
- **Resolve:** Add the answer under `## Answer`, set `Status: resolved`, and append a summary and link to Decisions-so-far in `map.md`.
