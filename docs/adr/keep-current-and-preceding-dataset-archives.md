---
date: 2026-11-30
---

# Keep current and preceding dataset archives

## Status

Accepted.
Amends [recovery](recover-complete-worker-and-dataset-publications.md) and [delta bases](start-from-a-bundled-directory-archive-and-catch-up-through-deltas.md).

## Context

Superseded imports and archives occupy R2.
Worker versions capture bindings, while D1 and R2 have independent lifetimes.
[Cloudflare Worker versions](https://developers.cloudflare.com/workers/versions-and-deployments/)

## Decision

Keep the collection base SQLite, main's production bundle, and the selected publication bundle in the control bucket.
Keep source originals, provenance, and publication records.
Keep delivery files for both served datasets and preparation, plus each shipped app's native archive.
The preceding dataset has the last distinct D1 and manifest bindings that served 100 percent of traffic.
Recover only to versions with the current or preceding bindings.
Generate deltas from shipped app bases and the production pin.

## Alternatives

Keeping every publication preserves fixed URLs and older recovery targets at ongoing storage cost.

## Consequences

Clients without a delta download the current complete archive.
Retired file URLs return 404 at the origin.
Revisit the window if a recovery drill needs a third dataset generation.

## Confirmation

Recompute the deletion list under the publication concurrency group after a successful deployment.
Require approval for its exact keys and check every protected reference before deletion.
Check downloads, native updates, recovery files, retired URLs, and bucket totals.
