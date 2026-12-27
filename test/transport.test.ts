import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUsage } from "../quota.ts";
import { choose } from "../selection.ts";
import { ManagedTransport } from "../transport.ts";
import { formatStatus } from "../status.ts";
import type { StoredAccount } from "../storage/accounts.ts";

const reset = "2099-01-01T00:00:00Z";
const usage = (percent: number, status = "ok") => JSON.stringify({ usage: {
  rolling: { status, percent, resetsAt: reset }, weekly: { status: "ok", percent: 10, resetsAt: reset },
} });
const accounts: StoredAccount[] = ["aaaaaaaa-1", "bbbbbbbb-2"].map((id) => (
  { id, label: id, apiKey: `synthetic-key-${id}`, enabled: true }));

function server(handlers: Record<string, (url: string) => Response>) {
  const calls: { url: string; key: string }[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    calls.push({ url, key });
    const handler = handlers[key];
    return handler ? handler(url) : new Response("{}", { status: 500 });
  }) as typeof fetch;
  return { calls, fetchStub };
}

test("quota parsing is strict and unknown shapes stay unknown", () => {
  assert.ok(parseUsage(usage(40), 0));
  for (const bad of ["", "[]", "{}", JSON.stringify({ usage: { rolling: { status: "ok", percent: 5 } } }),
    JSON.stringify({ usage: { rolling: { status: "ok", percent: 120, resetsAt: reset }, weekly: { status: "ok", percent: 1 } } }),
    JSON.stringify({ usage: { rolling: { status: "weird", percent: 5 }, weekly: { status: "ok", percent: 1 } } })]) {
    assert.equal(parseUsage(bad, 0), undefined);
  }
});

test("selection keeps the active account, then the most capacity, with stable ties", () => {
  const observed = (id: string, percent: number) => ({ id, excluded: false, observation: parseUsage(usage(percent), 1000) });
  const now = 1500;
  assert.equal(choose([observed("a", 50), observed("b", 5)], "a", now), "a");
  assert.equal(choose([observed("a", 50), observed("b", 5)], undefined, now), "b");
  assert.equal(choose([observed("b", 20), observed("a", 20)], undefined, now), "a");
  assert.equal(choose([{ ...observed("a", 5), excluded: true }, observed("b", 50)], "a", now), "b");
  assert.equal(choose([observed("a", 5)], "a", 1000 + 60_000), "a", "an expired reading leaves the unknown active account usable");
  assert.equal(choose([{ ...observed("a", 5), excluded: true }], "a", 1000 + 60_000), undefined);
});

test("a 429 is rotated once, only after quota confirms exhaustion", async () => {
  let clock = 1_000_000;
  const { calls, fetchStub } = server({
    "synthetic-key-aaaaaaaa-1": (url) => url.endsWith("/usage") ? new Response(clock === 1_000_000 ? usage(5) : usage(100, "rate-limited")) : new Response("limit", { status: 429 }),
    "synthetic-key-bbbbbbbb-2": (url) => url.endsWith("/usage") ? new Response(usage(10)) : new Response("ok", { status: 200 }),
  });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => clock });
  const signal = new AbortController().signal;
  const first = await transport.select(accounts, fetchStub, signal);
  assert.equal(first, accounts[0]);
  const signed = transport.signedFetch(accounts, first, fetchStub, signal);
  clock += 61_000;
  const response = await signed("https://example.test/chat", { method: "POST", body: "{}" });
  assert.equal(await response.text(), "ok");
  const sends = calls.filter((call) => !call.url.endsWith("/usage"));
  assert.deepEqual(sends.map((call) => call.key), ["synthetic-key-aaaaaaaa-1", "synthetic-key-bbbbbbbb-2"]);
});

const goLimitBody = JSON.stringify({ type: "GoUsageLimitError", message: "OpenCode Go usage limit reached (5-hour)" });
const limit = () => new Response(goLimitBody, { status: 429, headers: { "retry-after": "14466" } });

test("GoUsageLimitError switches within the same request despite a fresh usage cache", async () => {
  let now = 1000;
  const { calls, fetchStub } = server({
    [accounts[0].apiKey]: (url) => url.endsWith("/usage") ? new Response(usage(5)) : limit(),
    [accounts[1].apiKey]: (url) => url.endsWith("/usage") ? new Response(usage(30)) : new Response("continued"),
  });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => now });
  const signal = new AbortController().signal;
  const first = await transport.select(accounts, fetchStub, signal);
  assert.equal(first, accounts[0]);
  const signed = transport.signedFetch(accounts, first, fetchStub, signal);
  const response = await signed("https://example.test/chat", { method: "POST", body: "{}" });
  assert.equal(await response.text(), "continued");
  assert.deepEqual(calls.map(c => c.key), [...accounts, ...accounts].map(a => a.apiKey));
  assert.equal(await transport.select(accounts, fetchStub, signal), accounts[1]);
  now += 14465999;
  assert.equal(await transport.select([accounts[0]], fetchStub, signal), undefined);
  assert.equal(calls.length, 4);
  now++;
  assert.equal(await transport.select([accounts[0]], fetchStub, signal), accounts[0]);
  assert.equal(calls.length, 5);
});

