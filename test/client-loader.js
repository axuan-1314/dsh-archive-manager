// client.js 的加载器：把浏览器半跑进假模块环境，取它的导出。
//
// client.js 挂在 window.__ModuleLoader__ 上、用 require("react") 取 react，
// 不能直接 import。所有前端测试共用这一份加载器。
//
// 两种模式：
//   loadClient({ render: false })（默认）—— createElement 返回 null，只够跑纯函数
//   loadClient({ render: true })          —— createElement 产出可遍历的元素树
//                                             { type, props, children }
//
// 额外的交互式运行时（mountPage）：
//   · 真实 useState（函数式更新）/useRef/useCallback/useEffect（依赖浅比较、
//     deps 变化先跑上次 cleanup 再跑新 effect、卸载时跑全部 cleanup）；
//   · 可控 fake fetch（按 endpoint 名注入响应、记录请求体、可返回 deferred promise）；
//   · 可控 fake timers（advanceTimers/runTimers）；
//   · 最小 document / fakeWindow 事件桩（visibilitychange / focus）；
//   · 最小焦点模型：宿主节点按身份路径（兄弟元素带 key 按 key 协调，否则按数组下标）跨渲染
//     复用（近似真实 DOM 节点），带 isConnected / focus() / blur()；click 先聚焦可聚焦元素，
//     autoFocus 在宿主挂载时聚焦（disabled 跳过），document.activeElement 随焦点变化，
//     page.lastFocused 记录最近聚焦的元素；
//   · keyDown 从目标沿宿主 parent 链向上冒泡到祖先 onKeyDown（preventDefault /
//     stopPropagation 生效）；
//   · 所有全局替换在 unmount 时恢复，避免测试之间串味。
//
// 已知与 React 的偏差（有意保持最小实现）：
//   · 非 act 包裹的异步 setState 不模拟 React 18 自动批处理，会逐个同步重渲染；
//   · 组件尾部 hook 数量减少时不会像 React 那样抛错（多余槽位原样保留，
//     后续再增加 hook 时可能复用旧状态）；
//   · deps 变化重跑 effect 时，若某个旧 cleanup 抛错：先跑完本轮所有旧
//     cleanup 再抛 AggregateError，本轮其余待执行的新 effect 全部不执行
//     （不会拿着没清干净的旧订阅再挂新订阅）；
//   · unmount 时所有 effect cleanup / ref(null) 的异常收集完后统一抛
//     AggregateError，其余清理照常执行（全局桩在 finally 里恢复）；
//   · mountPage 初始化失败时会尝试 unmount 清理环境；若 unmount cleanup 又
//     抛错会被吞掉，只抛初始化失败的主错误（不覆盖主因）；
//   · 事件只做 keyDown 冒泡（click/change 仍只调用目标自身 handler）；
//     autoFocus 只在宿主首次挂载时生效（复用的宿主不会重复聚焦）。
//
// 未调用 mountPage 时（renderPageOnce、直接调用组件），hook 退回旧的无状态桩行为：
// useState 只取初始值、useEffect 不执行、useCallback 原样返回、useRef 每次新建。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** 源码入口路径。 */
const CLIENT_PATH = join(import.meta.dirname, "..", "client.js");
/** 与 client.js 的 API_PREFIX 保持一致：fake fetch 用它从 URL 里拆出 endpoint 名。 */
const API_PREFIX = "api/dsh-archive-manager/";
/** flush 用真实 setImmediate 排空微任务；client.js 不会碰它。 */
const nativeSetImmediate = globalThis.setImmediate?.bind(globalThis)
  ?? ((fn) => { Promise.resolve().then(fn); });

/** 最近一次 loadClient 的结果（renderPageOnce / mountPage 默认用它）。 */
let lastLoaded = null;
/** 每个 loadClient 出来的 exports 对应自己的 fakeWindow / render 开关。 */
const clientMeta = new WeakMap();

// ---- 有状态 hook 运行时（仅 mountPage 渲染期间 activeInstance 非 null）----
// 单线程内同一时刻只渲染一棵树，因此 activeInstance / activeRenderCtx 用模块级变量即可。
let activeInstance = null;
let activeRenderCtx = null;

function depsEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

function hookUseState(initial) {
  if (activeInstance === null) {
    return [typeof initial === "function" ? initial() : initial, () => {}];
  }
  const inst = activeInstance;
  const index = inst.cursor;
  inst.cursor += 1;
  let slot = inst.hooks[index];
  if (slot === undefined) {
    const value = typeof initial === "function" ? initial() : initial;
    slot = { kind: "state", value, setter: null };
    slot.setter = (update) => {
      if (inst.unmounted) return;
      const next = typeof update === "function" ? update(slot.value) : update;
      if (Object.is(next, slot.value)) return; // 值相同跳过重渲染
      slot.value = next;
      inst.runtime.scheduleUpdate(inst);
    };
    inst.hooks[index] = slot;
  } else if (slot.kind !== "state") {
    throw new Error(`hook 顺序发生变化：useState 读到了 ${slot.kind}`);
  }
  return [slot.value, slot.setter];
}

