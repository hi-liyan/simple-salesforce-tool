import { fileURLToPath } from "node:url";
import { build } from "vite";

/** 二维码插件采用本地经典脚本构建，适配不透明来源沙箱。 */
const root = new URL("../plugins/qr-code/", import.meta.url);
await build({
  configFile: false,
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL("dist/", root)),
    emptyOutDir: false,
    minify: "esbuild",
    lib: {
      entry: fileURLToPath(new URL("src/app.js", root)),
      name: "QrCodePlugin",
      formats: ["iife"],
      fileName: () => "app.js"
    }
  }
});
