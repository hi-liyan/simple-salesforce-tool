      const DEFAULT_SAMPLE_TEXT = "https://example.com/simple-salesforce-tool";
      const DEFAULT_QR_CODE_OPTIONS = {
        errorCorrectionLevel: "M",
        margin: 0,
        scale: 12,
        darkColor: "#111827",
        lightColor: "#FFFFFF"
      };
      const STORAGE_KEY = "qrCodeState";
      const QR_CODE_HISTORY_LIMIT = 20;

      let seq = 0;
      // 通过 postMessage RPC 调用宿主插件 API。
      function callHost(method, args = {}) {
        return new Promise((resolve, reject) => {
          const requestId = "rpc-" + ++seq;
          function onMsg(ev) {
            const d = ev.data || {};
            if (d.channel !== "sst:plugin-rpc-response" || d.requestId !== requestId) return;
            window.removeEventListener("message", onMsg);
            d.ok ? resolve(d.result) : reject(new Error(d.error || "RPC failed"));
          }
          window.addEventListener("message", onMsg);
          window.parent.postMessage({ channel: "sst:plugin-rpc", requestId, method, args }, "*");
        });
      }

      const noticeToast = document.getElementById("noticeToast");
      const noticeText = document.getElementById("noticeText");
      let noticeTimer = null;

      // 展示右上角轻量提示（2600ms 自动关闭），并同步通知宿主。
      function showNotice(tone, message) {
        if (noticeTimer) {
          window.clearTimeout(noticeTimer);
          noticeTimer = null;
        }
        noticeToast.className = "notice-toast show " + tone;
        noticeText.textContent = message;
        noticeTimer = window.setTimeout(() => {
          noticeToast.className = "notice-toast";
          noticeTimer = null;
        }, 2600);
        void callHost("ui.notify", { message, tone }).catch(() => {});
      }

      function clearNotice() {
        if (noticeTimer) {
          window.clearTimeout(noticeTimer);
          noticeTimer = null;
        }
        noticeToast.className = "notice-toast";
      }

      document.getElementById("btnCloseNotice").onclick = clearNotice;

      const hydrateMask = document.getElementById("hydrateMask");
      const appRoot = document.getElementById("appRoot");
      const inputEl = document.getElementById("inputText");
      const optLevel = document.getElementById("optLevel");
      const optMargin = document.getElementById("optMargin");
      const optScale = document.getElementById("optScale");
      const optDarkHex = document.getElementById("optDarkHex");
      const optDarkNative = document.getElementById("optDarkNative");
      const darkSwatch = document.getElementById("darkSwatch");
      const optLightHex = document.getElementById("optLightHex");
      const optLightNative = document.getElementById("optLightNative");
      const lightSwatch = document.getElementById("lightSwatch");
      const previewBox = document.getElementById("previewBox");
      const btnGenerate = document.getElementById("btnGenerate");
      const btnCopyImg = document.getElementById("btnCopyImg");
      const btnDownload = document.getElementById("btnDownload");
      const btnClearHistory = document.getElementById("btnClearHistory");
      const historyListEl = document.getElementById("historyList");

      let currentOptions = { ...DEFAULT_QR_CODE_OPTIONS };
      let historyEntries = [];
      let activeHistoryId = "";
      let currentDataUrl = "";
      let generating = false;

      // 归一化可编辑十六进制颜色：去空格、补 #、统一大写。
      function normalizeEditableHexColor(value) {
        const trimmed = String(value || "").trim().toUpperCase();
        if (!trimmed) return "";
        return trimmed.startsWith("#") ? trimmed : "#" + trimmed;
      }

      // 判断是否为完整合法的 #RRGGBB 颜色。
      function isCompleteHexColor(value) {
        return /^#[0-9A-F]{6}$/u.test(value);
      }

      // 归一化整数范围。
      function clampInteger(value, fallback, min, max) {
        if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
        return Math.min(max, Math.max(min, Math.round(value)));
      }

      // 归一化十六进制颜色，非法值回退默认色。
      function normalizeHexColor(value, fallback) {
        if (typeof value !== "string") return fallback;
        const normalized = value.trim().toUpperCase();
        return /^#[0-9A-F]{6}$/u.test(normalized) ? normalized : fallback;
      }

      // 归一化容错等级。
      function normalizeErrorCorrectionLevel(value) {
        return value === "L" || value === "M" || value === "Q" || value === "H"
          ? value
          : DEFAULT_QR_CODE_OPTIONS.errorCorrectionLevel;
      }

      // 归一化二维码参数（与主应用 qrCode.ts 保持一致）。
      function normalizeQrCodeOptions(raw) {
        const source = raw && typeof raw === "object" ? raw : {};
        return {
          errorCorrectionLevel: normalizeErrorCorrectionLevel(source.errorCorrectionLevel),
          margin: clampInteger(source.margin, DEFAULT_QR_CODE_OPTIONS.margin, 0, 8),
          scale: clampInteger(source.scale, DEFAULT_QR_CODE_OPTIONS.scale, 4, 12),
          darkColor: normalizeHexColor(source.darkColor, DEFAULT_QR_CODE_OPTIONS.darkColor),
          lightColor: normalizeHexColor(source.lightColor, DEFAULT_QR_CODE_OPTIONS.lightColor)
        };
      }

      // 归一化单条历史记录。
      function normalizeQrCodeHistoryEntry(raw) {
        const item = raw && typeof raw === "object" ? raw : {};
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const inputText = typeof item.inputText === "string" ? item.inputText.trim() : "";
        const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
        if (!id || !inputText || !createdAt) return null;
        return {
          id,
          inputText,
          createdAt,
          options: normalizeQrCodeOptions(item.options)
        };
      }

      // 归一化持久化状态。
      function normalizePersistedState(raw) {
        const state = raw && typeof raw === "object" ? raw : {};
        const history = Array.isArray(state.history)
          ? state.history.map(normalizeQrCodeHistoryEntry).filter(Boolean)
          : [];
        return {
          inputText: typeof state.inputText === "string" ? state.inputText : "",
          options: normalizeQrCodeOptions(state.options),
          history
        };
      }

      // 生成历史主键。
      function makeQrCodeHistoryId() {
        return "qr-history-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      }

      // 按输入文本去重、按时间倒序并裁剪最大条数。
      function dedupeAndCapHistory(current, nextEntry) {
        return [nextEntry, ...current.filter((item) => item.inputText !== nextEntry.inputText)]
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
          .slice(0, QR_CODE_HISTORY_LIMIT);
      }

      // 同步参数到控件 DOM。
      function syncOptionsToDom() {
        optLevel.value = currentOptions.errorCorrectionLevel;
        optMargin.value = String(currentOptions.margin);
        optScale.value = String(currentOptions.scale);
        optDarkHex.value = currentOptions.darkColor;
        optDarkNative.value = currentOptions.darkColor;
        darkSwatch.style.backgroundColor = currentOptions.darkColor;
        optLightHex.value = currentOptions.lightColor;
        optLightNative.value = currentOptions.lightColor;
        lightSwatch.style.backgroundColor = currentOptions.lightColor;
      }

      // 持久化到插件隔离存储。
      function persistState() {
        void callHost("storage.set", {
          key: STORAGE_KEY,
          value: {
            inputText: inputEl.value,
            options: currentOptions,
            history: historyEntries
          }
        }).catch(() => {});
      }

      // 渲染预览区（空态或二维码图片）。
      function renderPreview() {
        if (!currentDataUrl) {
          previewBox.innerHTML =
            '<div class="preview-empty">' +
            '<div class="preview-empty-icon">QR</div>' +
            '<p style="margin:16px 0 0;font-size:14px;font-weight:500;color:#1f2937">等待生成二维码</p>' +
            '<p style="margin:8px 0 0;font-size:12px;line-height:1.6;color:rgba(31,41,55,0.6)">输入文本并点击“生成二维码”后，这里会展示可复制、可下载的预览图片。</p>' +
            "</div>";
          return;
        }
        previewBox.innerHTML = `<div class="preview-frame"><img src="${currentDataUrl}" alt="生成的二维码预览" class="preview-img" /></div>`;
      }

      // 渲染右侧历史列表。
      function renderHistory() {
        btnClearHistory.disabled = historyEntries.length === 0;
        if (historyEntries.length === 0) {
          historyListEl.innerHTML =
            '<div style="display:flex;flex:1;min-height:240px;align-items:center;justify-content:center;padding:16px;text-align:center">' +
            '<div style="max-width:220px">' +
            '<p style="margin:0;font-size:13px;font-weight:500;color:#1f2937">还没有历史记录</p>' +
            '<p style="margin:8px 0 0;font-size:12px;line-height:1.6;color:rgba(31,41,55,0.6)">首次生成二维码后，这里会保存最近记录，并在下次进入工具时继续展示。</p>' +
            "</div></div>";
          return;
        }

        historyListEl.innerHTML = "";
        for (const item of historyEntries) {
          const row = document.createElement("div");
          row.className = "history-item" + (item.id === activeHistoryId ? " active" : "");

          const top = document.createElement("div");
          top.className = "history-top";

          const left = document.createElement("div");
          left.style.minWidth = "0";
          left.style.flex = "1";
          const txt = document.createElement("div");
          txt.className = "history-text";
          txt.textContent = item.inputText;
          const time = document.createElement("div");
          time.className = "history-time";
          time.textContent = new Date(item.createdAt).toLocaleString("zh-CN", { hour12: false });
          left.appendChild(txt);
          left.appendChild(time);

          const btns = document.createElement("div");
          btns.style.display = "flex";
          btns.style.gap = "4px";
          btns.style.flexShrink = "0";

          const useBtn = document.createElement("button");
          useBtn.type = "button";
          useBtn.className = "btn btn-ghost btn-xs";
          useBtn.textContent = "使用";
          useBtn.onclick = async () => {
            inputEl.value = item.inputText;
            currentOptions = normalizeQrCodeOptions(item.options);
            activeHistoryId = item.id;
            syncOptionsToDom();
            clearNotice();
            await generateQr(item.inputText, currentOptions, false);
          };

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn btn-ghost btn-xs btn-danger";
          delBtn.textContent = "删除";
          delBtn.onclick = () => {
            historyEntries = historyEntries.filter((h) => h.id !== item.id);
            if (activeHistoryId === item.id) activeHistoryId = "";
            clearNotice();
            renderHistory();
            persistState();
          };

          btns.appendChild(useBtn);
          btns.appendChild(delBtn);
          top.appendChild(left);
          top.appendChild(btns);

          const chips = document.createElement("div");
          chips.className = "history-chips";
          chips.innerHTML =
            `<span class="history-chip">纠错 ${item.options.errorCorrectionLevel}</span>` +
            `<span class="history-chip">缩放 ${item.options.scale}</span>` +
            `<span class="history-chip">留白 ${item.options.margin}</span>` +
            `<span class="history-chip">颜色已保存</span>`;

          row.appendChild(top);
          row.appendChild(chips);
          historyListEl.appendChild(row);
        }
      }

      // 统一生成二维码：支持手动生成、历史恢复和启动后自动恢复三种入口。
      async function generateQr(nextInputText = inputEl.value, nextOptions = currentOptions, persistHistory = true) {
        const trimmedInputText = String(nextInputText || "").trim();
        if (!trimmedInputText) {
          currentDataUrl = "";
          renderPreview();
          showNotice("warning", "请先输入 URL 或任意文本。");
          return;
        }

        generating = true;
        btnGenerate.disabled = true;
        btnGenerate.textContent = "生成中...";
        try {
          const dataUrl = await window.QRCode.toDataURL(trimmedInputText, {
            errorCorrectionLevel: nextOptions.errorCorrectionLevel,
            margin: nextOptions.margin,
            scale: nextOptions.scale,
            color: {
              dark: nextOptions.darkColor,
              light: nextOptions.lightColor
            }
          });
          currentDataUrl = dataUrl;
          renderPreview();

          if (persistHistory) {
            inputEl.value = trimmedInputText;
            const entry = {
              id: makeQrCodeHistoryId(),
              inputText: trimmedInputText,
              createdAt: new Date().toISOString(),
              options: normalizeQrCodeOptions(nextOptions)
            };
            historyEntries = dedupeAndCapHistory(historyEntries, entry);
            activeHistoryId = entry.id;
            renderHistory();
          } else {
            const matched = historyEntries.find((item) => item.inputText === trimmedInputText);
            activeHistoryId = matched ? matched.id : activeHistoryId;
            renderHistory();
          }

          showNotice("success", "二维码已生成。");
          persistState();
        } catch (err) {
          currentDataUrl = "";
          renderPreview();
          showNotice("error", "生成失败：" + (err?.message || String(err)));
        } finally {
          generating = false;
          btnGenerate.disabled = false;
          btnGenerate.textContent = "生成二维码";
        }
      }

      // 绑定参数事件。
      optLevel.onchange = () => {
        currentOptions = normalizeQrCodeOptions({ ...currentOptions, errorCorrectionLevel: optLevel.value });
        persistState();
      };
      optMargin.onchange = () => {
        currentOptions = normalizeQrCodeOptions({ ...currentOptions, margin: Number(optMargin.value) });
        optMargin.value = String(currentOptions.margin);
        persistState();
      };
      optScale.onchange = () => {
        currentOptions = normalizeQrCodeOptions({ ...currentOptions, scale: Number(optScale.value) });
        optScale.value = String(currentOptions.scale);
        persistState();
      };

      // 绑定颜色选择器（支持色块取色与十六进制文本框实时双向同步）。
      function bindColorPicker(swatchBtn, hexInput, nativeInput, optionKey, swatchEl) {
        swatchBtn.onclick = () => nativeInput.click();
        nativeInput.oninput = () => {
          currentOptions = normalizeQrCodeOptions({ ...currentOptions, [optionKey]: nativeInput.value });
          syncOptionsToDom();
          persistState();
        };
        hexInput.oninput = () => {
          const draft = normalizeEditableHexColor(hexInput.value);
          hexInput.value = draft;
          if (isCompleteHexColor(draft)) {
            currentOptions = normalizeQrCodeOptions({ ...currentOptions, [optionKey]: draft });
            nativeInput.value = currentOptions[optionKey];
            swatchEl.style.backgroundColor = currentOptions[optionKey];
            persistState();
          }
        };
        const commitHex = () => {
          const draft = normalizeEditableHexColor(hexInput.value);
          if (isCompleteHexColor(draft)) {
            currentOptions = normalizeQrCodeOptions({ ...currentOptions, [optionKey]: draft });
          }
          syncOptionsToDom();
          persistState();
        };
        hexInput.onblur = commitHex;
        hexInput.onkeydown = (ev) => {
          if (ev.key !== "Enter") return;
          ev.preventDefault();
          commitHex();
        };
      }

      bindColorPicker(document.getElementById("btnDarkSwatch"), optDarkHex, optDarkNative, "darkColor", darkSwatch);
      bindColorPicker(document.getElementById("btnLightSwatch"), optLightHex, optLightNative, "lightColor", lightSwatch);

      inputEl.oninput = () => persistState();
      btnGenerate.onclick = () => {
        if (!generating) void generateQr(inputEl.value, currentOptions, true);
      };

      document.getElementById("btnSample").onclick = () => {
        inputEl.value = DEFAULT_SAMPLE_TEXT;
        currentOptions = { ...DEFAULT_QR_CODE_OPTIONS };
        syncOptionsToDom();
        clearNotice();
        persistState();
      };

      document.getElementById("btnClear").onclick = () => {
        inputEl.value = "";
        currentOptions = { ...DEFAULT_QR_CODE_OPTIONS };
        currentDataUrl = "";
        activeHistoryId = "";
        syncOptionsToDom();
        renderPreview();
        renderHistory();
        clearNotice();
        persistState();
      };

      document.getElementById("btnResetOpts").onclick = () => {
        currentOptions = { ...DEFAULT_QR_CODE_OPTIONS };
        syncOptionsToDom();
        persistState();
        showNotice("success", "二维码参数已重置为默认值。");
      };

      document.getElementById("btnCopyText").onclick = async () => {
        if (!inputEl.value.trim()) {
          showNotice("warning", "当前没有可复制的输入内容。");
          return;
        }
        try {
          await callHost("clipboard.writeText", { text: inputEl.value });
          showNotice("success", "输入内容已复制。");
        } catch (err) {
          showNotice("error", "复制失败：" + (err?.message || String(err)));
        }
      };

      btnCopyImg.onclick = async () => {
        if (!currentDataUrl) {
          showNotice("warning", "请先生成二维码，再复制图片。");
          return;
        }
        try {
          await callHost("clipboard.writeImage", { dataUrl: currentDataUrl });
          showNotice("success", "二维码图片已复制。");
        } catch (err) {
          showNotice("error", "复制图片失败：" + (err?.message || String(err)));
        }
      };

      btnDownload.onclick = () => {
        if (!currentDataUrl) {
          showNotice("warning", "请先生成二维码，再下载图片。");
          return;
        }
        const a = document.createElement("a");
        a.href = currentDataUrl;
        a.download = `qr-code-${Date.now()}.png`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        showNotice("success", "二维码图片已开始下载。");
      };

      btnClearHistory.onclick = () => {
        historyEntries = [];
        activeHistoryId = "";
        clearNotice();
        renderHistory();
        persistState();
      };

      // 启动时从 SQLite plugin_kv_store 恢复状态；若已有输入则自动生成一次预览。
      (async () => {
        try {
          await callHost("init");
          const saved = await callHost("storage.get", { key: STORAGE_KEY });
          const restored = normalizePersistedState(saved);
          inputEl.value = restored.inputText;
          currentOptions = restored.options;
          historyEntries = restored.history;
        } catch {
          // 忽略恢复异常，回退到默认空态。
        } finally {
          hydrateMask.style.display = "none";
          appRoot.style.display = "flex";
          syncOptionsToDom();
          renderPreview();
          renderHistory();
          if (inputEl.value.trim()) {
            await generateQr(inputEl.value, currentOptions, false);
          }
        }
      })();
    </script>
