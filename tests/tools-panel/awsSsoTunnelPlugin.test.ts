import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PRESETS,
  buildAwsCliRequest,
  classifyAwsTask,
  findActiveTunnelByPort,
  normalizePresets,
  parseAwsTaskLines,
  readTarget,
  resolveTunnelTabStatus,
  scope
} from "../../plugins/aws-sso-tunnel/src/model.js";

/** 测试不使用任何实际 AWS 资源。 */
const target = { region: "ap-northeast-1", target: "i-0123456789abcdef0", host: "db.example.com", localPort: "3305", remotePort: "3306" };

// 空 profile 必须省略；不同目标可以按需指定不同身份。
test("默认身份不生成显式 profile，区域单独传递", () => {
  assert.deepEqual(scope(" ", " ap-northeast-1 "), { region: "ap-northeast-1" });
  assert.equal(Object.hasOwn(readTarget(target), "profile"), false);
  assert.equal(readTarget({ ...target, profile: "staging-readonly" }).profile, "staging-readonly");
  assert.equal(readTarget(target).remotePort, 3306);
});

// 保存与启动共用校验，宿主仍做独立的二次校验。
test("拒绝字符串注入、URL、失效节点和非法端口", () => {
  for (const invalid of [{ profile: "--debug" }, { region: "eu; bad" }, { host: "http://db.example.com" }, { target: "i-bad" }, { localPort: 65536 }]) {
    assert.throws(() => readTarget({ ...target, ...invalid }));
  }
});

// 恢复配置过滤无效数据、重复 ID 和可能存在的未知字段。
test("预设存储只保留公开字段，过滤重复并限制条数", () => {
  const presets = normalizePresets([
    { ...target, name: " Staging ", id: "one", profile: "readonly", token: "should-not-be-kept" },
    { ...target, name: "Duplicate", id: "one" },
    { ...target, name: "Bad", id: "bad", localPort: -1 },
    ...Array.from({ length: MAX_PRESETS }, (_, index) => ({ ...target, id: `extra-${index}`, name: `Preset ${index}` }))
  ]);
  assert.equal(presets.length, MAX_PRESETS);
  assert.equal(presets[0].name, "Staging");
  assert.equal(Object.hasOwn(presets[0], "token"), false);
  assert.equal(presets.filter((row) => row.id === "one").length, 1);
  assert.equal(presets.find((row) => row.id === "bad"), undefined);
});

test("插件本体构造通用 cli:start 请求并能反解析与识别输出", () => {
  const req = buildAwsCliRequest({
    kind: "tunnel",
    region: "ap-northeast-1",
    target: "i-0123456789abcdef0",
    host: "db.example.com",
    remotePort: 3306,
    localPort: 3305
  });
  assert.equal(req.binary, "aws");
  assert.equal(req.checkLocalPort, 3305);
  assert.ok(req.args.includes("AWS-StartPortForwardingSessionToRemoteHost"));

  const meta = classifyAwsTask(req.binary, req.args);
  assert.equal(meta?.kind, "tunnel");
  assert.equal(meta?.localPort, 3305);

  const parsed = parseAwsTaskLines(meta, [
    { stream: "stdout", text: "Starting session with SessionId: user-1" },
    { stream: "stdout", text: "Port 3305 opened for sessionId user-1." }
  ]);
  assert.equal(parsed.sessionId, "user-1");
  assert.equal(parsed.tunnelReady, true);
});

test("根据隧道状态正确推导 Tab 绿点、黄点与清除状态", () => {
  const ready = resolveTunnelTabStatus(
    [{ id: "t1", phase: "running", _meta: { kind: "tunnel", localPort: 3305 } }],
    () => ({ tunnelReady: true })
  );
  assert.equal(ready.tone, "success");

  const broken = resolveTunnelTabStatus(
    [{ id: "t2", phase: "exited", exitCode: 1, message: "aws 已退出", _meta: { kind: "tunnel", localPort: 3305 } }],
    () => ({ errorHint: "SSO 登录已过期" })
  );
  assert.equal(broken.tone, "warning");

  const stopped = resolveTunnelTabStatus(
    [{ id: "t3", phase: "stopped", _meta: { kind: "tunnel", localPort: 3305 } }],
    () => ({})
  );
  assert.equal(stopped.tone, "none");

  assert.ok(findActiveTunnelByPort([{ id: "t1", phase: "running", _meta: { kind: "tunnel", localPort: 3305 } }], 3305));
  assert.equal(findActiveTunnelByPort([{ id: "t3", phase: "stopped", _meta: { kind: "tunnel", localPort: 3305 } }], 3305), undefined);
});
