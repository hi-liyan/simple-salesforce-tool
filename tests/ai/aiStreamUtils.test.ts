import assert from "node:assert/strict";
import test from "node:test";
import {
  computeAdaptiveStepSize,
  sliceSafePrefix,
  splitMarkdownSegments
} from "../../src/features/ai/aiStreamUtils.ts";

test("splitMarkdownSegments 正确识别已闭合代码块与流式未闭合代码块", () => {
  const streamingRaw = "先看下说明：\n```sql\nSELECT id, name\nFROM orders";
  const segments = splitMarkdownSegments(streamingRaw);
  assert.equal(segments.length, 2);
  assert.deepEqual(segments[0], { kind: "text", content: "先看下说明：\n" });
  assert.deepEqual(segments[1], {
    kind: "code",
    lang: "sql",
    content: "SELECT id, name\nFROM orders",
    streaming: true
  });

  const closedRaw = `${streamingRaw}\n\`\`\`\n执行完成。`;
  const closedSegments = splitMarkdownSegments(closedRaw);
  assert.equal(closedSegments.length, 3);
  assert.deepEqual(closedSegments[1], {
    kind: "code",
    lang: "sql",
    content: "SELECT id, name\nFROM orders",
    streaming: false
  });
  assert.deepEqual(closedSegments[2], { kind: "text", content: "\n执行完成。" });
});

test("computeAdaptiveStepSize 根据积压长度自适应加速", () => {
  assert.equal(computeAdaptiveStepSize(0), 0);
  assert.equal(computeAdaptiveStepSize(4), 2);
  assert.equal(computeAdaptiveStepSize(20), 3);
  assert.ok(computeAdaptiveStepSize(200) > computeAdaptiveStepSize(20));
});

test("sliceSafePrefix 不会截断 UTF-16 代理对", () => {
  const text = "hi🚀ok";
  // "hi" 占 2 个 code unit，"🚀" 占 2 个 code unit（index 2, 3）。
  const sliced = sliceSafePrefix(text, 3);
  assert.equal(sliced.head, "hi🚀");
  assert.equal(sliced.rest, "ok");
});