test("GO-01 security-regression: a pending first send cannot reuse a newly excluded account", async () => {
  const pool = [accounts[0]];
  const { calls, fetchStub } = server({ [pool[0].apiKey]: url => url.endsWith("/usage") ? new Response(usage(5)) : limit() });
  const transport = new ManagedTransport({ accounts: async () => pool, now: () => 1000 });
  const signal = new AbortController().signal;
  const first = await transport.select(pool, fetchStub, signal);
  const pending = await transport.select(pool, fetchStub, signal);
  assert.ok(first);
  assert.equal(pending, first);
  let taken = 0;
  const delayed = transport.signedFetch(pool, pending, fetchStub, signal, () => { taken++; });
  const response = await transport.signedFetch(pool, first, fetchStub, signal)("https://example.test/chat");
  assert.equal(response.status, 429);
  await assert.rejects(delayed("https://example.test/chat"), /No Go account is currently usable/);
  assert.equal(taken, 0);
  assert.equal(calls.length, 2);
});

test("GO-01 security-regression: a rejected alternate costs no send and preserves the original 429", async () => {
  const original = limit();
  const { calls, fetchStub } = server({
    [accounts[0].apiKey]: url => url.endsWith("/usage") ? new Response(usage(5)) : original,
    [accounts[1].apiKey]: url => url.endsWith("/usage") ? new Response(usage(30)) : new Response("unexpected"),
  });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => 1000 });
  const signal = new AbortController().signal;
  const first = await transport.select(accounts, fetchStub, signal);
  assert.equal(first, accounts[0]);
  const select = transport.select.bind(transport);
  transport.select = async (...args) => {
    const alternate = await select(...args);
    assert.equal(alternate, accounts[1]);
    transport.reject(alternate);
    return alternate;
  };
  let taken = 0;
  const signed = transport.signedFetch(accounts, first, fetchStub, signal, () => { taken++; });
  const response = await signed("https://example.test/chat");
  assert.equal((await transport.status(accounts, fetchStub, signal))[1].rejected, true);
  assert.equal(response, original);
  assert.equal(await response.text(), goLimitBody);
  assert.equal(taken, 1);
  assert.equal(calls.length, 3);
});

test("GO-02: a 40-day Retry-After needs a fresh favorable reading after the entire wait", async () => {
  const day = 86400_000;
  const pool = [accounts[0]];
  for (const delay of ["3456000", new Date(40 * day).toUTCString()]) {
    let now = 0;
    let reading = usage(5);
    const { calls, fetchStub } = server({ [pool[0].apiKey]: url => url.endsWith("/usage") ? new Response(reading)
      : new Response(goLimitBody, { status: 429, headers: { "retry-after": delay } }) });
    const transport = new ManagedTransport({ accounts: async () => pool, now: () => now });
    const signal = new AbortController().signal;
    const first = await transport.select(pool, fetchStub, signal);
    assert.ok(first);
    await transport.signedFetch(pool, first, fetchStub, signal)("https://example.test/chat");
    for (now of [31 * day, 40 * day - 1]) {
      assert.equal(await transport.select(pool, fetchStub, signal), undefined);
      assert.equal(calls.length, 2);
    }
    now = 40 * day;
    reading = usage(100);
    assert.equal(await transport.select(pool, fetchStub, signal), undefined);
    assert.equal(calls.length, 3);
    now += 60_000;
    reading = usage(5);
    assert.equal(await transport.select(pool, fetchStub, signal), first);
    assert.equal(calls.length, 4);
  }
});

test("R429-01: an expired usage window cannot rehabilitate a limited active account", async () => {
  let now = 1000;
  let reading = usage(5);
  const pool = [accounts[0]];
  const { fetchStub } = server({ [pool[0].apiKey]: (url) => url.endsWith("/usage") ? new Response(reading) : limit() });
  const transport = new ManagedTransport({ accounts: async () => pool, now: () => now });
  const signal = new AbortController().signal;
  const first = await transport.select(pool, fetchStub, signal);
  assert.ok(first);
  await transport.signedFetch(pool, first, fetchStub, signal)("https://example.test/chat");
  now += 14_466_000;
  reading = usage(5).replace(reset, new Date(now - 1).toISOString());
  assert.equal(await transport.select(pool, fetchStub, signal), undefined);
  assert.equal((await transport.status(pool, fetchStub, signal))[0].excluded, true);
  now += 60_000;
  reading = usage(100);
  assert.equal(await transport.select(pool, fetchStub, signal), undefined);
  now += 60_000;
  reading = usage(5);
  assert.equal(await transport.select(pool, fetchStub, signal), first);
});

