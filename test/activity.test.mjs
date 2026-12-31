// A 扇区自有测试：鉴权与活动探针。
//
// 这两块都不是「业务逻辑」，而是安全与降级边界，所以不经过 HTTP 起服务，
// 直接握 handler/探针本身：起服务的测试只能证明「某条路径能通」，证明不了
// 「未认证请求被挡在业务 handler 之前」。
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeActivityProbe } from "../lib/activity.js";
import { API_PREFIX } from "../lib/api.js";
import { makeFallbackHandler } from "../lib/index.js";

/**
 * 造一对最小的 Node req/res 桩。
 *
 * res 只实现 handler 真正会用的三件事（writeHead / end / 属性记录），
 * 记录下来的东西就是断言对象。
 * @param {{ url?: string, method?: string, body?: string }} [input]
 */
function fakeExchange(input = {}) {
  const url = input.url ?? `${API_PREFIX}list`;
  const method = input.method ?? "POST";
  const body = input.body ?? "{}";
  const req = {
    url,
    method,
    headers: { "content-type": "application/json" },
    // handler 用 for await 读 body，所以 req 自己要是 async iterable
    async *[Symbol.asyncIterator]() {
      if (body.length > 0) yield Buffer.from(body, "utf8");
    },
  };
  const res = {
    status: undefined,
    headers: undefined,
    written: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(chunk) {
      this.written += chunk ?? "";
      return this;
    },
  };
  return { req, res };
}

/** 造一个记录调用的假路由表：命中即说明「进到业务层了」。 */
function fakeRouting(reply = { ok: true, value: { reached: true } }) {
  const hits = [];
  const routing = new Map([
    [`${API_PREFIX}list`, {
      fetch: async (request) => {
        hits.push(request);
        return Response.json(reply);
      },
    }],
  ]);
  return { routing, hits };
}

/** 造一个记录 warn 的日志器。 */
function fakeLog() {
  const warns = [];
  return {
    warns,
    info: () => {},
    warn: (...args) => warns.push(args),
    error: () => {},
  };
}

test("降级 handler：requestRejection 返回 401 时回 401 纯文本且不进业务 handler", async () => {
  const { routing, hits } = fakeRouting();
  const handler = makeFallbackHandler({
    routing,
    log: fakeLog(),
    connectionOf: () => ({ requestRejection: () => 401 }),
  });
  const { req, res } = fakeExchange();
  await handler(req, res);

  assert.equal(res.status, 401);
  assert.match(String(res.headers["content-type"]), /text\/plain/);
  assert.equal(res.written, "unauthorized");
  assert.deepEqual(hits, [], "被拒的请求不得进入业务 handler");
});

test("降级 handler：requestRejection 返回 403 时回 403 纯文本且不进业务 handler", async () => {
  const { routing, hits } = fakeRouting();
  const handler = makeFallbackHandler({
    routing,
    log: fakeLog(),
    connectionOf: () => ({ requestRejection: () => 403 }),
  });
  const { req, res } = fakeExchange();
  await handler(req, res);

  assert.equal(res.status, 403);
  assert.match(String(res.headers["content-type"]), /text\/plain/);
  assert.equal(res.written, "forbidden");
  assert.deepEqual(hits, []);
});

test("降级 handler：requestRejection 返回 undefined 时放行并回业务响应", async () => {
  const { routing, hits } = fakeRouting();
  const handler = makeFallbackHandler({
    routing,
    log: fakeLog(),
    connectionOf: () => ({ requestRejection: () => undefined }),
  });
  const { req, res } = fakeExchange();
  await handler(req, res);

  assert.equal(hits.length, 1, "放行的请求必须进到业务 handler");
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  const parsed = JSON.parse(res.written);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.reached, true);
});

test("降级 handler：鉴权早于 404，未认证请求探不出端点是否存在", async () => {
  const { routing } = fakeRouting();
  const handler = makeFallbackHandler({
    routing,
    log: fakeLog(),
    connectionOf: () => ({ requestRejection: () => 401 }),
  });
  // 一个根本不存在的端点：若先查路由会回 404，先鉴权必须回 401
  const { req, res } = fakeExchange({ url: `${API_PREFIX}no-such-endpoint` });
  await handler(req, res);

  assert.equal(res.status, 401);
  assert.equal(res.written, "unauthorized");
});

test("降级 handler：没有 requestRejection 的宿主上 warn 一次，且请求仍放行", async () => {
  const { routing, hits } = fakeRouting();
  const log = fakeLog();
  const handler = makeFallbackHandler({
    routing,
    log,
    // 老宿主：connection 存在但没有 requestRejection
    connectionOf: () => ({ fetch: {} }),
  });

  for (let i = 0; i < 3; i += 1) {
    const { req, res } = fakeExchange();
    await handler(req, res);
    assert.equal(res.status, 200);
  }

  assert.equal(hits.length, 3);
  const authWarns = log.warns.filter((entry) => /requestRejection is unavailable/.test(String(entry[0])));
  assert.equal(authWarns.length, 1, "同一条降级警告只喊一次，避免刷满日志");
});

