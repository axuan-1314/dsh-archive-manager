// client.js 的测试加载器：在假模块环境中加载浏览器端代码并取回其导出。
//
// client.js 挂在 window.__ModuleLoader__ 上、用 require("react") 取 react，
// 不能直接 import。三个测试文件共用这一份等价桩件：修改 react 最小桩只需改这里。
//
// 两种模式：
//   render: false（默认）—— createElement 返回 null，只够跑纯函数
//   render: true        —— createElement 产出可遍历的元素树 { type, props, children }，
//                          用来对组件结构做断言（不需要真 react / DOM）
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** 源码入口路径。 */
const CLIENT_PATH = join(import.meta.dirname, "..", "client.js");

/** 最近一次 loadClient 的结果（renderPageOnce 要用）。 */
let lastLoaded = null;

/**
 * 加载 client.js 的导出。
 * @param {{ render?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function loadClient(options = {}) {
  const source = await readFile(CLIENT_PATH, "utf8");
  let loaded = null;

  /**
   * @param {unknown} type
   * @param {object | null} props
   */
  function createElement(type, props) {
    if (options.render !== true) return null;
    const children = Array.prototype.slice.call(arguments, 2);
    return { type, props: props ?? {}, children };
  }

  // 最小 react 桩：插件只用到这四个 hook + createElement。
  // useState 必须返回 [初始值, setter] —— 组件里全是解构写法，
  // 返回 undefined 会让首帧在解构处抛错，后续断言无法执行。
  const react = {
    useState: (initial) => [
      typeof initial === "function" ? initial() : initial,
      () => {},
    ],
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
    useCallback: (fn) => fn,
    createElement,
  };
  /**
   * @param {string} name
   */
  function requireStub(name) {
    if (name === "react") return react;
    throw new Error(`unexpected require: ${name}`);
  }

  const fakeWindow = {
    __ModuleLoader__: {
      load({ id, factory }) {
        loaded = { id, exports: factory(requireStub) };
      },
    },
  };
  // 用形参注入 window，避免污染全局；读的是本仓库自己的 client.js
  const run = new Function("window", source);
  run(fakeWindow);
  assert.ok(loaded !== null, "client.js 必须调用 __ModuleLoader__.load");
  assert.equal(loaded.id, "dsh-archive-manager");
  lastLoaded = loaded.exports;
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
 * hooks 替身只保证「一次渲染能跑完」：useState 返回初始值、useEffect 不执行、
 * useCallback 原样返回、useRef 给出 { current: 初始值 }。能抓到的是一类真实
 * 故障 —— createElement 拼错参数、首屏分支里引用了未定义变量 —— 这类错误
 * node --check 抓不到，只能靠真跑一遍。
 *
 * 刻意不做重渲染：那需要完整调度器，成本远大于收益；交互语义由 ConfirmStrip
 * 的结构测试与源码断言覆盖。
 * @returns {any}
 */
export function renderPageOnce() {
  assert.ok(lastLoaded !== null, "必须先调用 loadClient({ render: true })");
  return lastLoaded.__internals.ArchiveManagerPage({});
}
