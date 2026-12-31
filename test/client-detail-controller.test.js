// 详情缓存 / 在途请求 controller 的直接行为测试（不依赖 React 桩）。
//
// createDetailController 从 ArchiveManagerPage 抽出后，缓存命中、软错误不缓存、
// 重试、竞态作废、收起作废、卸载后丢弃都能脱离组件树直接验证。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadClient } from "./client-loader.js";

const client = await loadClient();
const createDetailController = client.__pure.createDetailController;

/** 排空微任务（controller 内部用原生 Promise，不依赖 fake timer）。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeController(fetchDetail, extra = {}) {
  const states = [];
  const controller = createDetailController({
    fetchDetail,
    onChange: (state) => states.push(state),
    ...extra,
  });
  return { controller, states };
}

test("详情 controller：缓存命中立即返回缓存值；retry 先删缓存再重新请求", async () => {
  let calls = 0;
  const firstValue = { firstUserMessage: "第一条", eventCount: 2, eventCountExact: true };
  const secondValue = { firstUserMessage: "重试后的新内容", eventCount: 3, eventCountExact: true };
  const { controller, states } = makeController(async (sessionId) => {
    calls += 1;
    assert.equal(sessionId, "s1");
    return calls === 1 ? firstValue : secondValue;
  });

  controller.open("s1");
  assert.deepEqual(states, [{ id: "s1", loading: true, value: null, error: null }]);
  await settle();
  assert.equal(states.length, 2);
  assert.deepEqual(states[1], { id: "s1", loading: false, value: firstValue, error: null });
  assert.equal(controller.hasCached("s1"), true);
  assert.equal(calls, 1);

  // 再次打开同一行：命中缓存，立即回调，不再请求
  states.length = 0;
  const hit = controller.open("s1");
  assert.deepEqual(hit, { id: "s1", loading: false, value: firstValue, error: null });
  assert.deepEqual(states, [{ id: "s1", loading: false, value: firstValue, error: null }]);
  assert.equal(calls, 1, "缓存命中不得重新请求");

  // retry 必须先删缓存再强制重新请求，而不是又命中旧缓存
  states.length = 0;
  controller.retry("s1");
  assert.deepEqual(states, [{ id: "s1", loading: true, value: null, error: null }]);
  assert.equal(calls, 2, "retry 必须强制重新请求");
  await settle();
  assert.deepEqual(states[1], { id: "s1", loading: false, value: secondValue, error: null });
  assert.equal(controller.hasCached("s1"), true);
  // 缓存值被新响应替换
  states.length = 0;
  controller.open("s1");
  assert.deepEqual(states, [{ id: "s1", loading: false, value: secondValue, error: null }]);
  assert.equal(calls, 2);
});

test("详情 controller：软错误照常展示但不缓存，重试成功后进缓存", async () => {
  const softError = { firstUserMessage: null, eventCount: 0, error: "zstd 损坏" };
  const recovered = { firstUserMessage: "恢复后的正文", eventCount: 1, eventCountExact: true };
  const retried = { firstUserMessage: "再试一次", eventCount: 2, eventCountExact: true };
  const responses = [softError, recovered, retried];
  let calls = 0;
  const { controller, states } = makeController(async () => {
    const response = responses[calls];
    calls += 1;
    return response;
  });

  controller.open("s1");
  await settle();
  assert.deepEqual(states[states.length - 1], {
    id: "s1", loading: false, value: softError, error: null,
  });
  assert.equal(controller.hasCached("s1"), false, "软错误响应绝不能进缓存");

  // 未命中缓存 → 再次 open 也会重新请求（证明没有偷偷缓存软错误）
  controller.open("s1");
  assert.equal(calls, 2);
  await settle();
  assert.equal(controller.hasCached("s1"), true, "非软错误的成功响应应进缓存");
  assert.deepEqual(states[states.length - 1], {
    id: "s1", loading: false, value: recovered, error: null,
  });

  // 重试：显式删缓存后重新请求，拿到新值
  controller.retry("s1");
  assert.equal(calls, 3);
  await settle();
  assert.deepEqual(states[states.length - 1], {
    id: "s1", loading: false, value: retried, error: null,
  });
  assert.equal(controller.hasCached("s1"), true);
});

test("详情 controller：硬错误（fetch 拒绝）展示错误、不进缓存，retry 重新请求成功", async () => {
  const okValue = { firstUserMessage: "成功", eventCount: 4, eventCountExact: true };
  let calls = 0;
  const { controller, states } = makeController(async () => {
    calls += 1;
    if (calls === 1) throw new Error("磁盘读失败");
    return okValue;
  });

  controller.open("s1");
  await settle();
  assert.deepEqual(states[states.length - 1], {
    id: "s1", loading: false, value: null, error: "磁盘读失败",
  });
  assert.equal(controller.hasCached("s1"), false);

  controller.retry("s1");
  assert.equal(calls, 2);
  await settle();
  assert.deepEqual(states[states.length - 1], {
    id: "s1", loading: false, value: okValue, error: null,
  });
  assert.equal(controller.hasCached("s1"), true);
});

test("详情 controller：打开缓存行时，旧的未缓存在途响应被丢弃（不再卡在永久加载中）", async () => {
  const cachedA = { firstUserMessage: "A 的正文", eventCount: 1, eventCountExact: true };
  const slow = deferred();
  let calls = 0;
  const { controller, states } = makeController((sessionId) => {
    calls += 1;
    if (sessionId === "a") return Promise.resolve(cachedA);
    if (sessionId === "slow") return slow.promise;
    throw new Error("unexpected " + sessionId);
  });

  controller.open("a");
  await settle();
  assert.equal(controller.hasCached("a"), true);

  // 展开未缓存的 slow 行（在途），随后马上切到已缓存的 a 行
  states.length = 0;
  controller.open("slow");
  assert.deepEqual(states, [{ id: "slow", loading: true, value: null, error: null }]);
  controller.open("a");
  assert.deepEqual(states[1], { id: "a", loading: false, value: cachedA, error: null });

  // 旧的在途请求后回来：序号已过期，不得覆盖当前已缓存行，也不得写缓存
  slow.resolve({ firstUserMessage: "slow 的迟到正文", eventCount: 9, eventCountExact: true });
  await settle();
  assert.equal(states.length, 2, "过期的在途响应不得再触发 onChange");
  assert.deepEqual(states[1], { id: "a", loading: false, value: cachedA, error: null });
  assert.equal(controller.hasCached("slow"), false, "过期响应也不得写缓存");
  assert.equal(calls, 2);
});

test("详情 controller：收起（close）作废在途响应", async () => {
  const pending = deferred();
  const { controller, states } = makeController(() => pending.promise);

  controller.open("s1");
  assert.equal(states.length, 1);
  controller.close();
  pending.resolve({ firstUserMessage: "迟到", eventCount: 1, eventCountExact: true });
  await settle();
  assert.equal(states.length, 1, "收起后旧响应不得再回调");
  assert.equal(controller.hasCached("s1"), false, "收起后旧响应不得写缓存");
});

test("详情 controller：isAlive() 失效后（成功/失败）都不再回调、不写缓存", async () => {
  // 成功响应路径
  const pendingOk = deferred();
  let alive = true;
  const okRun = makeController(() => pendingOk.promise, { isAlive: () => alive });
  okRun.controller.open("s1");
  assert.equal(okRun.states.length, 1);
  alive = false;
  pendingOk.resolve({ firstUserMessage: "迟到成功", eventCount: 1, eventCountExact: true });
  await settle();
  assert.equal(okRun.states.length, 1, "isAlive=false 后成功响应不得回调");
  assert.equal(okRun.controller.hasCached("s1"), false, "isAlive=false 后不得写缓存");

  // 失败响应路径
  const pendingFail = deferred();
  let alive2 = true;
  const failRun = makeController(() => pendingFail.promise, { isAlive: () => alive2 });
  failRun.controller.open("s2");
  assert.equal(failRun.states.length, 1);
  alive2 = false;
  pendingFail.reject(new Error("迟到失败"));
  await settle();
  assert.equal(failRun.states.length, 1, "isAlive=false 后失败响应也不得回调");

  // 已经失效时 open：不回调、不发请求
  let called = 0;
  const deadRun = makeController(async () => { called += 1; return {}; }, { isAlive: () => false });
  deadRun.controller.open("s3");
  await settle();
  assert.equal(called, 0);
  assert.equal(deadRun.states.length, 0);
  assert.equal(deadRun.controller.hasCached("s3"), false);
});

test("详情 controller：复合 key（session:<id> / trash:<id>）缓存隔离，retry 只清对应 key", async () => {
  const values = {
    "session:same": { firstUserMessage: "归档正文", eventCount: 1, eventCountExact: true },
    "trash:same": { firstUserMessage: "回收站正文", eventCount: 2, eventCountExact: true },
  };
  const calls = [];
  const { controller, states } = makeController(async (key) => {
    calls.push(key);
    return values[key];
  });

  controller.open("session:same");
  await settle();
  controller.open("trash:same");
  await settle();
  assert.deepEqual(calls, ["session:same", "trash:same"], "fetchDetail 收到完整复合 key");
  assert.equal(controller.hasCached("session:same"), true);
  assert.equal(controller.hasCached("trash:same"), true);

  // 两个 key 各自命中自己的缓存，不互相覆盖
  states.length = 0;
  controller.open("session:same");
  assert.deepEqual(states, [{ id: "session:same", loading: false, value: values["session:same"], error: null }]);
  controller.open("trash:same");
  assert.deepEqual(states[1], { id: "trash:same", loading: false, value: values["trash:same"], error: null });
  assert.equal(calls.length, 2, "缓存命中不得重新请求");

  // retry 只删目标 key 的缓存并重新请求它
  states.length = 0;
  controller.retry("trash:same");
  assert.deepEqual(states[0], { id: "trash:same", loading: true, value: null, error: null });
  assert.deepEqual(calls, ["session:same", "trash:same", "trash:same"]);
  await settle();
  assert.equal(controller.hasCached("session:same"), true, "另一 key 的缓存不受影响");
  assert.equal(controller.hasCached("trash:same"), true);
  states.length = 0;
  controller.open("session:same");
  assert.deepEqual(states, [{ id: "session:same", loading: false, value: values["session:same"], error: null }]);
});