test("R429-02: concurrent usage 401 and chat 429 both stick in either order (security-regression)", async () => {
  for (const usageFirst of [false, true]) {
    let now = 1000;
    const pool = [accounts[0]];
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const fetchStub: typeof fetch = async (input) => {
      const isUsage = String(input).endsWith("/usage");
      if (isUsage !== usageFirst) await wait;
      return isUsage ? new Response(null, { status: 401 }) : limit();
    };
    const transport = new ManagedTransport({ accounts: async () => pool, now: () => now });
    const signal = new AbortController().signal;
    const status = transport.status(pool, fetchStub, signal);
    const chat = transport.signedFetch(pool, pool[0], fetchStub, signal)("https://example.test/chat");
    await (usageFirst ? status : chat);
    release();
    await Promise.all([status, chat]);
    const [state] = await transport.status(pool, fetchStub, signal);
    assert.equal(state.rejected, true);
    assert.equal(state.excluded, true);
    now += 14_466_000;
    assert.equal(await transport.select(pool, async () => new Response(usage(5)), signal), undefined);
  }
});

test("R429-03: a network error on the alternate does not inherit the first quota failure", async () => {
  let category: string | undefined;
  const { fetchStub } = server({
    [accounts[0].apiKey]: (url) => url.endsWith("/usage") ? new Response(usage(5)) : limit(),
    [accounts[1].apiKey]: (url) => {
      if (url.endsWith("/usage")) return new Response(usage(30));
      assert.equal(category, undefined);
      throw new TypeError("network failure");
    },
  });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => 1000 });
  const signal = new AbortController().signal;
  const signed = transport.signedFetch(accounts, accounts[0], fetchStub, signal, undefined, cause => { category = cause?.category; });
  await assert.rejects(signed("https://example.test/chat"), /network failure/);
  assert.equal(category, undefined);
});

test("R429-04: an SDK retry cannot resend a blocked key without an alternate (security-regression)", async () => {
  const pool = [accounts[0]];
  const { calls, fetchStub } = server({ [pool[0].apiKey]: limit });
  const transport = new ManagedTransport({ accounts: async () => pool, now: () => 1000 });
  let taken = 0;
  let category: string | undefined;
  const signed = transport.signedFetch(pool, pool[0], fetchStub, new AbortController().signal,
    () => { taken++; }, cause => { category = cause?.category; });
  const response = await signed("https://example.test/chat");
  await assert.rejects(signed("https://example.test/chat"), /attempt limit/);
  assert.equal(response.status, 429);
  assert.equal(await response.text(), goLimitBody);
  assert.equal(category, "quota");
  assert.equal(taken, 1);
  assert.equal(calls.length, 1);
});

test("R429-05: malformed UTF-8 in the message neither rotates nor excludes (security-regression)", async () => {
  const body = new TextEncoder().encode(goLimitBody);
  body[goLimitBody.indexOf("OpenCode")] = 0xff;
  const { calls, fetchStub } = server({
    [accounts[0].apiKey]: (url) => url.endsWith("/usage") ? new Response(usage(5)) : new Response(body, { status: 429 }),
    [accounts[1].apiKey]: () => new Response(usage(30)),
  });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => 1000 });
  const signal = new AbortController().signal;
  const first = await transport.select(accounts, fetchStub, signal);
  assert.ok(first);
  const response = await transport.signedFetch(accounts, first, fetchStub, signal)("https://example.test/chat");
  assert.equal(response.status, 429);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), body);
  assert.equal((await transport.status(accounts, fetchStub, signal))[0].excluded, false);
  assert.equal(calls.length, 3);
});

test("two exhausted accounts stop after two sends and preserve the last response", async () => {
  const handler = (url: string) => url.endsWith("/usage") ? new Response(usage(5)) : limit();
  const { calls, fetchStub } = server({ [accounts[0].apiKey]: handler, [accounts[1].apiKey]: handler });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => 1000 });
  const signal = new AbortController().signal;
  const first = await transport.select(accounts, fetchStub, signal);
  assert.ok(first);
  const response = await transport.signedFetch(accounts, first, fetchStub, signal)("https://example.test/chat");
  assert.equal(await response.text(), goLimitBody);
  assert.equal(await transport.select(accounts, fetchStub, signal), undefined);
  assert.equal(calls.length, 4);
});

