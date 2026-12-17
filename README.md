# flags

[![CI](https://github.com/Lii/flags/actions/workflows/ci.yml/badge.svg)](https://github.com/Lii/flags/actions/workflows/ci.yml)

A feature flag service: ship code dark, turn it on for staff, then 1%, 10% and everyone, and turn it off in one click if something breaks. Targeting rules, sticky percentage rollouts, segments, prerequisites, optimistic concurrency, an audit log of every change, and an SDK that evaluates locally and picks up changes over server-sent events within milliseconds. TypeScript on Node's built-in SQLite, with no runtime dependencies.

```ts
import { FlagClient } from "./src/client";

const flags = new FlagClient("https://flags.internal", { sdkKey: process.env.FLAGS_SDK_KEY });
await flags.start();

if (flags.variation("new-checkout", { key: user.id, plan: user.plan, country: user.country }, false)) {
  return renderNewCheckout();
}
```

## What a flag looks like

```json
{
  "on": true,
  "variations": [false, true],
  "offVariation": 0,
  "targets": [{ "variation": 1, "values": ["user-ada", "user-grace"] }],
  "rules": [
    {
      "id": "staff",
      "clauses": [{ "attribute": "email", "op": "endsWith", "values": ["@acme.com"] }],
      "serve": { "variation": 1 }
    },
    {
      "id": "beta-segment",
      "clauses": [{ "attribute": "", "op": "segmentMatch", "values": ["beta-testers"] }],
      "serve": { "rollout": { "weights": [50000, 50000] } }
    }
  ],
  "fallthrough": { "rollout": { "weights": [90000, 10000] } },
  "prerequisites": [{ "key": "payments-v2", "variation": 1 }]
}
```

Evaluation goes in a fixed order, and every answer comes with the reason for it:

1. **Off**: the flag serves its off variation. Reason `OFF`.
2. **Prerequisites**: each must be on and serving the required variation, or this flag serves its off variation. Reason `PREREQUISITE_FAILED`, naming the one that failed.
3. **Targets**: users listed by key. Reason `TARGET_MATCH`.
4. **Rules**: the first rule whose clauses all match. Reason `RULE_MATCH`, with the rule's index and id.
5. **Fallthrough**: everyone else. Reason `FALLTHROUGH`.

Clauses support `in`, `startsWith`, `endsWith`, `contains`, `matches` (regular expressions), the four numeric comparisons, `before` and `after` for dates, `semVerEqual`, `semVerLessThan` and `semVerGreaterThan` for app versions, and `segmentMatch`. Any clause can be negated. A list attribute matches if any element does. A missing attribute never matches, negated or not, so "country is not US" does not quietly include users whose country is unknown.

## Rollouts that stay put

A user's place in a rollout is `murmur3(flagKey + salt + userKey) mod 100000`, so it needs no storage and is the same on every server and SDK. Weights are in thousandths of a percent and are walked in order, which gives the property that makes gradual rollouts safe: **raising a variation's weight only moves users into it**. Everyone who had the feature at 5% still has it at 10%. A test walks 5,000 users through 1%, 5%, 10%, 25%, 50% and 100% and checks that nobody ever loses it.

- `bucketBy` buckets by another attribute, so every user at a company gets the same answer.
- Changing the flag's `salt` reshuffles who is in the rollout, for when you need a fresh sample.
- The hash is checked against the reference MurmurHash3 values, and a test checks that 100,000 users spread evenly across buckets.

## Changing flags safely

- **Optimistic concurrency.** `PUT` with `If-Match: <version>` fails with 412 if someone else changed the flag since you read it, instead of silently overwriting their change. `If-None-Match: *` only creates.
- **Validation.** Out-of-range variations, weights that don't add up to 100%, unknown operators, broken regular expressions, duplicate rule ids, missing prerequisites and prerequisite cycles are all rejected with a message that says what is wrong.
- **Dependencies.** A flag that another flag depends on cannot be deleted.
- **Audit log.** Every change records who made it (from the `X-Actor` header), when, and the flag before and after, in the same transaction as the change itself.

## How SDKs stay current

`GET /sdk/stream` is a server-sent events stream: one `put` event with every flag and segment, then a `patch` event for each change. The SDK keeps the flags in memory and evaluates them locally, so checking a flag costs no network call, and if the server goes away the app keeps running on the last flags it saw. When the stream drops, the SDK reconnects with exponential backoff and jitter, and the fresh `put` catches it up on anything it missed. A test drops every stream, changes a flag, and checks that the SDK reconnects and sees it.

The SDK also counts how often each variation was served (`takeCounts()`), which is what an experiment needs to report exposures.

## HTTP API

| Method | Path | Key | Notes |
| --- | --- | --- | --- |
| `GET` | `/flags`, `/flags/:key` | admin | `ETag` is the version |
| `PUT` | `/flags/:key` | admin | `If-Match`, `If-None-Match: *`, `X-Actor` |
| `DELETE` | `/flags/:key` | admin | 409 if another flag depends on it |
| `GET` `PUT` `DELETE` | `/segments`, `/segments/:key` | admin | as for flags |
| `GET` | `/audit?kind=&key=&limit=` | admin | newest first |
| `POST` | `/evaluate` | SDK | `{ context, flags? }`: for clients that should not see the rules |
| `GET` | `/sdk/flags` | SDK | everything, for local evaluation |
| `GET` | `/sdk/stream` | SDK | server-sent events |

Keys are sent as `Authorization: Bearer <key>` and compared in constant time. The SDK key can read and evaluate but not change anything.

## Run it

```sh
npm install
FLAGS_ADMIN_KEY=... FLAGS_SDK_KEY=... npm start   # http://localhost:7070
npm test
```

`DATABASE_PATH` sets the SQLite file (default `flags.db`).

## Layout

```
src/hash.ts     MurmurHash3, bucketing and weighted picks
src/flag.ts     the flag model, evaluation, operators, semantic versions, validation
src/store.ts    SQLite storage, versions, cycle checks, the audit log and change feed
src/server.ts   the HTTP API and the event stream
src/client.ts   the SDK
```