test("makeActivityProbe.probe 在没有 provider 时返回 []", async () => {
  // 最小 waterfall 桩：没有 provider 时直接走 fallback
  const ctx = {
    async waterfall(name, payload, fallback) {
      assert.equal(name, "workspace/session-activity");
      assert.deepEqual(payload, { sessionId: "session-a" });
      return fallback();
    },
    async parallel() {},
  };
  const probe = makeActivityProbe(ctx);
  assert.notEqual(probe, null);
  assert.deepEqual(await probe.probe("session-a"), []);
});

test("makeActivityProbe.probe 原样返回 provider 的活动条目", async () => {
  const entries = [{ kind: "turn" }, { kind: "job", items: [{ id: "job-1", label: "x" }] }];
  const ctx = {
    async waterfall(name, payload, fallback) {
      assert.equal(name, "workspace/session-activity");
      // 真实 cordis 里 provider 用 next() 串起来，最终落到 fallback；
      // 这里直接返回自己那份，等价于「provider 抢答」
      const rest = await fallback();
      return [...entries, ...rest];
    },
    async parallel() {},
  };
  const probe = makeActivityProbe(ctx);
  assert.deepEqual(await probe.probe("session-a"), entries);
});

test("makeActivityProbe.probe 对非数组返回值归一化为 []", async () => {
  const ctx = {
    async waterfall() {
      return undefined; // 某个 provider 返回 undefined
    },
    async parallel() {},
  };
  const probe = makeActivityProbe(ctx);
  assert.deepEqual(await probe.probe("session-a"), []);
});

test("makeActivityProbe.stop 在 provider 抛错时不抛出，只逐条 warn", async () => {
  const warns = [];
  const ctx = {
    async waterfall() {
      return [];
    },
    async parallel(name, payload) {
      assert.equal(name, "workspace/session-stop");
      assert.deepEqual(payload, { sessionId: "session-a", sessionIds: ["session-a"] });
      throw new AggregateError([new Error("agent cancel failed"), new Error("job kill failed")]);
    },
  };
  const probe = makeActivityProbe(ctx, { warn: (...args) => warns.push(args) });

  await assert.doesNotReject(() => probe.stop("session-a"));
  assert.equal(warns.length, 2, "AggregateError 里每一条失败都要留痕");
  assert.match(String(warns[0][0]), /agent cancel failed/);
  assert.match(String(warns[1][0]), /job kill failed/);
});

test("makeActivityProbe.stop 能通知按 rc.1 方式解构 sessionIds 的监听方", async () => {
  const stopped = [];
  const warns = [];
  // 照抄 DSH 0.4.0-rc.1 监听方的写法：直接解构 sessionIds 并遍历；
  // 缺 sessionIds 时这里会 TypeError，probe.stop 会吞掉并只留 warn。
  const rc1Listener = ({ sessionIds }) => {
    for (const id of sessionIds) stopped.push(id);
  };
  const ctx = {
    async waterfall() {
      return [];
    },
    async parallel(name, payload) {
      if (name === "workspace/session-stop") rc1Listener(payload);
    },
  };
  const probe = makeActivityProbe(ctx, { warn: (...args) => warns.push(args) });

  await probe.stop("session-rc1");
  assert.deepEqual(stopped, ["session-rc1"], "rc.1 监听方必须真正收到并遍历 sessionIds");
  assert.deepEqual(warns, [], "监听方不应因缺少 sessionIds 抛错");
});

test("makeActivityProbe.stop 对非 AggregateError 也吞掉", async () => {
  const warns = [];
  const ctx = {
    async waterfall() {
      return [];
    },
    async parallel() {
      throw new Error("single provider exploded");
    },
  };
  const probe = makeActivityProbe(ctx, { warn: (...args) => warns.push(args) });
  await assert.doesNotReject(() => probe.stop("session-b"));
  assert.equal(warns.length, 1);
  assert.match(String(warns[0][0]), /single provider exploded/);
});

test("makeActivityProbe.stop 成功后不 warn", async () => {
  const warns = [];
  const stops = [];
  const ctx = {
    async waterfall() {
      return [];
    },
    async parallel(name, payload) {
      stops.push(payload.sessionId);
    },
  };
  const probe = makeActivityProbe(ctx, { warn: (...args) => warns.push(args) });
  await probe.stop("session-c");
  assert.deepEqual(stops, ["session-c"]);
  assert.deepEqual(warns, []);
});

test("makeActivityProbe 在 ctx 缺少 events mixin 时返回 null（由路由层降级处理）", () => {
  assert.equal(makeActivityProbe({}), null);
  assert.equal(makeActivityProbe(undefined), null);
  // 只有 waterfall 没有 parallel 也一样不能用：stop 会 TypeError
  assert.equal(makeActivityProbe({ async waterfall() {} }), null);
});
