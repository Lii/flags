// The flag model, its validation, and evaluation: given a flag and a user,
// which variation do they get, and why.

import { BUCKETS, bucket, pick } from "./hash";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Who a flag is being evaluated for. `key` identifies them; anything else can be targeted. */
export type Context = { key: string; [attribute: string]: Json };

export const OPERATORS = [
  "in",
  "startsWith",
  "endsWith",
  "contains",
  "matches",
  "lessThan",
  "lessThanOrEqual",
  "greaterThan",
  "greaterThanOrEqual",
  "before",
  "after",
  "semVerEqual",
  "semVerLessThan",
  "semVerGreaterThan",
  "segmentMatch",
] as const;
export type Operator = (typeof OPERATORS)[number];

export interface Clause {
  attribute: string;
  op: Operator;
  values: Json[];
  negate?: boolean;
}

/** Serve one variation, or split users between variations by weight. */
export type Serve = { variation: number } | { rollout: { weights: number[]; bucketBy?: string } };

export interface Rule {
  id: string;
  description?: string;
  clauses: Clause[];
  serve: Serve;
}

export interface Flag {
  key: string;
  version: number;
  description?: string;
  on: boolean;
  /** Changing the salt reshuffles every rollout of this flag. */
  salt: string;
  variations: Json[];
  offVariation: number;
  /** Users listed by key, checked before any rule. */
  targets: { variation: number; values: string[] }[];
  rules: Rule[];
  fallthrough: Serve;
  /** Other flags that must serve a given variation before this one turns on. */
  prerequisites: { key: string; variation: number }[];
}

export interface Segment {
  key: string;
  version: number;
  description?: string;
  included: string[];
  excluded: string[];
  rules: { clauses: Clause[] }[];
}

export type Reason =
  | { kind: "OFF" }
  | { kind: "PREREQUISITE_FAILED"; prerequisiteKey: string }
  | { kind: "TARGET_MATCH" }
  | { kind: "RULE_MATCH"; ruleIndex: number; ruleId: string }
  | { kind: "FALLTHROUGH" }
  | { kind: "ERROR"; error: "FLAG_NOT_FOUND" | "MALFORMED_FLAG" };

export interface Detail {
  value: Json;
  variation: number | null;
  reason: Reason;
}

/** Where evaluation looks up prerequisites and segments. */
export interface Lookup {
  flag(key: string): Flag | undefined;
  segment(key: string): Segment | undefined;
}

class Malformed extends Error {}

export function evaluate(flag: Flag, context: Context, lookup: Lookup): Detail {
  try {
    return evaluateInner(flag, context, lookup, []);
  } catch (error) {
    if (error instanceof Malformed) return { value: null, variation: null, reason: { kind: "ERROR", error: "MALFORMED_FLAG" } };
    throw error;
  }
}

function evaluateInner(flag: Flag, context: Context, lookup: Lookup, stack: string[]): Detail {
  if (stack.includes(flag.key)) throw new Malformed(`prerequisite cycle through ${flag.key}`);
  const result = (variation: number, reason: Reason): Detail => {
    if (!Number.isInteger(variation) || variation < 0 || variation >= flag.variations.length) throw new Malformed("variation out of range");
    return { value: flag.variations[variation], variation, reason };
  };

  if (!flag.on) return result(flag.offVariation, { kind: "OFF" });

  for (const prerequisite of flag.prerequisites) {
    const other = lookup.flag(prerequisite.key);
    if (!other) return result(flag.offVariation, { kind: "PREREQUISITE_FAILED", prerequisiteKey: prerequisite.key });
    const detail = evaluateInner(other, context, lookup, [...stack, flag.key]);
    if (!other.on || detail.variation !== prerequisite.variation) {
      return result(flag.offVariation, { kind: "PREREQUISITE_FAILED", prerequisiteKey: prerequisite.key });
    }
  }

  for (const target of flag.targets) {
    if (target.values.includes(context.key)) return result(target.variation, { kind: "TARGET_MATCH" });
  }

  for (let i = 0; i < flag.rules.length; i++) {
    const rule = flag.rules[i];
    if (rule.clauses.every((clause) => clauseMatches(clause, context, lookup, new Set()))) {
      return result(serve(flag, rule.serve, context), { kind: "RULE_MATCH", ruleIndex: i, ruleId: rule.id });
    }
  }

  return result(serve(flag, flag.fallthrough, context), { kind: "FALLTHROUGH" });
}

function serve(flag: Flag, how: Serve, context: Context): number {
  if ("variation" in how) return how.variation;
  const by = how.rollout.bucketBy ?? "key";
  const value = attribute(context, by);
  // Users without the attribute all land in the first bucket: predictable, and visible in tests.
  const key = typeof value === "string" || typeof value === "number" ? String(value) : "";
  return pick(how.rollout.weights, bucket(flag.key, flag.salt, key));
}

function attribute(context: Context, name: string): Json | undefined {
  return Object.prototype.hasOwnProperty.call(context, name) ? context[name] : undefined;
}

