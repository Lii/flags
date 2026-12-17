import assert from "node:assert/strict";
import { test } from "node:test";
import { BUCKETS, bucket, murmur3, pick } from "../src/hash";
import { compareSemver, evaluate, parseSemver, validateFlag, ValidationError, type Flag, type Lookup, type Segment } from "../src/flag";

function flag(overrides: Partial<Flag> = {}): Flag {
  return {
    key: "new-checkout",
    version: 1,
    on: true,
    salt: "new-checkout",
    variations: [false, true],
    offVariation: 0,
    targets: [],
    rules: [],
    fallthrough: { variation: 0 },
    prerequisites: [],
    ...overrides,
  };
}

function lookup(flags: Flag[] = [], segments: Segment[] = []): Lookup {
  return { flag: (k) => flags.find((f) => f.key === k), segment: (k) => segments.find((s) => s.key === k) };
}

const percent = (p: number) => p * 1000;

test("murmur3 matches the reference implementation", () => {
  assert.equal(murmur3(""), 0);
  assert.equal(murmur3("", 1), 0x514e28b7);
  assert.equal(murmur3("", 0xffffffff), 0x81f16f39);
  assert.equal(murmur3("hello"), 0x248bfa47);
  assert.equal(murmur3("The quick brown fox jumps over the lazy dog"), 0x2e4ff723);
  assert.equal(murmur3("aaaa", 0x9747b28c), 0x5a97808a);
  assert.equal(murmur3("abc"), 0xb3dd93fa);
});

test("buckets are spread evenly", () => {
  const counts = new Array(10).fill(0);
  const n = 100_000;
  for (let i = 0; i < n; i++) counts[Math.floor((bucket("flag", "salt", `user-${i}`) / BUCKETS) * 10)]++;
  for (const count of counts) assert.ok(Math.abs(count - n / 10) < n / 10 * 0.03, `each tenth gets ~10%, got ${count}`);
});

test("a 10% rollout serves about 10% of users, the same users every time", () => {
  const f = flag({ fallthrough: { rollout: { weights: [percent(90), percent(10)] } } });
  const on = (key: string) => evaluate(f, { key }, lookup()).value === true;
  let count = 0;
  for (let i = 0; i < 20_000; i++) if (on(`user-${i}`)) count++;
  assert.ok(Math.abs(count / 20_000 - 0.1) < 0.01, `got ${count / 200}%`);
  for (let i = 0; i < 100; i++) assert.equal(on(`user-${i}`), on(`user-${i}`));
});

test("widening a rollout only adds users, it never takes the feature away", () => {
  // The "on" variation comes first, so raising its weight moves users in from "off".
  const at = (p: number) => flag({ variations: [true, false], fallthrough: { rollout: { weights: [percent(p), percent(100 - p)] } } });
  const steps = [1, 5, 10, 25, 50, 100].map(at);
  for (let i = 0; i < 5000; i++) {
    const context = { key: `user-${i}` };
    let seen = false;
    for (const step of steps) {
      const on = evaluate(step, context, lookup()).value === true;
      assert.ok(!(seen && !on), `user-${i} lost the feature as the rollout grew`);
      seen ||= on;
    }
    assert.ok(seen, "everyone has it at 100%");
  }
  assert.equal(pick([0, 0, BUCKETS], 0), 2, "zero-weight variations are skipped");
});

test("a new salt reshuffles who is in the rollout", () => {
  const a = flag({ fallthrough: { rollout: { weights: [percent(50), percent(50)] } } });
  const b = { ...a, salt: "reshuffled" };
  let same = 0;
  for (let i = 0; i < 2000; i++) if (evaluate(a, { key: `u${i}` }, lookup()).value === evaluate(b, { key: `u${i}` }, lookup()).value) same++;
  assert.ok(same > 850 && same < 1150, "about half keep their variation by chance");
});

test("rollouts can bucket by another attribute, so a whole company gets the same answer", () => {
  const f = flag({ fallthrough: { rollout: { weights: [percent(50), percent(50)], bucketBy: "company" } } });
  for (let c = 0; c < 20; c++) {
    const values = new Set(Array.from({ length: 10 }, (_, u) => evaluate(f, { key: `u${c}-${u}`, company: `co-${c}` }, lookup()).value));
    assert.equal(values.size, 1);
  }
});

test("evaluation order: off, prerequisites, targets, rules, fallthrough", () => {
  const f = flag({
    targets: [{ variation: 1, values: ["ada"] }],
    rules: [{ id: "staff", clauses: [{ attribute: "email", op: "endsWith", values: ["@acme.com"] }], serve: { variation: 1 } }],
  });
  const l = lookup();
  assert.deepEqual(evaluate(f, { key: "ada" }, l), { value: true, variation: 1, reason: { kind: "TARGET_MATCH" } });
  assert.deepEqual(evaluate(f, { key: "bo", email: "bo@acme.com" }, l).reason, { kind: "RULE_MATCH", ruleIndex: 0, ruleId: "staff" });
  assert.deepEqual(evaluate(f, { key: "cy", email: "cy@gmail.com" }, l), { value: false, variation: 0, reason: { kind: "FALLTHROUGH" } });
  assert.deepEqual(evaluate({ ...f, on: false }, { key: "ada" }, l).reason, { kind: "OFF" }, "off beats targeting");
});

