// 多帧 zstd 解压。
//
// 为什么需要这个文件：宿主每 append 一批事件就 flush 一个独立的 zstd 帧到
// 同一个 .jsonl.zstd 文件里（实测某会话 58 帧）。本文件写下时 Node zlib 的
// 两个 API 都不适用于这种文件：
//   - zstdDecompressSync(buf)      只解第一帧（实测只出 header 320 字节）
//   - createZstdDecompress() 流式 直接抛 "Unknown frame descriptor"
// 因此按 zstd 魔数手动切帧，逐帧解压后拼接。
// 2026-12-13 在系统 Node 26.15.1 与桌面端 Electron 44.11.5（Node 24.22.3）上验证：
// 两个 API 都能解全部帧。切帧逻辑保留——它在新旧两代运行时上结果一致，
// 且下面的前缀读（decompressCompleteFrames）靠逐帧解压识别被切断的尾帧。
//
// 所有调用方（scan.js / detail 端点）都依赖这里的输出是完整 JSONL。
import zlib from "node:zlib";

/** zstd 帧魔数（little-endian 的 0xFD2FB528）。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * 找出每个 zstd 帧的起始偏移。
 *
 * 用魔数扫描而不是解析帧头：帧头格式随 spec 演进（含 skippable frame、
 * content checksum、dictionary id 等可选字段），而魔数在每帧开头恒定。
 * 魔数出现在压缩数据内部的概率极低，且这里只需切分点足够准确——错误
 * 切分会立刻在解压时抛错，不会被静默接受。
 * @param {Buffer} buf
 * @returns {number[]} 帧起始偏移列表（升序，含 0）
 */
export function frameOffsets(buf) {
  const offsets = [];
  let from = 0;
  while (from <= buf.length - ZSTD_MAGIC.length) {
    const at = buf.indexOf(ZSTD_MAGIC, from);
    if (at === -1) break;
    offsets.push(at);
    from = at + ZSTD_MAGIC.length;
  }
  return offsets;
}

/**
 * 解压多帧 zstd 到 Buffer。
 * @param {Buffer} buf 整个 .jsonl.zstd 文件内容
 * @returns {Buffer} 拼接后的解压结果
 * @throws {Error} 当文件不含任何 zstd 帧或某帧解压失败时
 */
export function decompressMultiFrame(buf) {
  const offsets = frameOffsets(buf);
  if (offsets.length === 0) {
    throw new Error("no zstd frame found in file");
  }
  const chunks = [];
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length;
    // 尾帧可能带 padding，多给的长度由 zstd 自身忽略
    const frame = buf.subarray(start, end);
    chunks.push(zlib.zstdDecompressSync(frame));
  }
  return Buffer.concat(chunks);
}

/**
 * 解压「文件前缀」里的全部完整帧。
 *
 * 为什么需要：detail 端点只需要首条用户消息，而日志动辄几 MB。实测读前
 * 64KB 就能让 99%（294/298）的真实会话拿到首条用户消息，读放大只有 9%
 * （17.8MB vs 194MB 全量），耗时从 315ms 降到约 1ms。
 *
 * 前缀读的两个事实（都实测过）：
 *   - Node 的 zstdDecompressSync 对**被切断的帧**不一定抛错：大帧砍掉尾部会
 *     解出 0 字节，小帧砍掉几字节则会解出一个**正确的前缀**（zstd 是前缀码）。
 *   - 因此「truncated」只能说明「最后一帧没解完」，不能说明整段是否可用；
 *     调用方拿到的文本仍要靠换行边界过滤半行（见 readJsonlZstdPrefix）。
 *
 * 返回的 truncated 是保守值：最后一帧抛错或解出 0 字节时为 true；
 * 最后一帧解出了内容则不置位（可能仍是被截断的前缀，交给换行边界兜底）。
 * @param {Buffer} buf 文件前缀（可能在某帧中间被截断）
 * @returns {{ buffer: Buffer, truncated: boolean }}
 * @throws {Error} 当前缀里一帧都没有（格式不对），或中间某帧损坏时
 */