function hookUseEffect(effect, deps) {
  if (activeInstance === null) return; // 旧的无状态桩：effect 不执行
  const inst = activeInstance;
  const index = inst.cursor;
  inst.cursor += 1;
  let slot = inst.hooks[index];
  if (slot === undefined) {
    slot = { kind: "effect", initialized: false, deps: undefined, cleanup: undefined };
    inst.hooks[index] = slot;
  } else if (slot.kind !== "effect") {
    throw new Error(`hook 顺序发生变化：useEffect 读到了 ${slot.kind}`);
  }
  const shouldRun = !slot.initialized || deps === undefined || !depsEqual(slot.deps, deps);
  if (shouldRun && activeRenderCtx !== null) {
    activeRenderCtx.pendingEffects.push({ instance: inst, slot, effect, deps });
  }
}

function hookUseRef(initial) {
  if (activeInstance === null) return { current: initial };
  const inst = activeInstance;
  const index = inst.cursor;
  inst.cursor += 1;
  let slot = inst.hooks[index];
  if (slot === undefined) {
    slot = { kind: "ref", ref: { current: initial } };
    inst.hooks[index] = slot;
  } else if (slot.kind !== "ref") {
    throw new Error(`hook 顺序发生变化：useRef 读到了 ${slot.kind}`);
  }
  return slot.ref;
}

function hookUseCallback(fn, deps) {
  if (activeInstance === null) return fn;
  const inst = activeInstance;
  const index = inst.cursor;
  inst.cursor += 1;
  let slot = inst.hooks[index];
  if (slot === undefined) {
    slot = { kind: "callback", fn, deps };
    inst.hooks[index] = slot;
    return fn;
  }
  if (slot.kind !== "callback") {
    throw new Error(`hook 顺序发生变化：useCallback 读到了 ${slot.kind}`);
  }
  // 与 React 一致：不传 deps 时每次渲染都返回新函数
  if (deps !== undefined && depsEqual(slot.deps, deps)) return slot.fn;
  slot.fn = fn;
  slot.deps = deps;
  return fn;
}

/**
 * 加载 client.js 的导出。
 * @param {{ render?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function loadClient(options = {}) {
  const source = await readFile(CLIENT_PATH, "utf8");
  let loaded = null;
  let renderMode = options.render === true;

  /**
   * @param {unknown} type
   * @param {object | null} props
   */
  function createElement(type, props) {
    if (!renderMode) return null;
    const children = Array.prototype.slice.call(arguments, 2);
    return { type, props: props ?? {}, children };
  }

  const react = {
    useState: hookUseState,
    useEffect: hookUseEffect,
    useRef: hookUseRef,
    useCallback: hookUseCallback,
    createElement,
  };

  /**
   * @param {string} name
   */
  function requireStub(name) {
    if (name === "react") return react;
    throw new Error(`unexpected require: ${name}`);
  }

  // fakeWindow：经 new Function("window", source) 作为形参注入，client.js 里的
  // `window` 始终指向它（不是 globalThis.window）。focus 监听挂在它上面。
  const windowListeners = new Map();
  const fakeWindow = {
    __ModuleLoader__: {
      load({ id, factory }) {
        loaded = { id, exports: factory(requireStub) };
      },
    },
    addEventListener(type, listener) {
      if (typeof listener !== "function") return;
      const key = String(type);
      if (!windowListeners.has(key)) windowListeners.set(key, []);
      const list = windowListeners.get(key);
      if (!list.includes(listener)) list.push(listener);
    },
    removeEventListener(type, listener) {
      const list = windowListeners.get(String(type));
      if (!list) return;
      const at = list.indexOf(listener);
      if (at >= 0) list.splice(at, 1);
    },
  };

  // 用形参注入 window，避免污染全局；读的是本仓库自己的 client.js
  const run = new Function("window", source);
  run(fakeWindow);
  assert.ok(loaded !== null, "client.js 必须调用 __ModuleLoader__.load");
  assert.equal(loaded.id, "dsh-archive-manager");
  lastLoaded = loaded.exports;
  clientMeta.set(loaded.exports, {
    fakeWindow,
    windowListeners,
    enableRender() { renderMode = true; },
  });
  return loaded.exports;
}

/**
 * 深度优先收集元素树里的所有节点。
 * @param {any} node
 * @param {any[]} [out]
 * @returns {any[]}
 */
export function walk(node, out = []) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (typeof node === "object" && typeof node.type !== "undefined") {
    out.push(node);
    for (const child of node.children) walk(child, out);
  }
  return out;
}