test("prerequisites must serve the required variation", () => {
  const payments = flag({ key: "payments-v2", fallthrough: { variation: 1 } });
  const checkout = flag({ prerequisites: [{ key: "payments-v2", variation: 1 }], fallthrough: { variation: 1 } });
  assert.equal(evaluate(checkout, { key: "u" }, lookup([payments])).value, true);
  const failed = evaluate(checkout, { key: "u" }, lookup([{ ...payments, on: false }]));
  assert.deepEqual(failed, { value: false, variation: 0, reason: { kind: "PREREQUISITE_FAILED", prerequisiteKey: "payments-v2" } });
  assert.equal(evaluate(checkout, { key: "u" }, lookup([])).reason.kind, "PREREQUISITE_FAILED", "a missing prerequisite fails closed");
  // A cycle that slipped past validation is reported, not an infinite loop.
  const a = flag({ key: "a", prerequisites: [{ key: "b", variation: 1 }] });
  const b = flag({ key: "b", prerequisites: [{ key: "a", variation: 1 }] });
  assert.deepEqual(evaluate(a, { key: "u" }, lookup([a, b])).reason, { kind: "ERROR", error: "MALFORMED_FLAG" });
});

test("clause operators", () => {
  const matches = (op: string, actual: unknown, expected: unknown, negate = false) =>
    evaluate(
      flag({ rules: [{ id: "r", clauses: [{ attribute: "x", op: op as never, values: [expected as never], negate }], serve: { variation: 1 } }] }),
      { key: "u", x: actual as never },
      lookup(),
    ).value === true;

  assert.ok(matches("in", "gold", "gold"));
  assert.ok(matches("in", ["silver", "gold"], "gold"), "a list attribute matches if any element does");
  assert.ok(matches("startsWith", "/admin/users", "/admin"));
  assert.ok(matches("contains", "hello world", "o w"));
  assert.ok(matches("matches", "build-1234", "^build-\\d+$"));
  assert.ok(!matches("matches", "x", "("), "a broken pattern never matches");
  assert.ok(matches("lessThan", 3, 5) && !matches("lessThan", "3", 5), "numbers only");
  assert.ok(matches("greaterThanOrEqual", 5, 5));
  assert.ok(matches("before", "2026-01-01T00:00:00Z", "2026-06-01T00:00:00Z"));
  assert.ok(matches("after", Date.UTC(2027, 0, 1), "2026-06-01T00:00:00Z"), "dates as ISO text or milliseconds");
  assert.ok(matches("semVerLessThan", "2.0.0-rc.1", "2.0.0"));
  assert.ok(matches("semVerGreaterThan", "1.10.0", "1.9.9"), "compared as numbers, not text");
  assert.ok(matches("semVerEqual", "1.2", "1.2.0+build.5"));
  assert.ok(matches("in", "FR", "US", true), "negation");
  assert.ok(!matches("in", null, "US", true), "a missing attribute matches nothing, negated or not");
});

test("semantic version precedence follows the spec", () => {
  const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  for (let i = 0; i + 1 < order.length; i++) {
    assert.equal(compareSemver(parseSemver(order[i])!, parseSemver(order[i + 1])!), -1, `${order[i]} < ${order[i + 1]}`);
  }
  assert.equal(parseSemver("1.2.x"), null);
});

test("segments: included, excluded, then rules", () => {
  const beta: Segment = {
    key: "beta-testers",
    version: 1,
    included: ["vip"],
    excluded: ["banned"],
    rules: [{ clauses: [{ attribute: "plan", op: "in", values: ["enterprise"] }] }],
  };
  const f = flag({ rules: [{ id: "beta", clauses: [{ attribute: "", op: "segmentMatch", values: ["beta-testers"] }], serve: { variation: 1 } }] });
  const l = lookup([], [beta]);
  assert.equal(evaluate(f, { key: "vip" }, l).value, true);
  assert.equal(evaluate(f, { key: "banned", plan: "enterprise" }, l).value, false, "exclusion wins over rules");
  assert.equal(evaluate(f, { key: "x", plan: "enterprise" }, l).value, true);
  assert.equal(evaluate(f, { key: "y", plan: "free" }, l).value, false);
});

test("validation rejects flags that could not be evaluated", () => {
  const base = { variations: [false, true], offVariation: 0 };
  const bad: [unknown, RegExp][] = [
    [{ ...base, offVariation: 2 }, /offVariation/],
    [{ ...base, variations: [] }, /variations/],
    [{ ...base, fallthrough: { rollout: { weights: [50_000, 40_000] } } }, /add up to 100000/],
    [{ ...base, fallthrough: { rollout: { weights: [100_000] } } }, /one weight per variation/],
    [{ ...base, rules: [{ clauses: [{ attribute: "x", op: "like", values: [1] }], serve: { variation: 1 } }] }, /op must be one of/],
    [{ ...base, rules: [{ clauses: [{ attribute: "x", op: "matches", values: ["(a"] }], serve: { variation: 1 } }] }, /regular expression/],
    [{ ...base, rules: [{ id: "a", clauses: [], serve: { variation: 0 } }, { id: "a", clauses: [], serve: { variation: 0 } }] }, /used twice/],
    [{ ...base, prerequisites: [{ key: "f", variation: 1 }] }, /its own prerequisite/],
  ];
  for (const [input, message] of bad) assert.throws(() => validateFlag("f", input), (e: unknown) => e instanceof ValidationError && message.test(e.message));
  assert.throws(() => validateFlag("has spaces", base), /key/);
  const clean = validateFlag("f", base);
  assert.deepEqual([clean.on, clean.salt, clean.fallthrough], [false, "f", { variation: 0 }], "sensible defaults: off, salted by key");
});