function clauseMatches(clause: Clause, context: Context, lookup: Lookup, seen: Set<string>): boolean {
  if (clause.op === "segmentMatch") {
    const hit = clause.values.some((key) => typeof key === "string" && segmentMatches(key, context, lookup, seen));
    return clause.negate ? !hit : hit;
  }
  const value = attribute(context, clause.attribute);
  // A missing attribute never matches, negated or not: "country is not US"
  // should not quietly include users whose country is unknown.
  if (value === undefined || value === null) return false;
  const op = clause.op;
  const candidates = Array.isArray(value) ? value : [value];
  const hit = candidates.some((candidate) => clause.values.some((expected) => compare(op, candidate, expected)));
  return clause.negate ? !hit : hit;
}

function segmentMatches(key: string, context: Context, lookup: Lookup, seen: Set<string>): boolean {
  const segment = lookup.segment(key);
  if (!segment) return false;
  if (seen.has(key)) throw new Malformed(`segment cycle through ${key}`);
  const inner = new Set(seen).add(key);
  if (segment.included.includes(context.key)) return true;
  if (segment.excluded.includes(context.key)) return false;
  return segment.rules.some((rule) => rule.clauses.every((clause) => clauseMatches(clause, context, lookup, inner)));
}

const patterns = new Map<string, RegExp | null>();
function regex(source: string): RegExp | null {
  if (!patterns.has(source)) {
    try {
      patterns.set(source, new RegExp(source));
    } catch {
      patterns.set(source, null);
    }
  }
  return patterns.get(source)!;
}

function time(value: Json): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function compare(op: Exclude<Operator, "segmentMatch">, actual: Json, expected: Json): boolean {
  switch (op) {
    case "in":
      return actual === expected;
    case "startsWith":
      return typeof actual === "string" && typeof expected === "string" && actual.startsWith(expected);
    case "endsWith":
      return typeof actual === "string" && typeof expected === "string" && actual.endsWith(expected);
    case "contains":
      return typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
    case "matches": {
      if (typeof actual !== "string" || typeof expected !== "string" || actual.length > 10_000) return false;
      return regex(expected)?.test(actual) ?? false;
    }
    case "lessThan":
      return typeof actual === "number" && typeof expected === "number" && actual < expected;
    case "lessThanOrEqual":
      return typeof actual === "number" && typeof expected === "number" && actual <= expected;
    case "greaterThan":
      return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "greaterThanOrEqual":
      return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case "before":
    case "after": {
      const a = time(actual);
      const b = time(expected);
      if (a === null || b === null) return false;
      return op === "before" ? a < b : a > b;
    }
    case "semVerEqual":
    case "semVerLessThan":
    case "semVerGreaterThan": {
      const a = typeof actual === "string" ? parseSemver(actual) : null;
      const b = typeof expected === "string" ? parseSemver(expected) : null;
      if (!a || !b) return false;
      const order = compareSemver(a, b);
      return op === "semVerEqual" ? order === 0 : op === "semVerLessThan" ? order < 0 : order > 0;
    }
  }
}

interface Semver {
  core: [number, number, number];
  pre: (number | string)[];
}

/** Semantic versions, with "1.2" read as "1.2.0". Build metadata is ignored, as the spec says. */
export function parseSemver(text: string): Semver | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!match) return null;
  const pre = match[4] ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part)) : [];
  if (pre.some((part) => part === "")) return null;
  return { core: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)], pre };
}

export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  // A pre-release sorts before the release it leads up to.
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    if (typeof x === "number") return -1; // numeric identifiers sort before alphanumeric ones
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(a.pre.length - b.pre.length);
}

// ---------------------------------------------------------------------------
// Validation. Everything a client sends is checked here, so evaluation can
// trust the shape of what it reads.

export class ValidationError extends Error {}

const KEY = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const fail = (message: string): never => {
  throw new ValidationError(message);
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isIndex = (v: unknown, length: number) => Number.isInteger(v) && (v as number) >= 0 && (v as number) < length;
const strings = (v: unknown, where: string): string[] => {
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) fail(`${where} must be a list of strings`);
  return v as string[];
};

export function validateKey(key: string, what: string): void {
  if (!KEY.test(key)) fail(`${what} key must be 1-100 letters, digits, dots, dashes or underscores`);
}

function validateClauses(v: unknown, where: string): Clause[] {
  if (!Array.isArray(v)) fail(`${where} must be a list`);
  return (v as unknown[]).map((c, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(c)) fail(`${at} must be an object`);
    const clause = c as Record<string, unknown>;
    if (!(OPERATORS as readonly string[]).includes(clause.op as string)) fail(`${at}.op must be one of ${OPERATORS.join(", ")}`);
    if (clause.op !== "segmentMatch" && (typeof clause.attribute !== "string" || clause.attribute === "")) fail(`${at}.attribute is required`);
    if (!Array.isArray(clause.values) || clause.values.length === 0) fail(`${at}.values must be a non-empty list`);
    if (clause.op === "matches") {
      for (const p of clause.values as unknown[]) {
        if (typeof p !== "string" || p.length > 500 || regex(p) === null) fail(`${at} has an invalid regular expression`);
      }
    }
    return {
      attribute: typeof clause.attribute === "string" ? clause.attribute : "",
      op: clause.op as Operator,
      values: clause.values as Json[],
      ...(clause.negate === true ? { negate: true } : {}),
    };
  });
}