/**
 * 找出指定 type 的节点。
 * @param {any} tree
 * @param {unknown} type
 * @returns {any[]}
 */
export function findAll(tree, type) {
  return walk(tree).filter((node) => node.type === type);
}

/**
 * 单遍渲染主面板，返回元素树。
 *
 * 不执行 effect、不重渲染（hook 走无状态桩）。保留给「首屏能不能拼出来」这类
 * 结构测试与旧用法；要验证交互/状态变化请用 mountPage。
 * @returns {any}
 */
export function renderPageOnce() {
  assert.ok(lastLoaded !== null, "必须先调用 loadClient({ render: true })");
  return lastLoaded.__internals.ArchiveManagerPage({});
}

// ---- 以下为交互式页面运行时 ----

function makeEvent(target, extra = {}) {
  const event = {
    target,
    currentTarget: target,
    defaultPrevented: false,
    _stopped: false,
    preventDefault() { event.defaultPrevented = true; },
    stopPropagation() { event._stopped = true; },
  };
  return Object.assign(event, extra);
}

function nodeText(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (typeof node === "object") {
    const children = Array.isArray(node.children) ? node.children : [];
    return children.map(nodeText).join("");
  }
  return "";
}

function restoreGlobal(name, descriptor) {
  if (descriptor === undefined) {
    try {
      delete globalThis[name];
    } catch {
      // ignore
    }
  } else {
    Object.defineProperty(globalThis, name, descriptor);
  }
}

/**
 * 挂载主面板（或 options.component）到最小可用运行时，返回可交互的页面句柄。
 *
 * @param {{
 *   client?: any,
 *   component?: Function,
 *   props?: object,
 *   handlers?: Record<string, Function | any>,
 *   ctx?: any,
 *   services?: Record<string, any>,
 *   workspaces?: { getSnapshot: Function, subscribe: Function },
 *   hidden?: boolean,
 * }} [options]
 * @returns {any}
 */