test("a 429 message alone, invalid JSON or an oversized response cannot trigger the immediate switch", async () => {
  for (const body of [JSON.stringify({ message: "GoUsageLimitError" }), "{", " ".repeat(8192) + goLimitBody]) {
    const handler = (url: string) => url.endsWith("/usage") ? new Response(usage(5)) : new Response(body, { status: 429 });
    const { calls, fetchStub } = server({ [accounts[0].apiKey]: handler, [accounts[1].apiKey]: handler });
    const transport = new ManagedTransport({ accounts: async () => accounts, now: () => 1000 });
    const signal = new AbortController().signal;
    const first = await transport.select(accounts, fetchStub, signal);
    assert.ok(first);
    const response = await transport.signedFetch(accounts, first, fetchStub, signal)("https://example.test/chat");
    assert.equal(await response.text(), body);
    assert.equal(calls.length, 3);
  }
});

test("an unconfirmed 429 returns the original response without rotating", async () => {
  const { calls, fetchStub } = server({
    "synthetic-key-aaaaaaaa-1": (url) => url.endsWith("/usage") ? new Response(usage(30)) : new Response("slow down", { status: 429 }),
    "synthetic-key-bbbbbbbb-2": () => new Response("must not be used", { status: 200 }),
  });
  let clock = 1_000_000;
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => clock });
  const signal = new AbortController().signal;
  const signed = transport.signedFetch(accounts, accounts[0] as StoredAccount, fetchStub, signal);
  clock += 61_000;
  const response = await signed("https://example.test/chat", { method: "POST" });
  assert.equal(response.status, 429);
  assert.equal(calls.some((call) => call.key.endsWith("bbbbbbbb-2")), false);
});

test("a third send in one request is refused even through SDK retries", async () => {
  const { fetchStub } = server({ "synthetic-key-aaaaaaaa-1": () => new Response("x", { status: 500 }) });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => 1 });
  const signed = transport.signedFetch(accounts, accounts[0] as StoredAccount, fetchStub, new AbortController().signal);
  await signed("https://example.test/chat");
  await signed("https://example.test/chat");
  await assert.rejects(signed("https://example.test/chat"), /attempt limit/);
});

test("quota queries never exceed one per account per minute and are shared", async () => {
  const { calls, fetchStub } = server({
    "synthetic-key-aaaaaaaa-1": () => new Response(usage(10)),
    "synthetic-key-bbbbbbbb-2": () => new Response(usage(20)),
  });
  let clock = 5_000_000;
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => clock });
  const signal = new AbortController().signal;
  await Promise.all([transport.select(accounts, fetchStub, signal), transport.select(accounts, fetchStub, signal)]);
  assert.equal(calls.length, 2);
  clock += 30_000;
  await transport.select(accounts, fetchStub, signal);
  assert.equal(calls.length, 2);
});

test("status shows rejected and unknown accounts without counting extra queries", async () => {
  const { calls, fetchStub } = server({
    "synthetic-key-aaaaaaaa-1": () => new Response("no", { status: 401 }),
    "synthetic-key-bbbbbbbb-2": () => new Response("down", { status: 503 }),
  });
  const transport = new ManagedTransport({ accounts: async () => accounts, now: () => 9_000_000 });
  const signal = new AbortController().signal;
  const first = await transport.status(accounts, fetchStub, signal);
  assert.deepEqual(first.map((entry) => [entry.rejected, entry.observation === undefined]), [[true, true], [false, true]]);
  await transport.status(accounts, fetchStub, signal);
  assert.equal(calls.length, 2, "a second look inside the minute reuses the cadence");
});

test("status display hides stale readings and shows no room in a rate-limited window", () => {
  const now = 10_000_000;
  const reading = parseUsage(JSON.stringify({ usage: {
    rolling: { status: "rate-limited", percent: 70, resetsAt: "2099-01-01T00:00:00Z" },
    weekly: { status: "ok", percent: 10, resetsAt: "2099-01-01T00:00:00Z" } } }), now - 5_000);
  const base = { id: "a", label: "Work", enabled: true, active: true, rejected: false, excluded: false };
  assert.match(formatStatus([{ ...base, observation: reading }], now), /▸ Work · exhausted · 5-hour 0% left/);
  assert.match(formatStatus([{ ...base, observation: reading }], now + 120_000), /Work · usage unknown \(last reading expired\)/);
  assert.match(formatStatus([{ ...base, enabled: false }], now), /^ {2}Work · disabled$/m);
});
