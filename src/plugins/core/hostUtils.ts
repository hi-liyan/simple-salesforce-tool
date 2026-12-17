// 读取当前宿主主题模式与关键语义色板。
export function readHostTheme(): { mode: "light" | "dark"; tokens: Record<string, string> } {
  const html = document.documentElement;
  const themeName = html.getAttribute("data-theme") || "";
  const isDark =
    themeName.includes("dark") ||
    themeName === "night" ||
    themeName === "dracula" ||
    html.classList.contains("dark");
  const styles = getComputedStyle(html);
  return {
    mode: isDark ? "dark" : "light",
    tokens: {
      base100: styles.getPropertyValue("--b1").trim(),
      base200: styles.getPropertyValue("--b2").trim(),
      baseContent: styles.getPropertyValue("--bc").trim(),
      primary: styles.getPropertyValue("--p").trim()
    }
  };
}

// 通过浏览器标准 File Input 呼出安全文件选择框（仅读取用户主动选择的文件）。
export function pickLocalFilesWithInput(options?: {
  multiple?: boolean;
  filters?: Array<{ name: string; extensions: string[] }>;
}): Promise<Array<{ name: string; contentBase64: string }> | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = Boolean(options?.multiple);
    if (options?.filters && options.filters.length > 0) {
      const exts = options.filters
        .flatMap((f) => f.extensions)
        .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
      if (exts.length > 0) {
        input.accept = exts.join(",");
      }
    }

    let settled = false;
    const finish = (result: Array<{ name: string; contentBase64: string }> | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    input.onchange = async () => {
      const files = Array.from(input.files || []);
      if (files.length === 0) {
        finish(null);
        return;
      }
      const results = await Promise.all(
        files.map(
          (file) =>
            new Promise<{ name: string; contentBase64: string }>((res, rej) => {
              const reader = new FileReader();
              reader.onload = () => {
                const raw = String(reader.result || "");
                const base64 = raw.includes(",") ? raw.split(",")[1] || "" : raw;
                res({ name: file.name, contentBase64: base64 });
              };
              reader.onerror = () => rej(new Error(`读取文件失败: ${file.name}`));
              reader.readAsDataURL(file);
            })
        )
      );
      finish(results);
    };

    window.addEventListener(
      "focus",
      () => {
        setTimeout(() => {
          if (!input.files || input.files.length === 0) {
            finish(null);
          }
        }, 300);
      },
      { once: true }
    );
    input.click();
  });
}

// 通过 Blob URL 触发浏览器安全保存导出。
export function triggerDownloadBase64(defaultName: string, contentBase64: string): boolean {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes]);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = defaultName || "export.txt";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
  return true;
}
