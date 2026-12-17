// AI 流式输出分段解析与自适应平滑吐字工具函数（纯函数，支持 Node 环境单元测试）。

// Markdown 片段结构：区分普通文本与代码块（含是否处于未闭合流式状态）。
export type MarkdownSegment =
  | { kind: "text"; content: string }
  | { kind: "code"; lang: string; content: string; streaming?: boolean };

// 将回复正文拆分为普通文本与代码块；支持识别流式过程中尚未闭合的末尾围栏代码块，消除闭合瞬间布局跳变。
export function splitMarkdownSegments(raw: string): MarkdownSegment[] {
  const segments: MarkdownSegment[] = [];
  const closedRegex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = null;

  while ((match = closedRegex.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: "text", content: raw.slice(lastIndex, match.index) });
    }
    segments.push({
      kind: "code",
      lang: (match[1] || "sql").toLowerCase(),
      content: match[2].replace(/\r\n/g, "\n").trimEnd(),
      streaming: false
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < raw.length) {
    const tail = raw.slice(lastIndex);
    // 行内注释：检测末尾是否存在尚未闭合的 ```lang\n... 围栏，提前渲染为流式代码块容器。
    const openFenceMatch = tail.match(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*)$/);
    if (openFenceMatch && openFenceMatch.index !== undefined) {
      if (openFenceMatch.index > 0) {
        segments.push({ kind: "text", content: tail.slice(0, openFenceMatch.index) });
      }
      segments.push({
        kind: "code",
        lang: (openFenceMatch[1] || "sql").toLowerCase(),
        content: openFenceMatch[2].replace(/\r\n/g, "\n"),
        streaming: true
      });
    } else {
      segments.push({ kind: "text", content: tail });
    }
  }

  return segments;
}

// 根据当前待吐字队列长度自适应计算单帧吐字步长，实现 Gemini/ChatGPT 般匀速丝滑与高吞吐追赶平衡。
export function computeAdaptiveStepSize(pendingLength: number): number {
  if (pendingLength <= 0) return 0;
  if (pendingLength <= 6) return 2;
  if (pendingLength <= 24) return 3;
  if (pendingLength <= 80) return Math.ceil(pendingLength / 10);
  if (pendingLength <= 300) return Math.ceil(pendingLength / 7);
  return Math.ceil(pendingLength / 4);
}

// 安全切分字符串前缀，避免在 UTF-16 高低代理对中间截断导致 Emoji 乱码。
export function sliceSafePrefix(text: string, targetCount: number): { head: string; rest: string } {
  if (targetCount <= 0 || text.length === 0) {
    return { head: "", rest: text };
  }
  if (targetCount >= text.length) {
    return { head: text, rest: "" };
  }
  let end = targetCount;
  const code = text.charCodeAt(end - 1);
  // 若切分点恰好落在 UTF-16 高代理（0xD800..0xDBFF）上，向后顺延一位带上低代理。
  if (code >= 0xd800 && code <= 0xdbff && end < text.length) {
    end += 1;
  }
  return {
    head: text.slice(0, end),
    rest: text.slice(end)
  };
}
