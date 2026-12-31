// 宿主内存活体探针（makeLiveProbe）测试：判断 root 及其 parentSession 子孙里
// 哪些会话仍被宿主加载；覆盖 root 命中、直接子孙、经冷中间层子孙、无活体不读盘、
// 服务缺失与抛错降级。
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLiveProbe } from "../lib/index.js";

function makeLog() {
  const warns = [];
  return { warns, warn: (...args) => warns.push(args) };
}

test("makeLiveProbe：root 仍在宿主内存时返回 root，不读取持久化列表", async () => {
  let persistenceListed = 0;
  const ctx = {
    get(name) {
      if (name === "sessions") {
        return { list: () => [{ id: "root-1", header: { id: "root-1" } }] };
      }
      if (name === "sessionPersistence") {
        return { async list() { persistenceListed += 1; return []; } };
      }
      return null;
    },
  };
  const probe = makeLiveProbe(ctx, makeLog());
  assert.deepEqual(await probe.liveMembers("root-1"), ["root-1"]);
  assert.equal(persistenceListed, 0);
});

test("makeLiveProbe：直接子会话仍 live 时返回该子孙 id", async () => {
  const ctx = {
    get(name) {
      if (name === "sessions") {
        return {
          list: () => [
            { id: "child-1", header: { id: "child-1", parentSession: "root-1" } },
            { id: "other", header: { id: "other" } },
          ],
        };
      }
      return null;
    },
  };
  const probe = makeLiveProbe(ctx, makeLog());
  assert.deepEqual(await probe.liveMembers("root-1"), ["child-1"]);
  assert.deepEqual(await probe.liveMembers("other"), ["other"]);
  assert.deepEqual(await probe.liveMembers("unrelated-root"), []);
});

test("makeLiveProbe：活体子孙经冷中间层仍能沿持久化 header 祖先链命中 root", async () => {
  let persistenceListed = 0;
  const ctx = {
    get(name) {
      if (name === "sessions") {
        return { list: () => [{ id: "live-leaf", header: { id: "live-leaf", parentSession: "cold-mid" } }] };
      }
      if (name === "sessionPersistence") {
        return {
          async list() {
            persistenceListed += 1;
            return [
              { header: { id: "cold-mid", parentSession: "root-1" } },
              { header: { id: "root-1" } },
            ];
          },
        };
      }
      return null;
    },
  };
  const probe = makeLiveProbe(ctx, makeLog());
  assert.deepEqual(await probe.liveMembers("root-1"), ["live-leaf"]);
  assert.equal(persistenceListed, 1);
  assert.deepEqual(await probe.liveMembers("cold-mid"), ["live-leaf"]);
});

test("makeLiveProbe：无活体会话或无带 parentSession 的活体会话时不读取持久化列表", async () => {
  let persistenceListed = 0;
  const ctx = {
    get(name) {
      if (name === "sessions") return { list: () => [] };
      if (name === "sessionPersistence") return { async list() { persistenceListed += 1; return []; } };
      return null;
    },
  };
  const probe = makeLiveProbe(ctx, makeLog());
  assert.deepEqual(await probe.liveMembers("root-1"), []);
  assert.equal(persistenceListed, 0);

  const noParentCtx = {
    get(name) {
      if (name === "sessions") return { list: () => [{ id: "plain", header: { id: "plain" } }] };
      if (name === "sessionPersistence") return { async list() { persistenceListed += 1; return []; } };
      return null;
    },
  };
  const probe2 = makeLiveProbe(noParentCtx, makeLog());
  assert.deepEqual(await probe2.liveMembers("root-1"), []);
  assert.equal(persistenceListed, 0);
});

test("makeLiveProbe：服务缺失或抛错时安全降级为空并记录 warn", async () => {
  const log = makeLog();
  const probe = makeLiveProbe({ get() { return null; } }, log);
  assert.deepEqual(await probe.liveMembers("root-1"), []);
  assert.equal(log.warns.length, 0);

  const failingLog = makeLog();
  const failing = makeLiveProbe({
    get(name) {
      if (name === "sessions") {
        return { list() { throw new Error("sessions list failed"); } };
      }
      return null;
    },
  }, failingLog);
  assert.deepEqual(await failing.liveMembers("root-1"), []);
  assert.equal(failingLog.warns.length, 1);

  const throwingLog = makeLog();
  const throwing = makeLiveProbe({ get() { throw new Error("service unavailable"); } }, throwingLog);
  assert.deepEqual(await throwing.liveMembers("root-1"), []);
  assert.equal(throwingLog.warns.length, 0);
});
