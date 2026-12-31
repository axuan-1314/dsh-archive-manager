// 路径解析与守卫：本插件所有落盘/删除动作的唯一入口点。
//
// 目录布局：DSH_HOME 下有
//   sessions\<encoded-cwd>\<sessionId>\session.v4.jsonl.zstd   会话日志
//   storages\workspace.json                                   归档集合
//   storages\session_projcache\sessions\<id>.json             标题缓存
// 本插件只允许写自己的 archive-manager\ 目录，绝不直接删 sessions\ 下的原始日志
// （软删是 rename，永久删只删回收站内的副本）。
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

/** sessionId 白名单：与宿主 session-<uuid> 形态兼容，但放宽到字母数字下划线连字符。
 * 刻意不允许 . / \ : 等字符——这些是路径注入与 ADS 的入口。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * 非抛出版的白名单判断：批量数据源（workspace.json 的 sessionIds 等外部
 * 文件）里的 id 先过这道筛，脏 id 不进任何路径拼接，也不让整批失败。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafeSessionId(value) {
  return typeof value === "string" && SESSION_ID_RE.test(value);
}

/**
 * 校验 sessionId 是否可安全嵌入路径。
 * @param {unknown} value
 * @returns {string} 通过校验的原值
 * @throws {PluginError}
 */
export function assertSessionId(value) {
  if (typeof value !== "string" || !SESSION_ID_RE.test(value)) {
    throw new PluginError("bad-request", `invalid sessionId: ${JSON.stringify(value)}`);
  }
  return value;
}

/** 结构化错误：路由层据 code 决定 HTTP 状态码，日志据 code 分流。 */
export class PluginError extends Error {
  /**
   * @param {string} code 机器可读的错误码
   * @param {string} message 人读消息（不含绝对路径等内部细节时可直接回客户端）
   * @param {Record<string, unknown>} [extra] 附加字段，合并进 error 对象
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "PluginError";
    this.code = code;
    Object.assign(this, extra);
  }
}

/**
 * 把任意异常压成可公开回传客户端的 { code, message }。
 *
 * PluginError 的 message 是刻意写给用户看、不含内部路径的；其它异常（fs 的
 * EPERM 带绝对路径、ENOENT 带盘上位置）一律只给一句通用话术，真实原因留在
 * 宿主日志里。批量回执、recordCleanup、orphans failed 与 trash/restore 的
 * archiveError 共用这一份映射，避免某条回执旁路绕过错误信息白名单。
 * api.js 的 fail() 另需处理 HTTP 状态码与 EXTRA_ERROR_FIELDS 白名单透传，
 * 不经过这里。
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
export function toPublicError(error) {
  if (error instanceof PluginError) {
    return { code: error.code, message: error.message };
  }
  return { code: "internal", message: "internal error (details in the host log)" };
}

/**
 * 判断 child 是否真的落在 parent 之内（含等于）。
 * 用 resolve 后的字符串比较而不是 startsWith 裸拼——否则 "C:\a\b2" 会被
 * 误判为在 "C:\a\b" 之内。
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isInside(parent, child) {
  const p = resolve(parent);
  const c = resolve(child);
  if (c === p) return true;
  const withSep = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(withSep);
}

/**
 * 取真实路径；目标不存在时，对最近的已存在祖先取 realpath 再拼回剩余段。
 *
 * 为什么允许不存在：trash 的目标目录在移动前不存在，还原的源位置也可能
 * 已被外部清理。此函数只用于「归一化可比较的路径」，真正的存在性由调用方
 * 用 stat 单独判断。
 *
 * 为什么不能直接回落到 resolve 后的字面路径：Windows 上父目录可能是 8.3
 * 短路径（如 `RUNNER~1`）或 junction，而已存在的根目录 realpath 后是长路径；
 * 一长一短前缀比较会把合法子路径误判为越界（GitHub Actions 的临时目录即如此）。
 * 逐级向上找到已存在祖先并 realpath，保证同一棵树下的路径形态一致。
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function realish(path) {
  const abs = resolve(path);
  let current = abs;
  const rest = [];
  while (true) {
    try {
      const real = await realpath(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/** 本插件在 DSH_HOME 下的根目录：<home>/archive-manager */
export function pluginRoot(home) {
  return join(home, "archive-manager");
}

/** 回收站根：<home>/archive-manager/trash */
export function trashRoot(home) {
  return join(pluginRoot(home), "trash");
}

/** 会话日志根：<home>/sessions */
export function sessionsRoot(home) {
  return join(home, "sessions");
}

/**
 * 把任意待操作路径钉死在本插件回收站内，否则抛。
 *
 * 这是永久删除的最后一道闸：即使上游 sessionId 校验被绕过，只要目标路径
 * 不在 trash/ 下，这里也会拒绝。所有 fs.rm 调用前都必须过它。
 * @param {string} home
 * @param {string} candidate
 * @returns {Promise<string>} 归一化后的目标路径
 * @throws {PluginError}
 */
export async function assertInsideTrash(home, candidate) {
  const root = await realish(trashRoot(home));
  // 回收站根本身也必须落在插件目录内：若 trash 被替换成指向外部的
  // junction/符号链接，只比较「target 在 realpath(root) 下」会被绕过。
  const plugin = await realish(pluginRoot(home));
  if (!isInside(plugin, root)) {
    throw new PluginError("forbidden-path", "plugin trash directory resolves outside the plugin root");
  }
  const target = await realish(candidate);
  if (!isInside(root, target)) {
    throw new PluginError("forbidden-path", "refusing to touch a path outside the plugin trash directory");
  }
  // 不接受把回收站根本身当目标（空路径等价于删整个回收站，必须走 empty 端点）
  const same = resolve(root) === resolve(target);
  if (same) {
    throw new PluginError("forbidden-path", "refusing to operate on the trash root itself");
  }
  return target;
}

/**
 * 判断路径是否存在。
 * @param {string} path
 * @returns {Promise<boolean>}
 */
export async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
