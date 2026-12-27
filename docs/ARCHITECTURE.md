# Architecture

## Principle: live federation, not a clinical-trial mirror

The core artifact is a Realm—a set of source contracts, typed virtual nodes, declarative joins,
handlers, views, Lenses and a Skill. The first version keeps only tiny authored disease-query
examples. Clinical trial and publication records are fetched when a query demands them and are
rolled back after the scoped read.

```text
Browser app
    │ invokes named Lens (typed args)
    ▼
trial-landscape Lens ─────── presentation + deterministic signals
    │ queries named node view
    ▼
DiseaseTrialRuns view ────── reusable disease → run selection
    │ Virtual Cypher
    ▼
DiseaseScope ─HAS_TRIAL_SEARCH→ TrialSearchRun
                                      ├─RETURNED→ ClinicalTrial
                                      └─HAS_COVERAGE→ TrialCoverage
```

Selected detail is independently bounded:

```text
trial-detail Lens → TrialProtocol view
  → ClinicalTrial ─HAS_CURRENT_DETAIL→ TrialDetail
                                      ├─DECLARES_OUTCOME→ TrialOutcome
                                      └─CITES_REFERENCE→ TrialReference
                                                               │ batched PMIDs
                                                               └─RESOLVES_TO→ Publication
```

## Why both views and Lenses

A node view preserves identity and therefore composes as a label in another Virtual Cypher query.
It is the reusable “which nodes?” boundary. A Lens is a named program: it can run the view, apply
deterministic rules that are awkward in Cypher, build coverage-aware response JSON, and present a
stable application contract.

Tabular views remain useful for direct reports. They are terminal because scalar projections do
not preserve a traversable node identity.

## Runtime sequence

For a disease landscape request:

1. The Lens maps a familiar disease alias to a transparent source expression. Unknown diseases
   remain valid literal scopes.
2. Its query references `DiseaseTrialRuns` with the expression as a view parameter.
3. The view expander inlines the node-view body before Virtual Cypher planning.
4. The planner sees `HAS_TRIAL_SEARCH`, invokes `searchByDisease`, and temporarily materializes the
   run plus declared `RETURNED` and `HAS_COVERAGE` children.
5. The scoped query returns scalar fields; temporary nodes and relationships are rolled back.
6. The Lens filters requested phase/country/status values, creates conservative signals and emits
   the public response contract.

Source errors throw. They become typed execution/source failures at the host boundary, not a zero
count.

A host accepts at most 1 MiB from one call and stops it after 90 seconds. `searchByDisease`
therefore reads the most recently updated trials first, up to 100 at a time, and stops itself at
950,000 bytes of result or about 3 MB read from the registry. The second stands in for time,
because a function's clock stands still during a call: on a busy machine reading takes about 10
seconds per MB, and the result 35. Each request counts as another 30,000 bytes, for the 0.3 seconds it
takes, which also keeps a call near 100 requests (the host allows 256). It returns what it read with coverage `PARTIAL_LIMIT`, the
registry's total and the number missing. That is roughly 250 to 700 trials: records with many sites
are the larger ones. Several diseases in one call each get an even share of the limits still left;
when a call names too many, the last ones are not read and their coverage says so. A caller's own `maxPages` produces `PARTIAL_PAGE_CAP`.

## What is persisted

- Realm definitions, and the handlers the host builds from `wasm/handlers.ts` at install.
- Optional tiny authored `DiseaseScope` examples.
- Host caches for bounded source calls, according to policy.
- A future Watch may retain a compact answer snapshot/diff with source identities.

What is not persisted by this Realm: the ClinicalTrials.gov corpus, PubMed corpus, raw participant
data, article full text, or every historical version of every trial.

## Current host dependencies

- Realm loading for types, APIs, producers, views, Lenses and Skills.
- TypeScript handlers run as WebAssembly, with the realm's APIs as their gateway;
- staged Virtual Cypher with `brings`, batch keys, cache and cost buckets;
- named-view expansion before Virtual Cypher planning;
- Lens presentation and the authenticated headless invocation endpoint.

The demo HTML resides in a user workspace pending
[`embabel/me#563`](https://github.com/embabel/me/issues/563). A genuinely anonymous public service
also needs a deployment façade with abuse controls; authentication behavior is a host concern, not
embedded in the Realm.

