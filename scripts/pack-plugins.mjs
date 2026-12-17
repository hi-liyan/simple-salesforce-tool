// 零依赖 `.sstplugin` 标准打包脚本：扫描 plugins/<name>/，注入共享 SDK 并输出至 dist-plugins/*.sstplugin。
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = process.cwd();
const PLUGINS_DIR = path.join(ROOT, "plugins");
const SHARED_SDK = path.join(PLUGINS_DIR, "shared", "sst-sdk.js");
const OUT_DIR = path.join(ROOT, "dist-plugins");

// 计算标准 CRC32（用于 ZIP 归档）。
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// 构建标准 Deflate ZIP 缓冲区。
function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name.replace(/\\/g, "/"), "utf8");
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const compressed = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function collectFiles(dir, baseDir) {
  const results = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    // 插件源码仅供本地构建，不打进用户安装包。
    if (dir === baseDir && item.isDirectory() && item.name === "src") continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      results.push(...collectFiles(full, baseDir));
    } else {
      results.push({
        name: path.relative(baseDir, full),
        data: fs.readFileSync(full)
      });
    }
  }
  return results;
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const sdkBytes = fs.readFileSync(SHARED_SDK);

const pluginFolders = fs
  .readdirSync(PLUGINS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name !== "shared");

for (const folder of pluginFolders) {
  const pluginRoot = path.join(PLUGINS_DIR, folder.name);
  const manifestPath = path.join(pluginRoot, "manifest.json");
  if (!fs.existsSync(manifestPath)) continue;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entries = collectFiles(pluginRoot, pluginRoot);
  entries.push({ name: "dist/sdk.js", data: sdkBytes });

  const outFile = path.join(OUT_DIR, `${manifest.id}-${manifest.version}.sstplugin`);
  fs.writeFileSync(outFile, buildZipBuffer(entries));
  console.log(`已打包外部插件: ${path.relative(ROOT, outFile)}`);
}