export function decompressCompleteFrames(buf) {
  const offsets = frameOffsets(buf);
  if (offsets.length === 0) {
    throw new Error("no zstd frame found in file");
  }
  const chunks = [];
  let truncated = false;
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length;
    const frame = buf.subarray(start, end);
    const isLast = i === offsets.length - 1;
    let out;
    try {
      out = zlib.zstdDecompressSync(frame);
    } catch (error) {
      // 中间帧坏掉说明文件真的损坏，继续拼会得到静默残缺的事件流，比报错更难查
      if (!isLast) throw new Error(`zstd frame ${i + 1}/${offsets.length} is corrupt: ${String(error?.message ?? error)}`);
      truncated = true;
      break;
    }
    if (out.length === 0 && frame.length > 0) {
      // 非空帧解出空 = 被切断。日志里每帧至少装一行 JSON，不会合法地解出 0 字节。
      if (!isLast) throw new Error(`zstd frame ${i + 1}/${offsets.length} decoded to nothing`);
      truncated = true;
      break;
    }
    chunks.push(out);
  }
  return { buffer: Buffer.concat(chunks), truncated };
}

/**
 * 把解压后的 JSONL 文本解析成 header + 事件数组。
 *
 * 容错策略：单行解析失败只计数、不整体失败——日志尾部可能被截断
 * （进程崩溃、磁盘满、或前缀读刚好切在行中间），这不该让整个会话不可读。
 * @param {string} text
 * @returns {{ header: Record<string, unknown> | null, events: unknown[], lineCount: number, badLines: number }}
 */
function parseJsonl(text) {
  const lines = text.split("\n");
  const events = [];
  let badLines = 0;
  let header = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      badLines += 1;
      continue;
    }
    if (header === null && parsed && typeof parsed === "object" && parsed.type === "session") {
      header = parsed;
      continue;
    }
    events.push(parsed);
  }
  return { header, events, lineCount: lines.length, badLines };
}

/**
 * 解压多帧 zstd 并解析成 JSONL 事件数组。
 * @param {Buffer} buf
 * @returns {{ header: Record<string, unknown> | null, events: unknown[], lineCount: number, badLines: number }}
 */
export function readJsonlZstd(buf) {
  return parseJsonl(decompressMultiFrame(buf).toString("utf8"));
}

/**
 * 解析一段「文件前缀」：丢弃末尾没有换行收尾的半行，其余照常解析。
 *
 * 只要文本不以换行结束，最后一行就是不完整的 JSONL 记录（宿主每行都以
 * \n 收尾），无论它是被前缀长度切断，还是被某一帧切在半行中间。
 *
 * truncated 的语义是「有内容因为前缀不完整而被丢掉」：末帧解不出来，
 * 或者末尾有半行被切掉，两者都置位。它**不**声称剩余内容一定完整
 * （zstd 是前缀码，被切的大帧也可能解出正确前缀），所以调用方不能靠它
 * 判断「事件数是否精确」—— 只有读了整个文件才敢说精确。
 * @param {Buffer} buf
 * @returns {{ header: Record<string, unknown> | null, events: unknown[], lineCount: number, badLines: number, truncated: boolean }}
 */
export function readJsonlZstdPrefix(buf) {
  const { buffer, truncated: frameIncomplete } = decompressCompleteFrames(buf);
  let text = buffer.toString("utf8");
  let droppedTail = false;
  if (text.length > 0 && !text.endsWith("\n")) {
    // 截断处的半行既不是坏数据也不该计入 badLines，直接切掉
    const lastNewline = text.lastIndexOf("\n");
    text = lastNewline === -1 ? "" : text.slice(0, lastNewline + 1);
    droppedTail = true;
  }
  const parsed = parseJsonl(text);
  return { ...parsed, truncated: frameIncomplete || droppedTail };
}

/**
 * 从事件数组里取第一条真人用户消息文本。
 *
 * 形态依据实测：{type:"user/message", data:{source:{kind:"user"|...}, content:[{type:"text",text:"..."}]}}。
 * 带 <system-reminder> 前缀的注入不是真人输入，跳过。
 * @param {unknown[]} events
 * @param {number} [maxChars] 截断长度
 * @returns {string | null}
 */
export function firstUserText(events, maxChars = 400) {
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type !== "user/message") continue;
    const data = event.data;
    if (!data || typeof data !== "object") continue;
    const source = data.source;
    // source.kind === "user" 才是真人；agent-message / team-message / 注入都有别的 kind
    if (source && typeof source === "object" && source.kind !== undefined && source.kind !== "user") continue;
    const content = data.content;
    if (!Array.isArray(content)) continue;
    let text = "";
    for (const block of content) {
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
        text += block.text;
      }
    }
    text = text.replace(/^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "").trim();
    if (text.length === 0) continue;
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  }
  return null;
}
