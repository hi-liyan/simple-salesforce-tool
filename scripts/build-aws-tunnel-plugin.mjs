import { fileURLToPath } from "node:url";
import { build } from "vite";

/** 插件采用本地经典脚本，适配不透明来源沙箱并避免跨域模块请求。 */
const root = new URL("../plugins/aws-sso-tunnel/", import.meta.url);
await build({
  configFile: false,
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL("dist/", root)),
    emptyOutDir: false,
    minify: "esbuild",
    lib: {
      entry: fileURLToPath(new URL("src/app.js", root)),
      name: "AwsSsoTunnelPlugin",
      formats: ["iife"],
      fileName: () => "app.js"
    }
  }
});
