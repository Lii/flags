import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { FlagClient } from "../src/client";
import { createApp } from "../src/server";
import { Store } from "../src/store";

const store = new Store();
const app = createApp(store, { adminKey: "admin-secret", sdkKey: "sdk-secret", heartbeatMs: 50 });
let base = "";
const clients: FlagClient[] = [];

before(async () => {
  await new Promise<void>((resolve) => app.listen(0, resolve));
  base = `http://localhost:${(app.address() as AddressInfo).port}`;
});
after(async () => {
  for (const client of clients) client.close();
  app.closeStreams();
  await new Promise((resolve) => app.close(resolve));
  store.close();
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { authorization: "Bearer admin-secret", "x-actor": "ada@example.com", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, etag: response.headers.get("etag"), data: (response.status === 204 ? null : await response.json()) as any };
}

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
};

test("keys are required", async () => {
  assert.equal((await call("GET", "/flags", undefined, { authorization: "" })).status, 401);
  assert.equal((await call("GET", "/flags", undefined, { authorization: "Bearer sdk-secret" })).status, 401, "the SDK key cannot change flags");
  assert.equal((await call("GET", "/sdk/flags", undefined, { authorization: "Bearer sdk-secret" })).status, 200);
});

test("create, update with optimistic concurrency, and audit", async () => {
  const draft = { description: "The new checkout flow", variations: ["old", "new"], offVariation: 0, fallthrough: { variation: 0 } };
  const created = await call("PUT", "/flags/checkout", draft, { "if-none-match": "*" });
  assert.equal(created.status, 201);
  assert.equal(created.etag, '"1"');
  assert.equal((await call("PUT", "/flags/checkout", draft, { "if-none-match": "*" })).status, 412, "already exists");

  const turnedOn = await call("PUT", "/flags/checkout", { ...draft, on: true }, { "if-match": "1" });
  assert.equal(turnedOn.data.version, 2);
  const stale = await call("PUT", "/flags/checkout", { ...draft, on: false }, { "if-match": "1" });
  assert.equal(stale.status, 412, "an edit based on version 1 is rejected");
  assert.match(stale.data.error, /current version is 2/);

  const audit = (await call("GET", "/audit?key=checkout")).data;
  assert.deepEqual(audit.map((e: any) => [e.action, e.version, e.actor]), [["update", 2, "ada@example.com"], ["create", 1, "ada@example.com"]]);
  assert.equal(audit[0].before.on, false);
  assert.equal(audit[0].after.on, true);
});

test("bad flags and broken dependencies are refused", async () => {
  const bad = await call("PUT", "/flags/x", { variations: [1], offVariation: 3 });
  assert.equal(bad.status, 400);
  const base = { variations: [false, true], offVariation: 0, on: true };
  assert.equal((await call("PUT", "/flags/needs-missing", { ...base, prerequisites: [{ key: "nope", variation: 1 }] })).status, 400);

  await call("PUT", "/flags/a", base);
  await call("PUT", "/flags/b", { ...base, prerequisites: [{ key: "a", variation: 1 }] });
  const cycle = await call("PUT", "/flags/a", { ...base, prerequisites: [{ key: "b", variation: 1 }] });
  assert.equal(cycle.status, 400);
  assert.match(cycle.data.error, /cycle: a -> b -> a/);
  assert.equal((await call("DELETE", "/flags/a")).status, 409, "b still depends on a");
  assert.equal((await call("DELETE", "/flags/b")).status, 204);
  assert.equal((await call("DELETE", "/flags/a")).status, 204);
});

test("server-side evaluation explains each answer", async () => {
  await call("PUT", "/flags/dark-mode", {
    variations: [false, true],
    offVariation: 0,
    on: true,
    rules: [{ id: "beta", clauses: [{ attribute: "beta", op: "in", values: [true] }], serve: { variation: 1 } }],
  });
  const result = await call("POST", "/evaluate", { context: { key: "u1", beta: true }, flags: ["dark-mode"] }, { authorization: "Bearer sdk-secret" });
  assert.deepEqual(result.data, { "dark-mode": { value: true, variation: 1, reason: { kind: "RULE_MATCH", ruleIndex: 0, ruleId: "beta" } } });
  assert.equal((await call("POST", "/evaluate", { context: {} }, { authorization: "Bearer sdk-secret" })).status, 400);
});

test("SDKs see changes within milliseconds and evaluate locally", async () => {
  const client = new FlagClient(base, { sdkKey: "sdk-secret", retryMs: 10 });
  clients.push(client);
  await client.start();
  const user = { key: "u42", country: "NZ" };
  assert.equal(client.variation("search-v2", user, false), false, "unknown flag: the fallback");

  const changed: string[] = [];
  client.onChange((key) => changed.push(key));
  await call("PUT", "/flags/search-v2", {
    variations: [false, true],
    offVariation: 0,
    on: true,
    rules: [{ id: "nz", clauses: [{ attribute: "country", op: "in", values: ["NZ"] }], serve: { variation: 1 } }],
  });
  await until(() => client.variation("search-v2", user, false) === true, "the new flag to arrive");
  assert.ok(changed.includes("search-v2"));
  const exposures = client.takeCounts()["search-v2"];
  assert.equal(exposures["1"], 1, "each served variation is counted for exposure reports");
  assert.ok(exposures.fallback >= 1, "and so are fallbacks");

  await call("DELETE", "/flags/search-v2");
  await until(() => client.flag("search-v2") === undefined, "the deletion to arrive");
  assert.equal(client.detail("search-v2", user).reason.kind, "ERROR");
});

test("an SDK reconnects and catches up after the stream drops", async () => {
  const client = new FlagClient(base, { sdkKey: "sdk-secret", retryMs: 10 });
  clients.push(client);
  await client.start();
  app.closeStreams();
  await call("PUT", "/flags/after-drop", { variations: ["a", "b"], offVariation: 1, on: false });
  await until(() => client.variation("after-drop", { key: "u" }, "none") === "b", "the reconnect");
});