function validateServe(v: unknown, variations: number, where: string): Serve {
  if (!isObject(v)) return fail(`${where} must be { variation } or { rollout }`);
  if ("variation" in v) {
    if (!isIndex(v.variation, variations)) fail(`${where}.variation is out of range`);
    return { variation: v.variation as number };
  }
  const rollout = v.rollout;
  if (!isObject(rollout) || !Array.isArray(rollout.weights)) return fail(`${where} must be { variation } or { rollout: { weights } }`);
  const weights = rollout.weights as unknown[];
  if (weights.length !== variations) fail(`${where}.rollout.weights needs one weight per variation`);
  if (weights.some((w) => !Number.isInteger(w) || (w as number) < 0)) fail(`${where}.rollout.weights must be whole numbers`);
  if ((weights as number[]).reduce((a, b) => a + b, 0) !== BUCKETS) fail(`${where}.rollout.weights must add up to ${BUCKETS} (100%)`);
  if (rollout.bucketBy !== undefined && typeof rollout.bucketBy !== "string") fail(`${where}.rollout.bucketBy must be a string`);
  return { rollout: { weights: weights as number[], ...(rollout.bucketBy ? { bucketBy: rollout.bucketBy as string } : {}) } };
}

/** Checks a flag from a client and returns a clean copy. Version is managed by the store. */
export function validateFlag(key: string, input: unknown): Omit<Flag, "version"> {
  validateKey(key, "flag");
  if (!isObject(input)) return fail("flag must be a JSON object");
  const variations = input.variations;
  if (!Array.isArray(variations) || variations.length < 1 || variations.length > 100) fail("variations must be a list of 1 to 100 values");
  const n = (variations as unknown[]).length;
  if (!isIndex(input.offVariation, n)) fail("offVariation is out of range");

  const targets = (input.targets ?? []) as unknown;
  if (!Array.isArray(targets)) fail("targets must be a list");
  const rules = (input.rules ?? []) as unknown;
  if (!Array.isArray(rules)) fail("rules must be a list");
  const ids = new Set<string>();
  const prerequisites = (input.prerequisites ?? []) as unknown;
  if (!Array.isArray(prerequisites)) fail("prerequisites must be a list");

  return {
    key,
    ...(typeof input.description === "string" ? { description: input.description } : {}),
    on: input.on === true,
    salt: typeof input.salt === "string" && input.salt ? input.salt : key,
    variations: variations as Json[],
    offVariation: input.offVariation as number,
    targets: (targets as unknown[]).map((t, i) => {
      if (!isObject(t) || !isIndex(t.variation, n)) return fail(`targets[${i}].variation is out of range`);
      return { variation: t.variation as number, values: strings(t.values, `targets[${i}].values`) };
    }),
    rules: (rules as unknown[]).map((r, i) => {
      if (!isObject(r)) return fail(`rules[${i}] must be an object`);
      const id = typeof r.id === "string" && r.id ? r.id : `rule-${i + 1}`;
      if (ids.has(id)) fail(`rule id ${id} is used twice`);
      ids.add(id);
      return {
        id,
        ...(typeof r.description === "string" ? { description: r.description } : {}),
        clauses: validateClauses(r.clauses, `rules[${i}].clauses`),
        serve: validateServe(r.serve, n, `rules[${i}].serve`),
      };
    }),
    fallthrough: validateServe(input.fallthrough ?? { variation: 0 }, n, "fallthrough"),
    prerequisites: (prerequisites as unknown[]).map((p, i) => {
      if (!isObject(p) || typeof p.key !== "string" || !Number.isInteger(p.variation)) return fail(`prerequisites[${i}] must be { key, variation }`);
      if (p.key === key) fail("a flag cannot be its own prerequisite");
      return { key: p.key, variation: p.variation as number };
    }),
  };
}

export function validateSegment(key: string, input: unknown): Omit<Segment, "version"> {
  validateKey(key, "segment");
  if (!isObject(input)) return fail("segment must be a JSON object");
  const rules = (input.rules ?? []) as unknown;
  if (!Array.isArray(rules)) fail("rules must be a list");
  return {
    key,
    ...(typeof input.description === "string" ? { description: input.description } : {}),
    included: strings(input.included ?? [], "included"),
    excluded: strings(input.excluded ?? [], "excluded"),
    rules: (rules as unknown[]).map((r, i) => {
      if (!isObject(r)) return fail(`rules[${i}] must be an object`);
      return { clauses: validateClauses(r.clauses, `rules[${i}].clauses`) };
    }),
  };
}