export function mountPage(options = {}) {
  const client = options.client ?? lastLoaded;
  assert.ok(client !== null && client !== undefined, "必须先调用 loadClient()");
  const meta = clientMeta.get(client);
  assert.ok(meta !== undefined, "mountPage 的 client 必须来自 loadClient()");
  meta.enableRender();

  const Page = options.component ?? client.__internals.ArchiveManagerPage;
  assert.equal(typeof Page, "function", "找不到要挂载的页面组件");
  const rootProps = options.props ?? {};

  // ---- 保存全局原始状态 ----
  const globalNames = ["document", "fetch", "setInterval", "clearInterval", "setTimeout", "clearTimeout"];
  const originalGlobals = {};
  for (const name of globalNames) originalGlobals[name] = Object.getOwnPropertyDescriptor(globalThis, name);
  let globalsRestored = false;
  function restoreGlobals() {
    if (globalsRestored) return;
    globalsRestored = true;
    for (const name of globalNames) restoreGlobal(name, originalGlobals[name]);
  }

  // ---- 运行时状态（闭包变量，unmount 后由 cleanup 清干净）----
  const instances = new Map(); // path -> 嵌套函数组件实例
  let refsByPath = new Map();
  const refHandles = new Map();
  let hostByPath = new Map(); // 上次提交的宿主节点（按路径跨渲染复用，近似真实 DOM 节点）
  let activeElement = null; // fake document.activeElement
  let lastFocused = null;
  let currentTree = null;
  let dirty = false;
  let batching = 0;
  let rendering = false;
  let flushing = false;
  let unmounted = false;

  const runtime = {
    scheduleUpdate(inst) {
      if (unmounted || inst.unmounted) return;
      dirty = true;
      if (rendering || flushing || batching > 0) return;
      flushRender();
    },
  };

  // ---- fake document ----
  const styleElements = new Map();
  const appendedStyleNodes = [];
  const documentListeners = new Map();
  function addListener(map, type, listener) {
    if (typeof listener !== "function") return;
    const key = String(type);
    if (!map.has(key)) map.set(key, []);
    const list = map.get(key);
    if (!list.includes(listener)) list.push(listener);
  }
  function removeListener(map, type, listener) {
    const list = map.get(String(type));
    if (!list) return;
    const at = list.indexOf(listener);
    if (at >= 0) list.splice(at, 1);
  }
  function dispatchListeners(map, type, event) {
    const list = map.get(String(type));
    if (!list || list.length === 0) return 0;
    const snapshot = list.slice();
    act(() => {
      for (const listener of snapshot) listener.call(null, event);
    });
    return snapshot.length;
  }
  const fakeDocument = {
    hidden: options.hidden === true,
    get activeElement() { return activeElement; },
    set activeElement(node) { activeElement = node ?? null; },
    head: {
      appendChild(node) {
        appendedStyleNodes.push(node);
        if (node !== null && typeof node === "object" && typeof node.id === "string" && node.id.length > 0) {
          styleElements.set(node.id, node);
        }
        return node;
      },
    },
    getElementById(id) {
      return styleElements.get(String(id)) ?? null;
    },
    createElement(tagName) {
      return { tagName: String(tagName).toUpperCase(), id: "", textContent: "" };
    },
    addEventListener(type, listener) { addListener(documentListeners, type, listener); },
    removeEventListener(type, listener) { removeListener(documentListeners, type, listener); },
  };

  // ---- fake timers ----
  let fakeNow = 0;
  let nextTimerId = 1;
  const timers = new Map();
  function normalizeDelay(delay) {
    const n = Number(delay);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  function fakeSetTimeout(fn, delay, ...args) {
    if (typeof fn !== "function") return 0;
    const id = nextTimerId;
    nextTimerId += 1;
    const wait = normalizeDelay(delay);
    timers.set(id, { id, fn, args, due: fakeNow + wait, interval: null });
    return id;
  }
  function fakeSetInterval(fn, delay, ...args) {
    if (typeof fn !== "function") return 0;
    const id = nextTimerId;
    nextTimerId += 1;
    const wait = normalizeDelay(delay);
    timers.set(id, { id, fn, args, due: fakeNow + wait, interval: wait > 0 ? wait : 1 });
    return id;
  }
  function fakeClearTimer(id) {
    timers.delete(id);
  }
  function advanceTimers(ms = 0) {
    if (unmounted) return fakeNow;
    const span = Number(ms);
    const target = fakeNow + (Number.isFinite(span) && span > 0 ? span : 0);
    let guard = 0;
    for (;;) {
      let picked = null;
      for (const timer of timers.values()) {
        if (timer.due > target) continue;
        if (picked === null || timer.due < picked.due || (timer.due === picked.due && timer.id < picked.id)) {
          picked = timer;
        }
      }
      if (picked === null) break;
      guard += 1;
      if (guard > 10000) throw new Error("fake timer 执行次数超过上限（可能陷入循环定时器）");
      fakeNow = Math.max(fakeNow, picked.due);
      if (picked.interval !== null) {
        picked.due = fakeNow + picked.interval;
      } else {
        timers.delete(picked.id);
      }
      act(() => {
        picked.fn(...picked.args);
      });
    }
    fakeNow = target;
    return fakeNow;
  }
  function runTimers() {
    return advanceTimers(0);
  }

  // ---- fake fetch ----
  const requests = [];
  const handlers = new Map(Object.entries(options.handlers ?? {}));
  const defaultHandlers = {
    list: () => ({ ok: true, value: { items: [], total: 0, scannedAt: null } }),
    stats: () => ({ ok: true, value: { archived: 0, trashed: 0, trashBytes: 0, totalSessions: 0 } }),
    "trash/list": () => ({ ok: true, value: { entries: [], totalBytes: 0 } }),
    detail: () => ({ ok: true, value: { firstUserMessage: null, eventCount: 0, eventCountExact: true } }),
  };
  function resolveHandler(endpoint) {
    if (handlers.has(endpoint)) return handlers.get(endpoint);
    if (Object.prototype.hasOwnProperty.call(defaultHandlers, endpoint)) return defaultHandlers[endpoint];
    return () => ({ ok: true, value: null });
  }
  function toEnvelope(result) {
    if (result !== null && typeof result === "object" && typeof result.ok === "boolean") return result;
    return { ok: true, value: result === undefined ? null : result };
  }
  async function fakeFetch(url, init = {}) {
    const rawUrl = String(url);
    const endpoint = rawUrl.startsWith(API_PREFIX) ? rawUrl.slice(API_PREFIX.length) : rawUrl;
    let body;
    if (typeof init.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else {
      body = init.body === undefined ? {} : init.body;
    }
    const record = {
      url: rawUrl,
      endpoint,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body,
      rawBody: init.body,
    };
    requests.push(record);
    const handler = resolveHandler(endpoint);
    const result = typeof handler === "function" ? await handler(body, record) : await handler;
    const envelope = toEnvelope(result);
    const status = Number.isFinite(Number(envelope.status))
      ? Number(envelope.status)
      : (envelope.ok === true ? 200 : 500);
    const payload = Object.assign({}, envelope);
    delete payload.status;
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() { return payload; },
    };
  }

  // ---- ctx / apply ----
  const registrations = [];
  const slotInjectCalls = [];
  const services = Object.assign({}, options.services ?? {});
  if (options.workspaces !== undefined && options.workspaces !== null) {
    services.workspaces = { list: options.workspaces };
  }
  const defaultCtx = {
    slots: {
      inject(name, factory) {
        slotInjectCalls.push(name);
        if (typeof factory === "function") return factory();
        return undefined;
      },
      register(config, component) {
        registrations.push({ config, component });
        return () => {};
      },
    },
    get(name) {
      if (Object.prototype.hasOwnProperty.call(services, name)) return services[name];
      return null;
    },
  };
  const effectiveCtx = options.ctx ?? defaultCtx;

  // ---- 渲染 ----
  // 兄弟节点的身份路径：与 React 的协调规则一致——元素带 key 就按 key 匹配（重排/增删时
  // 同一 key 复用节点，被移除的 key 不再匹配任何新节点），否则退回数组下标。
  // 只按 path 下标复用会让「列表 [s1] → [s2]」的 s2 复用 s1 的节点，旧触发元素永远 isConnected。
  function childSegment(child, index) {
    if (child !== null && typeof child === "object" && !Array.isArray(child)) {
      const props = child.props;
      if (props !== null && typeof props === "object" && props.key !== undefined && props.key !== null) {
        return "key:" + String(props.key);
      }
    }
    return String(index);
  }

  // 宿主节点（type 为字符串的元素）跨渲染按身份路径复用：React 的同一个 DOM 节点不会因为
  // 一次 setState 就换身份，焦点捕获/还原（document.activeElement + isConnected）依赖这一点。
  function createHost(type, props, parent) {
    const host = {
      type,
      props,
      children: [],
      parent: parent ?? null,
      isConnected: false,
      focus() {
        if (host.isConnected === false) return;
        lastFocused = host;
        activeElement = host;
      },
      blur() {
        if (activeElement === host) activeElement = null;
      },
      click() {
        if (host.props && typeof host.props.onClick === "function") {
          act(() => { host.props.onClick(makeEvent(host)); });
        }
      },
    };
    return host;
  }

  function renderNode(node, path, ctx, parentHost = null) {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node === "string" || typeof node === "number") return [node];
    if (Array.isArray(node)) {
      const out = [];
      for (let i = 0; i < node.length; i += 1) {
        const rendered = renderNode(node[i], `${path}.${childSegment(node[i], i)}`, ctx, parentHost);
        for (const item of rendered) out.push(item);
      }
      return out;
    }
    if (typeof node !== "object" || typeof node.type === "undefined") return [];
    if (typeof node.type === "function") {
      const comp = node.type;
      const keyPart = node.props && node.props.key !== undefined ? String(node.props.key) : "";
      const key = `${path}:${comp.name || "anonymous"}:${keyPart}`;
      let inst = instances.get(key);
      if (inst === undefined || inst.type !== comp) {
        inst = { type: comp, hooks: [], cursor: 0, unmounted: false, runtime };
        instances.set(key, inst);
      }
      inst.cursor = 0;
      const prevInstance = activeInstance;
      activeInstance = inst;
      let output;
      try {
        output = comp(node.props ?? {});
      } finally {
        activeInstance = prevInstance;
      }
      return renderNode(output, `${key}/out`, ctx, parentHost);
    }
    const props = node.props ?? {};
    let host = hostByPath.get(path);
    if (host === undefined || host.type !== node.type) {
      host = createHost(node.type, props, parentHost);
    } else {
      host.props = props;
      host.parent = parentHost ?? null;
    }
    ctx.hosts.set(path, host);
    const children = [];
    const rawChildren = Array.isArray(node.children) ? node.children : [];
    for (let i = 0; i < rawChildren.length; i += 1) {
      const rendered = renderNode(rawChildren[i], `${path}.${childSegment(rawChildren[i], i)}`, ctx, host);
      for (const item of rendered) children.push(item);
    }
    host.children = children;
    if (typeof props.ref === "function") ctx.refs.set(path, { ref: props.ref, host });
    return [host];
  }

  function commitHosts(nextHosts) {
    const autoFocusHosts = [];
    for (const [path, host] of nextHosts) {
      const prev = hostByPath.get(path);
      const isNew = prev !== host;
      host.isConnected = true;
      // autoFocus 只在宿主首次挂载时生效（与 React 一致）；disabled 的控件不聚焦
      if (isNew && host.props && host.props.autoFocus === true && host.props.disabled !== true) {
        autoFocusHosts.push(host);
      }
    }
    for (const [path, old] of hostByPath) {
      if (nextHosts.get(path) !== old) old.isConnected = false;
    }
    hostByPath = nextHosts;
    // 原焦点节点被移除后 activeElement 回到空（近似浏览器把焦点退回 body）
    if (activeElement !== null && activeElement !== undefined && activeElement.isConnected === false) {
      activeElement = null;
    }
    for (const host of autoFocusHosts) host.focus();
  }

  function commitRefs(nextRefs) {
    for (const [path, old] of refsByPath) {
      const next = nextRefs.get(path);
      if (next === undefined || next.ref !== old.ref) {
        if (typeof old.ref === "function") old.ref(null);
      }
    }
    for (const [path, entry] of nextRefs) {
      let handle = refHandles.get(path);
      if (handle === undefined || handle.type !== entry.host.type) {
        handle = {
          type: entry.host.type,
          host: entry.host,
          focus() {
            if (handle.host !== null && handle.host !== undefined && handle.host.isConnected) handle.host.focus();
            else lastFocused = handle;
          },
          blur() {
            if (handle.host !== null && handle.host !== undefined) handle.host.blur();
          },
          click() {
            if (handle.host !== null && handle.host !== undefined) handle.host.click();
          },
        };
        refHandles.set(path, handle);
      }
      handle.host = entry.host;
      const prevEntry = refsByPath.get(path);
      if (prevEntry !== undefined && prevEntry.ref === entry.ref && prevEntry.host.type === entry.host.type) continue;
      entry.ref(handle);
    }
    refsByPath = nextRefs;
  }

  function runEffects(pendingEffects) {
    // 先跑全部 cleanup，再跑全部 effect（与 React 被动 effect 的提交顺序一致）。
    // deps 变化重跑 effect 时旧 cleanup 抛错不能静默吞掉：跑完其余 cleanup 后以
    // AggregateError 报告；且不再叠加新 effect（旧订阅没清干净时不该再挂一份新的）。
    const cleanupErrors = [];
    for (const entry of pendingEffects) {
      if (entry.instance.unmounted) continue;
      const cleanup = entry.slot.cleanup;
      if (typeof cleanup === "function") {
        entry.slot.cleanup = undefined;
        try {
          cleanup();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, `effect cleanup 抛出 ${cleanupErrors.length} 个异常`);
    }
    for (const entry of pendingEffects) {
      if (entry.instance.unmounted) continue;
      entry.slot.deps = entry.deps;
      entry.slot.initialized = true;
      const cleanup = entry.effect();
      entry.slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    }
  }

  function renderPass() {
    const pendingEffects = [];
    const ctx = { pendingEffects, refs: new Map(), hosts: new Map() };
    const prevInstance = activeInstance;
    const prevCtx = activeRenderCtx;
    activeInstance = null;
    activeRenderCtx = ctx;
    let renderedTree;
    try {
      rootInstance.cursor = 0;
      activeInstance = rootInstance;
      let output;
      try {
        output = Page(rootProps);
      } finally {
        activeInstance = null;
      }
      const outNodes = renderNode(output, "root", ctx);
      renderedTree = outNodes.length === 1 ? outNodes[0] : outNodes;
      commitHosts(ctx.hosts);
      commitRefs(ctx.refs);
      currentTree = renderedTree;
    } finally {
      activeInstance = prevInstance;
      activeRenderCtx = prevCtx;
    }
    runEffects(pendingEffects);
  }

  function flushRender() {
    if (unmounted) {
      dirty = false;
      return;
    }
    if (flushing) return;
    flushing = true;
    try {
      let passes = 0;
      while (dirty) {
        if (unmounted) {
          dirty = false;
          break;
        }
        passes += 1;
        if (passes > 100) {
          dirty = false;
          throw new Error("页面渲染超过 100 次仍未稳定（可能出现无限 setState/useEffect 循环）");
        }
        dirty = false;
        rendering = true;
        try {
          renderPass();
        } finally {
          rendering = false;
        }
      }
    } finally {
      flushing = false;
    }
  }

  function act(fn) {
    batching += 1;
    let result;
    let thrown = false;
    let failure;
    try {
      result = fn();
    } catch (error) {
      thrown = true;
      failure = error;
    }
    if (!thrown && result !== null && typeof result === "object" && typeof result.then === "function") {
      return result.then(
        (value) => {
          batching -= 1;
          if (batching === 0 && dirty) flushRender();
          return value;
        },
        (error) => {
          batching -= 1;
          if (batching === 0 && dirty) flushRender();
          throw error;
        },
      );
    }
    batching -= 1;
    if (thrown) throw failure;
    if (batching === 0 && dirty) flushRender();
    return result;
  }

  async function flush(rounds = 4) {
    for (let i = 0; i < rounds; i += 1) {
      // 等待微任务链（fetch -> json -> setState -> effect）全部跑完
      await new Promise((resolve) => nativeSetImmediate(resolve));
      if (!unmounted && dirty && batching === 0) flushRender();
    }
  }

  function rerender() {
    if (unmounted) return currentTree;
    dirty = true;
    flushRender();
    return currentTree;
  }

  // ---- 查找/交互辅助 ----
  function getTree() {
    return currentTree;
  }
  function allNodes(root = currentTree) {
    return walk(root);
  }
  function findByRole(role, opts = {}) {
    const root = opts.root ?? currentTree;
    const nodes = walk(root).filter((node) => node.props && node.props.role === role);
    if (opts.name === undefined) return nodes;
    const wanted = String(opts.name);
    return nodes.filter((node) => {
      const label = typeof node.props["aria-label"] === "string" ? node.props["aria-label"] : "";
      return nodeText(node) === wanted || nodeText(node).startsWith(wanted) || label === wanted;
    });
  }
  function findButton(label, opts = {}) {
    const root = opts.root ?? currentTree;
    const buttons = walk(root).filter((node) => node.type === "button");
    const wanted = String(label);
    let hit = buttons.find((node) => node.props["aria-label"] === wanted);
    if (hit === undefined) hit = buttons.find((node) => nodeText(node) === wanted);
    if (hit === undefined && opts.exact !== true) hit = buttons.find((node) => nodeText(node).startsWith(wanted));
    if (hit === undefined && opts.exact !== true) hit = buttons.find((node) => nodeText(node).includes(wanted));
    if (hit === undefined && opts.exact !== true) {
      hit = buttons.find((node) => String(node.props["aria-label"] ?? "").includes(wanted));
    }
    return hit ?? null;
  }
  function findInput(match, opts = {}) {
    const root = opts.root ?? currentTree;
    const inputs = walk(root).filter((node) => node.type === "input" || node.type === "textarea");
    if (typeof match === "string") {
      return inputs.find((node) => node.props["aria-label"] === match || node.props.placeholder === match) ?? null;
    }
    const criteria = match ?? {};
    return inputs.find((node) => {
      if (criteria.ariaLabel !== undefined && node.props["aria-label"] !== criteria.ariaLabel) return false;
      if (criteria.placeholder !== undefined && node.props.placeholder !== criteria.placeholder) return false;
      if (criteria.type !== undefined && node.props.type !== criteria.type) return false;
      return true;
    }) ?? null;
  }
  function findByAriaLabel(label, opts = {}) {
    const root = opts.root ?? currentTree;
    const wanted = String(label);
    return walk(root).find((node) => node.props && node.props["aria-label"] === wanted) ?? null;
  }
  function findByText(text, opts = {}) {
    const root = opts.root ?? currentTree;
    const wanted = String(text);
    const exact = opts.exact !== false;
    const nodes = walk(root).filter((node) => {
      const content = nodeText(node);
      return exact ? content === wanted : content.includes(wanted);
    });
    if (nodes.length === 0) return null;
    return opts.all === true ? nodes : nodes[nodes.length - 1];
  }
  function resolveButton(target, opts) {
    return typeof target === "string" ? findButton(target, opts) : target;
  }
  function click(target, opts = {}) {
    const node = resolveButton(target, opts);
    if (node === null || node === undefined) throw new Error(`找不到要点击的按钮：${String(target)}`);
    if (node.props && node.props.disabled === true) return false;
    const handler = node.props && node.props.onClick;
    if (typeof handler !== "function") throw new Error(`按钮没有 onClick：${nodeText(node).slice(0, 40)}`);
    // 浏览器里 mousedown 先把焦点移到可聚焦的被点元素，再触发 click 处理器；
    // 确认条捕获 document.activeElement 依赖这个顺序（触发按钮必须在 onClick 前拿到焦点）
    focusIfClickable(node);
    act(() => {
      handler(makeEvent(node));
    });
    return true;
  }
  function focusIfClickable(node) {
    if (node === null || typeof node !== "object" || node.isConnected === false) return;
    if (typeof node.focus !== "function") return;
    if (node.props && node.props.disabled === true) return;
    const tag = typeof node.type === "string" ? node.type.toLowerCase() : "";
    const focusableTag = tag === "button" || tag === "input" || tag === "textarea" || tag === "select";
    const focusableProps = node.props && (node.props.tabIndex !== undefined
      || node.props.role === "button" || node.props.role === "tab" || node.props.role === "checkbox");
    if (!focusableTag && !focusableProps) return;
    node.focus();
  }
  function change(target, value, opts = {}) {
    const node = typeof target === "string" ? findInput(target, opts) : target;
    if (node === null || node === undefined) throw new Error(`找不到输入框：${String(target)}`);
    if (node.props && node.props.disabled === true) return false;
    const handler = node.props && node.props.onChange;
    if (typeof handler !== "function") throw new Error("输入控件没有 onChange");
    const isCheckbox = node.props.type === "checkbox";
    const syntheticTarget = isCheckbox
      ? { checked: Boolean(value), value: String(value) }
      : { value: String(value), checked: false };
    act(() => {
      handler(makeEvent(node, { target: syntheticTarget }));
    });
    return true;
  }
  function keyDown(target, key, opts = {}) {
    let node = target;
    if (typeof target === "string") {
      node = opts.role !== undefined ? (findByRole(opts.role, opts)[0] ?? null) : findButton(target, opts);
    }
    if (node === null || node === undefined) throw new Error(`找不到键盘事件目标：${String(target)}`);
    const event = makeEvent(node, { key: String(key) });
    // 最小事件冒泡：沿宿主节点 parent 链向上调用祖先 onKeyDown（近似 React 合成事件），
    // preventDefault 改 event.defaultPrevented，stopPropagation 中断后续祖先。
    const chain = [];
    const seen = new Set();
    let current = node;
    while (current !== null && current !== undefined && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      current = current.parent ?? null;
    }
    let handled = false;
    act(() => {
      for (const item of chain) {
        const handler = item.props && item.props.onKeyDown;
        if (typeof handler !== "function") continue;
        handled = true;
        event.currentTarget = item;
        handler(event);
        if (event._stopped === true) break;
      }
    });
    return handled;
  }
  function dispatchDocumentEvent(type) {
    return dispatchListeners(documentListeners, type, makeEvent(fakeDocument, { type: String(type) }));
  }
  function dispatchWindowEvent(type) {
    return dispatchListeners(meta.windowListeners, type, makeEvent(meta.fakeWindow, { type: String(type) }));
  }

  // ---- 卸载 ----
  // 收集所有 effect cleanup / ref(null) 回调的异常，全部跑完后再统一以 AggregateError
  // 报告（单个 cleanup 失败不阻断其余清理）。无论是否抛错，定时器、监听器和全局桩
  // 都在 unmount 的 finally 里恢复，避免异常路径把测试环境弄脏。
  function cleanupInstances(errors) {
    const all = [rootInstance, ...instances.values()];
    for (const inst of all) {
      if (inst.unmounted) continue;
      inst.unmounted = true;
      for (const hook of inst.hooks) {
        if (hook && hook.kind === "effect" && typeof hook.cleanup === "function") {
          const cleanup = hook.cleanup;
          hook.cleanup = undefined;
          try {
            cleanup();
          } catch (error) {
            errors.push(error);
          }
        }
      }
    }
    for (const entry of refsByPath.values()) {
      if (typeof entry.ref === "function") {
        try {
          entry.ref(null);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    refsByPath = new Map();
    refHandles.clear();
    for (const host of hostByPath.values()) {
      if (host !== null && typeof host === "object") host.isConnected = false;
    }
    hostByPath = new Map();
    activeElement = null;
  }
  function unmount() {
    if (unmounted) return;
    unmounted = true;
    dirty = false;
    const errors = [];
    try {
      cleanupInstances(errors);
    } finally {
      timers.clear();
      documentListeners.clear();
      meta.windowListeners.clear();
      instances.clear();
      restoreGlobals();
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `卸载清理时抛出 ${errors.length} 个异常`);
    }
  }

  // ---- 安装全局桩并应用插件 ----
  globalThis.document = fakeDocument;
  globalThis.fetch = fakeFetch;
  globalThis.setInterval = fakeSetInterval;
  globalThis.clearInterval = fakeClearTimer;
  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimer;
  meta.windowListeners.clear();

  const rootInstance = { hooks: [], cursor: 0, unmounted: false, runtime };
  try {
    client.apply(effectiveCtx);
    dirty = true;
    flushRender();
  } catch (error) {
    try {
      unmount();
    } catch {
      // 卸载清理的二次异常不能掩盖挂载失败的主因
    }
    throw error;
  }

  const harness = {
    get tree() { return currentTree; },
    getTree,
    get requests() { return requests; },
    requestsOf(endpoint) { return requests.filter((record) => record.endpoint === endpoint); },
    clearRequests() { requests.length = 0; },
    on(endpoint, handler) { handlers.set(endpoint, handler); return harness; },
    off(endpoint) { handlers.delete(endpoint); return harness; },
    ctx: effectiveCtx,
    registrations,
    slotInjectCalls,
    document: fakeDocument,
    window: meta.fakeWindow,
    styles: appendedStyleNodes,
    get lastFocused() { return lastFocused; },
    get activeElement() { return activeElement; },
    unmount,
    rerender,
    act,
    flush,
    advanceTimers,
    runTimers,
    get now() { return fakeNow; },
    pendingTimerCount() { return timers.size; },
    dispatchDocumentEvent,
    dispatchWindowEvent,
    focusWindow() { return dispatchWindowEvent("focus"); },
    setHidden(hidden) { fakeDocument.hidden = Boolean(hidden); },
    allNodes,
    nodeText,
    text(root = currentTree) { return nodeText(root); },
    find(predicate, root = currentTree) { return walk(root).find(predicate) ?? null; },
    findAll(type, root = currentTree) { return findAll(root, type); },
    findAllByRole(role, opts = {}) { return findByRole(role, opts); },
    findByRole(role, opts = {}) { return findByRole(role, opts)[0] ?? null; },
    findButton,
    findInput,
    findByAriaLabel,
    findByText,
    click,
    change,
    type: change,
    toggle: change,
    keyDown,
  };
  return harness;
}
