import { useCallback, useEffect, useMemo, useRef } from "react";
import { ErrorBoundary } from "../../components/ErrorBoundary.tsx";
import { emitPluginEvent } from "./events.ts";
import { PluginIframeHost, type PluginSandboxHandle } from "./PluginIframeHost.tsx";
import { usePluginRuntime } from "./PluginRuntimeProvider.tsx";
import { getPlugin } from "./registry.ts";

type PluginHostProps = {
  // 目标插件 ID。
  pluginId: string;
  // 当前插件 Tab 是否处于前台激活状态。
  active?: boolean;
  // 关闭当前插件实例的回调。
  onCloseSelf: () => void;
  // 更新当前插件 Tab 状态圆点的回调。
  onSetTabStatus?: (
    tone: "none" | "idle" | "success" | "warning" | "error",
    tooltip?: string
  ) => void;
  // 可选启动参数。
  launchParams?: Record<string, unknown>;
  // 每次宿主带参重新激活时递增的 nonce，用于向已打开插件广播热更新参数。
  launchNonce?: number;
};

// 插件渲染宿主：统一从 PluginRuntimeProvider 获取宿主桥接，在独立 iframe 沙箱中运行外部插件。
export function PluginHost({
  pluginId,
  active = true,
  onCloseSelf,
  onSetTabStatus,
  launchParams,
  launchNonce
}: PluginHostProps) {
  const manifest = getPlugin(pluginId);
  const { createHostBridge, registerSandboxHandle } = usePluginRuntime();
  const handleRef = useRef<PluginSandboxHandle | null>(null);
  const lastBroadcastNonceRef = useRef<number | undefined>(launchNonce);

  // 当已挂载的插件 Tab 收到新的 launchNonce 时，通过事件总线热推送启动参数。
  useEffect(() => {
    if (!launchNonce || launchNonce === lastBroadcastNonceRef.current) return;
    lastBroadcastNonceRef.current = launchNonce;
    emitPluginEvent("host:launch-params", {
      pluginId,
      params: launchParams || {}
    });
  }, [launchNonce, launchParams, pluginId]);

  // 当插件 Tab 在前台显示/后台隐藏之间切换时，广播可见性生命周期事件。
  useEffect(() => {
    emitPluginEvent("host:tab-visibility", {
      pluginId,
      active
    });
  }, [active, pluginId]);

  // 当插件宿主卸载（关闭 Tab 或禁用）时，广播关闭前清理事件。
  useEffect(() => {
    return () => {
      emitPluginEvent("host:before-close", { pluginId });
    };
  }, [pluginId]);

  const hostBridge = useMemo(() => {
    const base = createHostBridge(onCloseSelf);
    return onSetTabStatus ? { ...base, setTabStatus: onSetTabStatus } : base;
  }, [createHostBridge, onCloseSelf, onSetTabStatus]);

  const handleRegister = useCallback(
    (handle: PluginSandboxHandle | null) => {
      if (handle) {
        handleRef.current = handle;
        registerSandboxHandle(pluginId, handle);
      } else if (handleRef.current) {
        registerSandboxHandle(pluginId, null);
        handleRef.current = null;
      }
    },
    [pluginId, registerSandboxHandle]
  );

  if (!manifest) {
    return (
      <div className="flex h-full w-full items-center justify-center p-6 text-[13px] text-neutral/60">
        未找到已安装插件：{pluginId}
      </div>
    );
  }

  if (!manifest.enabled) {
    return (
      <div className="flex h-full w-full items-center justify-center p-6 text-[13px] text-neutral/60">
        插件「{manifest.name}」当前已禁用，请在插件中心启用后再使用。
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <PluginIframeHost
        pluginId={manifest.id}
        version={manifest.version}
        entryPath={manifest.entryPath}
        grantedPermissions={manifest.grantedPermissions}
        hostBridge={hostBridge}
        launchParams={launchParams}
        mode="ui"
        onRegisterHandle={handleRegister}
      />
    </ErrorBoundary>
  );
}
