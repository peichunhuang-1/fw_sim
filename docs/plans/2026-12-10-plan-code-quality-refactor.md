# 程式碼品質、可維護性與可讀性重構計畫

> **範圍與原則**：本計畫僅針對**程式碼品質、Coding Style、架構分層、可維護性與可讀性**進行重構，**不改變既有功能規格與外部行為**。每個 Milestone 皆設計為可獨立提交、可由既有自動化測試完整驗證的增量步驟。

---

## 0. 現況掃描基線（2026-12-10）

### 規模與靜態指標

| 面向 | 現況數據 | 備註 |
|---|---|---|
| **總程式碼量** | ~30,480 行 | `extension/src`（62 檔）、`extension/test`、`world/fw_world`（42 檔）、`tests/`、`scripts/` |
| **TypeScript 檢查** | `tsc` / `eslint` / `prettier` 全綠 | `strict: true`、`extension/src/` **0 個 `any`**、**0 處 `TODO/FIXME`**；但 5 處 `as unknown as`、17 處 `!`、17 處 `(e as Error).message` |
| **Webview 內嵌碼** | ~1,400 行原始 HTML/CSS/JS | 內嵌於 `editor_page.ts`（1,069 行）、`viewer_page.ts`（230 行）、`import_panel.ts`（200 行），完全不受 TS/ESLint/Prettier 檢查 |
| **Python 型別標註** | 586 函式中 223 個缺完整標註（38%） | 呈「雙世代斷層」：新模組（`core/`、`backends/`、`authoring/`）有 `from __future__ import annotations` 與高標註率；10 個舊 Isaac 頂層模組標註率 0% 且被排除在 `pyright` 外 |
| **Python 工具鏈缺口** | `ruff format --check` 僅涵蓋 6 檔 | [scripts/check.sh](../../scripts/check.sh#L31) 未涵蓋全 repo；18 個 Python 檔有超過 120 字元的行；全專案 0 處使用標準 `logging` |
| **最高複雜度熱點（TS）** | `registerAssetCommands()` CC=101 (521L) | 其次 `registerViewCommands()` CC=64、`lintWorld()` CC=59、`checkObject()` CC=59、`registerAuthoringCommands()` CC=53、`handleMessage()` CC=43 |
| **最高複雜度熱點（Py）** | `object_spec()` CC=45 (63L) | 其次 `import_asset()` CC=43 (128L, 20 參數)、`check_robot()` CC=36、`_build_usd_object()` CC=32 (138L)、`main.handle()` CC=28、`server._handle()` CC=26 |

### 既有架構優勢（重構時需保留）
1. **清晰的測試邊界**：`editor_model.ts`、`world_file.ts`、`runtime/*` 刻意不 import `vscode`，可直接以純 Node 單元測試驗證。
2. **強型別起點**：TS 端 `strict: true` 基礎紮實；Python 端 [core/interfaces.py](../../world/fw_world/core/interfaces.py) 的 `PhysicsEngine` / `RenderEngine` 分層與 [common.py](../../world/fw_world/common.py) 的共用工具設計良好。
3. **極低的技術債註解雜訊**：全專案沒有殘留 `TODO/FIXME/HACK`。

---

## 1. 問題分類總結

### 1.1 高優先級：架構債與最大維護痛點

1. **Webview 大量原始 JS/CSS 內嵌於 TS 字串**
   - [editor_page.ts](../../extension/src/editor/editor_page.ts#L8-L1069)（890 行內嵌 JS）、[viewer_page.ts](../../extension/src/viewer_page.ts#L14-L230)、[import_panel.ts](../../extension/src/authoring/import_panel.ts#L75-L200) 繞過所有靜態檢查與測試。
   - [import_panel.ts](../../extension/src/authoring/import_panel.ts#L150) 以 `${sizeAfter.toString()}` 注入 TS 函式原始碼，對打包或重構極為脆弱。
   - [editor_page.ts](../../extension/src/editor/editor_page.ts#L624-L661) 與 [L740-L741](../../extension/src/editor/editor_page.ts#L740-L741) 多處 `innerHTML` 未跳脫，且 [L677-L798](../../extension/src/editor/editor_page.ts#L677-L798) 混用瀏覽器隱式全域 DOM ID（`inpX`、`arrN`）與 `getElementById`。
   - `postMessage` 雙向協定無統一 discriminated union 型別（[world_editor.ts](../../extension/src/editor/world_editor.ts#L35-L50)、[viewer.ts](../../extension/src/viewer.ts#L140-L149)、[import_panel.ts](../../extension/src/authoring/import_panel.ts#L26-L27)）。

2. **Python 雙軌 `WorldServer` 與新舊架構漂移**
   - [main.py](../../world/fw_world/main.py#L70-L918)（舊 Isaac 專用，849 行）與 [core/server.py](../../world/fw_world/core/server.py#L92-L632)（新通用架構，541 行）複製整套控制平面，已出現漂移：`core/server.py` 的 `next_prune`（[L130](../../world/fw_world/core/server.py#L130)）未接上 `participants.prune/recheck`、缺少 `retry_held()`、lockstep 傳入空 `{}` 而未消耗 `CoreRosBridge.sent/received`。
   - [\_\_main\_\_.py](../../world/fw_world/__main__.py#L21-L85) 與 [main.py](../../world/fw_world/main.py#L26-L67) 重複定義 CLI 參數，且 `backends/isaac/backend.py` 未被實際接入。
   - [sensors.py](../../world/fw_world/sensors.py#L332-L386) 與 [core/ros_bridge.py](../../world/fw_world/core/ros_bridge.py#L85-L175) 各自維護 ROS 訊息組裝，且 `ros_bridge.py:147` 用非決定性的 `hash(key)` 作為 GPS RNG seed。
   - [mock/backend.py](../../world/fw_world/backends/mock/backend.py#L61-L252) 大量重寫 [backends/base.py](../../world/fw_world/backends/base.py#L234-L381) 的 `SceneBackedSimBackend`。

3. **巨型檔案與過高複雜度函式**
   - **TS**：[asset_commands.ts](../../extension/src/commands/asset_commands.ts)（585L, CC=101）、[world_file.ts](../../extension/src/world_file.ts)（574L, 5 種職責）、[world_controller.ts](../../extension/src/world_controller.ts)（533L, 混入 `vscode.window` UI）、[editor_model.ts](../../extension/src/editor/editor_model.ts)（508L）、[layout.ts](../../extension/src/world/layout.ts)（446L）、[docker.ts](../../extension/src/docker.ts)（427L）、[sidebar_view.ts](../../extension/src/views/sidebar_view.ts)（399L）、[viewer.ts](../../extension/src/viewer.ts)（386L）、[world_editor.ts](../../extension/src/editor/world_editor.ts)（363L, 160L `handleMessage`）、[authoring_commands.ts](../../extension/src/commands/authoring_commands.ts)（301L）、[lint.ts](../../extension/src/world/lint.ts)（287L, 130L `lintWorld`）。
   - **Python**：[main.py](../../world/fw_world/main.py)（954L）、[views.py](../../world/fw_world/views.py)（687L）、[core/server.py](../../world/fw_world/core/server.py)（632L, `__init__` 13 參數）、[protocol.py](../../world/fw_world/protocol.py)（605L）、[mujoco/backend.py](../../world/fw_world/backends/mujoco/backend.py)（534L）、[genesis/backend.py](../../world/fw_world/backends/genesis/backend.py)（484L）、[sensors.py](../../world/fw_world/sensors.py)（440L）、[authoring/cli.py](../../world/fw_world/authoring/cli.py)（430L）、[authoring/importer.py](../../world/fw_world/authoring/importer.py)（321L, `import_asset` 128L / 20 參數）。

4. **模組分層倒置與循環依賴**
   - [shared/types.ts](../../extension/src/shared/types.ts#L3) 反向 import `../world/layout`，破壞 `shared/` 作為純葉層的設計，造成多條循環依賴。
   - [runtime/types.ts](../../extension/src/runtime/types.ts#L5) 與 [env_manager.ts](../../extension/src/runtime/env_manager.ts#L9) 從 `../docker` 引入共用型別，讓非 Docker runtime 耦合到 `docker.ts`；同時 `docker.ts` 混雜通用 CLI 與 Isaac 專屬常數。
   - [authoring/mcp_server.py](../../world/fw_world/authoring/mcp_server.py#L21) 反向 import [authoring/cli.py](../../world/fw_world/authoring/cli.py#L38-L95) 中的目錄／規格查詢函式。
   - `extension/src/` 根目錄 14 個扁平檔與 `world/`、`runtime/`、`views/` 等子目錄混存，且保留多個歷史 re-export barrel。

### 1.2 中優先級：重複樣板、防禦性錯誤處理與資源衛生

1. **高頻重複程式碼**
   - **TS**：4 份 `spawn` wrapper（`docker.ts`、`env_manager.ts`、`installer.ts`、`cli_bridge.ts`）、2 份 Docker run args 與 4 處 readonly bind-mount 組裝（`docker.ts`）、5 份 `cmd()` 指令註冊樣板（`commands/*.ts`）、4 份 `esc()` HTML escape、3 份 TCP self-connect 檢查（`world_client.ts`、`rtsp.ts`、`remote_runtime.ts`）、2 份 POSIX 路徑映射（`docker_runtime.ts` vs `remote_runtime.ts`）、2 份 WorldIR 編譯管線（`world_controller.ts` vs `worldc.ts`）、`ui/dialogs.ts` 在 `asset_commands.ts`/`authoring_commands.ts` 被大量繞過、17 處 `(e as Error).message` 未改用 `shared/format.ts:errorMessage`。
   - **Python**：2 份 `usd2mjcf` 轉換（[asset_cache.py](../../world/fw_world/core/asset_cache.py#L133-L201)）、2 份 Turbo colormap LUT（`views.py` vs `core/sensor_math.py`）、3 份四元數實作（`backends/base.py`、`kinematics.py`、`preview.py`）、4 處基本形體縮放邏輯、2 份 follow-camera pose 與 `_apply_held_commands`（`mujoco` vs `genesis`）、2 份 asset 目錄反查（`cli.py` vs `mcp_server.py`）、重複定義的常數（`COLLISIONS`/`FRONTS`/`PLACEMENTS`/`VIEWS`）。

2. **錯誤處理、執行緒安全、效能與資源生命週期**
   - **TS 連線與資源**：`world_client.ts:138-150` 與 `rtsp.ts:156-162` 連線後缺持久 `error` listener；`rtsp.ts:163-169` 的 `timed()` 未 `clearTimeout`；`docker.ts:410` `follow()` 缺 `error` listener；`docker.ts:310` / `env_manager.ts:80` 在 `error` 事件未移除 `AbortSignal` listener；`world_controller.ts:406-408` `setInterval(async ...)` 缺 `.catch()` 與防重入；`viewer.ts:215` 缺併發 `start()/stop()` generation token；`ReactiveTreeProvider`、`SidebarView`、`Viewers`、`status_bar`、`WorldEditor` 缺少完整 `dispose()` 清理。
   - **TS 不必要 I/O**：[objects_view.ts](../../extension/src/views/objects_view.ts#L81-L84) 隨每秒 tick 清除快取導致每秒同步重讀 `world.yaml`；[assets/store.ts](../../extension/src/assets/store.ts#L207-L241) 的 `resolveAsset()` 每次查詢重掃磁碟。
   - **Python 防護與資源**：[control.py](../../world/fw_world/control.py#L63) `req.get("id")` 在 `try` 之外且對 non-blocking socket 用 `sendall`；伺服器 `_handle()` 直接 `req[key]` 拋 `KeyError` 而非 `ValueError`；[genesis/backend.py](../../world/fw_world/backends/genesis/backend.py#L459) 直接 `print()` 到 stdout 污染 JSON/MCP；[loadtest.py](../../world/fw_world/authoring/loadtest.py#L65-L114) 與 [preview.py](../../world/fw_world/authoring/preview.py#L135-L174) 缺 `try...finally` 釋放資源；[mcp_server.py](../../world/fw_world/authoring/mcp_server.py#L31) import 時建 `_TMP` 從未清理；[frame_streamer.py](../../world/fw_world/core/frame_streamer.py#L120-L122) `server_close()` 未放進 `finally` 且 `parent.sent += 1` 未加鎖；[views.py](../../world/fw_world/views.py#L408) 無鎖讀取 `Stream` 欄位；`isaac`/`mujoco` backend 共 16 處 runtime `assert` 應改 `RuntimeError`；`worldc.py`/`loadtest.py` 缺 subprocess `timeout`；`packs.py`/`polyhaven.py` 解壓／下載缺路徑穿越檢查。
   - **隱藏副作用與全域狀態**：`ros_io.py:9` 全域 `CALLS = [0]`；`backends/base.py:171-181` 暫時 monkey-patch `protocol.MODEL_SUFFIXES`；`coordination.py:113-151` 的 `blockers()` 查詢暗中修改 `self.short`；熱迴圈（`ros_io.py:81`、`sensors.py:254`、`ros_bridge.py:87-89`）每步重複 import。

### 1.3 低優先級：Coding Style、型別精度、死碼與工具鏈

1. **工具鏈覆蓋**：[check.sh](../../scripts/check.sh#L31) 僅格式化檢查 6 個 Python 檔；[pyproject.toml](../../pyproject.toml#L58-L74) 的 `pyright` 漏掉 10 個舊模組，已納入的 `protocol.py`（7/29）與 `participants.py`（4/8）未補完標註；`tests/*.sh` 缺 `-u` 與 `#!/usr/bin/env bash`；18 支 Python 測試腳本手寫 `sys.path.insert`。
2. **型別與風格**：5 處可消除的 `as unknown as`（`world_controller.ts:134`、`viewer.ts:129,223`、`world_file.ts:541`、`world_client.ts:184`）；[world_commands.ts](../../extension/src/commands/world_commands.ts#L144) 靠 `split(" — ")` 轉型 `BackendKind`；`JSON.parse(JSON.stringify(...))` 可改 `structuredClone()`；[export.py](../../world/fw_world/authoring/export.py#L92-L155) 手動拼 XML 應改 `ElementTree`；`WorldView` class 與 type 同名碰撞；`next_ns` 在兩個 Python 檔不同語意；`main.py` 舊 `box` 術語漂移；`mjpeg_http` 實為 PNG 串流；英美拼字與 `camelCase`/`snake_case` 混用；單字母變數過多與魔術數字分散；全 Python 未使用 `logging`。
3. **清單漂移與小缺漏**：[asset_commands.ts](../../extension/src/commands/asset_commands.ts#L35) 的 `AUTHORING_SUFFIXES` 含 `.ply`/`.usdz`，但 [shared/constants.ts](../../extension/src/shared/constants.ts#L8-L20) 的 `ASSET_MODEL_SUFFIXES` 漏列；[world_file.ts](../../extension/src/world_file.ts#L265) 展開非物件 `geo_origin` 會被靜默吞掉；[manifest.py](../../world/fw_world/authoring/manifest.py#L59-L76) 未排除 `bool`/`NaN`/`inf`。
4. **死碼與過時註解**：
   - TS：`world_view.ts:5,9`（`secs`）、`world_editor.ts:118-120`（`focusObject`）、`shared/errors.ts:31`（`PauseProblem`）、`session_registry.ts:36-44`（`allocatePorts`）、`editor_page.ts:27`（`--danger`）與 `L872,880`（`origYaw`/`origPos`）。
   - Python：`perception.py:25`（`CAMERA_KINDS`）、`coordination.py:175-177`（`LockstepGate.next_ns`）、`backends/base.py:52-54,100-105`（`quat_xyzw_to_wxyz`、`object_euler_deg`）、`importer.py:36`（`NAME`）、`frame_streamer.py:54`（`self.dropped`）、`sensors.py:63-64`（誤拼註解）、`coordination.py:3`（中英混寫 docstring）、`backends/__init__.py:1` 與 `cli.py:344`（過時說明）。

---

## 2. 實施里程碑（Milestones）

```mermaid
flowchart LR
  M1["M1: 快贏清理、安全衛生與檢查閘門"] --> M2["M2: TS 分層解耦與共用設施去重"]
  M1 --> M5["M5: Python Core/Backends/Authoring 去重與拆解"]
  M2 --> M3["M3: TS 巨型模組拆分與目錄正規化"]
  M3 --> M4["M4: Webview 前端工程化 (TS + 型別協定)"]
  M5 --> M6["M6: Python 舊 Isaac 模組現代化與雙軌收斂"]
```

> **並行策略**：完成 **M1** 後，TypeScript 線（**M2 → M3 → M4**）與 Python 線（**M5 → M6**）彼此獨立，可依需求擇一優先或交替推進。

---

### Milestone 1：快贏清理、防禦性衛生與靜態檢查強化（低風險）

**目標**：不改動任何架構邊界，先收斂所有低風險品質缺口、潛在資源／連線隱憂與檢查閘門，建立可靠的安全網。

**工作清單**：
1. **死碼、過時註解與小處漂移清理**
   - 移除上述 TS（6 處）與 Python（8 處）死碼／過時註解。
   - 同步 `ASSET_MODEL_SUFFIXES`（補 `.ply`/`.usdz`）、修正 `world_file.ts:265` `geo_origin` 驗證、於 `manifest.py` 改用 `common.is_finite_number`、修正 `importer.py`/`mesh.py` 對 `scale <= 0` 與空軸處理。
2. **TS 型別精度與錯誤格式化統一**
   - 全面將 17 處 `(e as Error).message` 改為 `shared/format.ts:errorMessage(e)`。
   - 消除全部 5 處 `as unknown as`（讓 `wire()` 回傳 `WorldIR`、`WorldController.request<T>()` 泛型化、`forYaml()` 定義序列化型別、補 `WorldEvent` guard）與 3 處可避免的 `!`。
   - `world_commands.ts:144` 改用 `ui.pickItem`；`JSON.parse(JSON.stringify(...))` 改用 `structuredClone()`。
3. **資源釋放、鎖與防禦性防護**
   - TS：`world_client.ts` / `rtsp.ts` 補持久 `error` listener；`rtsp.ts:timed()` 清 timer 與斷線 reject；`docker.ts:follow()` 補 `error` listener；`docker.ts`/`env_manager.ts` 在 `error` 時移除 `AbortSignal` listener；`world_controller.ts:406` `setInterval` 補防重入與錯誤捕獲；`ObjectsView` 僅於 `worldFile` 變動或 `reload()` 時清快取。
   - Python：`control.py` 驗證 `isinstance(req, dict)` 並處理必填參數轉 `ValueError`；`frame_streamer.py` 的 `server_close()` 進 `finally` 且為 `sent` 加鎖；`views.py` 補齊 `Stream.cv` 讀取鎖；`loadtest.py` 與 `preview.py` 補 `try...finally` 資源清理；`mcp_server.py` 改為延遲建立與退出清理暫存目錄；`genesis/backend.py:459` 移除 stdout `print()`；`worldc.py`/`loadtest.py` 補 subprocess `timeout`；`packs.py`/`polyhaven.py` 補路徑穿越防護。
4. **強化檢查閘門**
   - [scripts/check.sh](../../scripts/check.sh#L31) 將 `ruff format --check` 擴大至全部 `world/` 與 `tests/`（先跑一次 `ruff format` 獨立 commit）。
   - 補齊 `protocol.py` 與 `participants.py` 剩餘函式型別標註。
   - 統一 `tests/*.sh` 為 `#!/usr/bin/env bash` 與 `set -euo pipefail`。

**驗收標準**：
- `scripts/check.sh` 全綠（含全 repo `ruff check` + `ruff format --check` + `pyright` + TS `npm run check`）。
- `extension/src/` 內 `as unknown as` 為 0、`(e as Error).message` 為 0。
- 新增對應防禦性回歸單元測試（非物件 JSON control 請求、非物件 `geo_origin`、`scale=0` 等）。

---

### Milestone 2：TypeScript 核心分層解耦與共用設施去重

**目標**：打通 `extension/src/` 的單向依賴分層，將重複的底層封裝與指令／UI 樣板收斂成單一實作。

**工作清單**：
1. **打破循環依賴與型別歸位**
   - 將 `LayoutEntry`、`Vec2`、`AssetInfo` 等共用資料型別移至 `shared/types.ts`（或拆分純型別檔），確保 `shared/` 零向上依賴。
   - 將 `ContainerState`、`PullProgress`、`WorldRun` 移出 `docker.ts` 至 `runtime/types.ts`（或 `shared/types.ts`），解除 `local_runtime.ts`、`remote_runtime.ts`、`env_manager.ts` 對 `docker.ts` 的依賴。
2. **共用底層設施抽離**
   - 新增 `shared/process.ts`：統一 `docker.ts`、`env_manager.ts`、`installer.ts`、`cli_bridge.ts` 共 4 份 `spawn` wrapper（內建串流、逾時與 `AbortSignal` 清理）。
   - 新增 `shared/net.ts`：統一 `world_client.ts`、`rtsp.ts`、`remote_runtime.ts` 的 TCP 連線與 self-connect 檢查。
   - 重構 `docker.ts`：抽出共用的容器參數／readonly bind-mount builder，消除 `runArgs()` 與 `backendContainerRunArgs()` 重複；將 Isaac 專屬常數與邏輯移入 `runtime/docker_runtime.ts`（或 `runtime/isaac_docker.ts`）。
   - 在 `DockerWorldRuntime` 與 `RemoteRuntime` 間共用 POSIX 路徑映射工具。
3. **統一對話框、指令樣板與快取／刷新機制**
   - 擴充 `ui/dialogs.ts`（補 `info`、`pickFile`、多按鈕 `confirm`、`withProgress`），將 `asset_commands.ts`、`authoring_commands.ts`、`world_commands.ts`、`world_editor.ts` 繞過 `ui.*` 的呼叫全面遷移。
   - 新增 `commands/common.ts`：統一 `cmd()` 註冊器、`parseVec3Input()`、`pickLibraryScope()`、`pickWorkspaceFolder()` 與具型別的 TreeItem argument guards。
   - `assets/store.ts:resolveAsset()` 接受預掃描 library 清單，避免單次檢查／編譯重複掃描磁碟。
   - 在 `extension.ts` 集中 `refreshWorldUi()` 取代 4 處分散的 reload 閉包，移除 `asset_commands.ts:94` 外部直接 `ctl.emit("change", ...)`；補齊 `ReactiveTreeProvider`、`SidebarView`、`Viewers`、`status_bar`、`WorldEditor` 的 `dispose()` 清理。

**驗收標準**：
- `shared/` 目錄對外部零反向依賴；`local_runtime.ts` / `remote_runtime.ts` / `env_manager.ts` 不再 import `docker.ts`。
- `commands/*.ts` 不再直接呼叫 `vscode.window.showQuickPick/showInputBox/showOpenDialog`。
- 所有 TS 單元測試、Mock E2E 與 VS Code 測試全綠。

---

### Milestone 3：TypeScript 巨型模組拆分與目錄正規化

**目標**：將高複雜度、多職責的 TS 檔案拆為單一職責模組，使每個核心函式可於一頁內讀懂。

**工作清單**：
1. **World 核心拆解**
   - 拆 `world_file.ts`（574L）→ `world/schema.ts`（驗證）、`world/io.ts`（讀寫／探索／無損 YAML 修補）、`world/wire.ts`（WorldIR 編譯，並與 `cli/worldc.ts` 共用 `compileWorldIR`）。
   - 拆 `world/lint.ts:lintWorld()`（130L, CC=59）為 4 個獨立 pass 函式；拆 `world/layout.ts` 為 `layout_schema.ts` 與 `layout_expand.ts`（將 `assetInfos` 移回 `assets/store.ts`）。
   - 精簡 `world_controller.ts`：將進度條／警告對話框等 VS Code UI 互動改由呼叫端注入或透過回呼處理；`viewer.ts:start()` 拆出 `attachMjpegStream()` / `attachRtspStream()` 並加入 generation token 防止併發競態。
2. **Commands / Editor / Views 拆解**
   - 拆 `commands/asset_commands.ts`（585L, CC=101）→ `library_commands.ts`、`object_commands.ts`、`import_asset_command.ts`。
   - 將 `authoring_commands.ts` 與 `view_commands.ts` 的大閉包提取為模組頂層具名函式。
   - 拆 `editor/editor_model.ts`（508L）→ `editor_geometry.ts`、`editor_history.ts`、`editor_persistence.ts`（與 `world_editor.ts` 共用 `expandWithPieces()`）；重構 `world_editor.ts:handleMessage()` 為窮舉 `switch (m.type)` + 具名方法。
   - 精簡 `views/sidebar_view.ts`（399L）：抽出 6 個 `SectionSpec`，改由子 provider 提供標準化 metadata 介面取代字串 sniffing 與陣列索引假設。
3. **目錄結構、命名與常數正規化**
   - 將 `src/` 根目錄扁平檔逐步歸位（如 `robots/`、`viewer/`、`world/`），清理多餘 re-export barrel。
   - 解決 `WorldView`（TreeDataProvider class vs YAML schema type）命名碰撞；統一 `world_view.ts` 的 `contextValue` 前綴為 `fwSim.*`；集中散落的 timeout／預設相機／lint 門檻常數至 `shared/constants.ts`。

**驗收標準**：
- 單一檔案目標不超過 ~300–350 行；不再有 CC > 30 的單體巨函式。
- `npm run check` 與 `esbuild` 打包（含 `worldc.cjs` 與 VSIX）完全通過。

---

### Milestone 4：Webview 前端工程化與介面質感打磨（TypeScript + 型別協定 + `unslop`）

**目標**：徹底消除 TS 模板字串內的原始 JS/CSS，讓所有 Webview 前端程式碼納入 TypeScript、ESLint、Prettier；並依 `unslop` skill 原則對 World Editor、Viewer、Import Panel 做系統性視覺與排版打磨（不改變功能與區塊順序，保留 VS Code 主題適配）。

**工作清單**：
1. **共用協定與 HTML 殼層**
   - 建立 `src/shared/webview_protocol.ts`：為 World Editor、Viewer、Import Panel 定義完整雙向（Host ↔ Webview）discriminated union 訊息型別。
   - 建立 `src/shared/webview_html.ts`：統一 `escapeHtml()`（取代 4 份重複實作）、nonce 生成、CSP `<meta>` 組裝與共用基礎設計 Token（基於 VS Code theme CSS 變數與 4px 網格比例，相容深／淺／高對比主題）。
2. **建置管線擴充**
   - 在 [extension/esbuild.mjs](../../extension/esbuild.mjs) 增加 `platform: "browser", format: "iife"` bundle 步驟輸出至 `dist/webview/`（或內聯打包產物以相容單字串 HTML 測試）。
   - 讓 `src/webview/**/*.ts` 納入嚴格型別檢查、`npm run lint` 與 `npm run format:check`。
3. **三大 Webview 抽離與修繕**
   - **World Editor**：將 `editor_page.ts`（1,069L）拆為 `src/webview/editor/{main,renderer_2d,renderer_3d,inspector,interactions}.ts` + 樣式檔；全面改用顯式 DOM 查詢與安全跳脫／DOM API（消除 `innerHTML` 未跳脫與隱式全域 ID），直接 import `snapValue`。
   - **Viewer**：將 `viewer_page.ts` 內嵌 JS 抽至 `src/webview/viewer/main.ts`，合併雙重 `window.addEventListener("message", ...)`。
   - **Import Panel**：將 `import_panel.ts` 內嵌 JS 抽至 `src/webview/import/main.ts`，直接 import `sizeAfter`，徹底移除 `${sizeAfter.toString()}`。
4. **`unslop` 介面質感九步驟打磨（Polish Mode）**
   - 先針對既有 3 個 Webview 做 `unslop` Audit 並定出 5 行 **Direction**（Product / Character / World / Moments / Signature：精準、工程儀器感的機器人場景工作台，安靜的框架配清晰的畫布與模擬畫面）。
   - 依序修正實際掃出的問題：
     - **Spacing**：統一 4px 格線（消除 `3px/5px/6px/7px/9px/10px/220px/260px` 等零散數值，統一控制項與列高）。
     - **Color**：安靜的 VS Code 中性色階層 + hairline 邊框（消除寫死的暗色 hex 如 `#13161c`、`#5a2325`、`#283548`、`#333942`），單一重點色用於主按鈕／選中態，語意色收斂於調色盤內。
     - **Type & Copy**：移除 `.pane h3` 的 `text-transform: uppercase; letter-spacing: 0.06em` 改為 sentence case；所有座標、尺寸、FPS、頻寬數值全面套用 `font-variant-numeric: tabular-nums` + monospace；統一簡潔文案與拼字、無尾隨句點與驚嘆號。
     - **Details & Motion**：統一巢狀圓角（取代 `999px` 狀態 pill 改為安靜的 mono 狀態列 + 單一 live 狀態圓點 signature）、統一按鍵 keycap 樣式、補上鍵盤 `:focus-visible` 外框、單一 `cubic-bezier(0.22, 1, 0.36, 1)` 微互動過渡（僅針對 color/background/border/opacity/transform）。

**驗收標準**：
- `extension/src/` 不再存在大段內嵌 `<script>` 原始 JS 字串。
- 所有 webview 前端程式碼通過 `tsc`、`eslint`、`prettier`。
- 通過 `unslop` Checklist 檢查，且 Editor、Viewer、Import Panel 既有測試與建置零回歸。

---

### Milestone 5：Python Core / Backends / Authoring 去重與巨型模組拆解

**目標**：收斂新世代 Python 模組內的重複邏輯與過大函式，消除隱藏全域狀態與執行期 `assert`。

**工作清單**：
1. **Authoring 模組解耦與拆解**
   - 從 `authoring/cli.py` 抽出 `authoring/catalog.py`（承載 `default_assets_root`、`spec_dir`、`spec_text`、`list_assets`、`find_asset`、`resolve_asset_dir`），切斷 `mcp_server.py → cli.py` 反向依賴，並補齊 CLI 與 MCP 工具參數對齊（`unit`/`tags`/`dynamic`/`mass`）。
   - 統一常數單一真相源：`COLLISIONS`、`FRONTS`、`PLACEMENTS`、`VIEWS`、`DEFAULT_RGB`、`QUANTISE_GRID` 不再跨檔重寫。
   - 重構 `importer.py`：引入 `@dataclass ImportOptions` 簡化 `import_asset()`（20 參數 → 結構化選項），拆分為驗證／轉換／複製伴隨檔／匯出／組 manifest 子步驟，並與 `upgrade()` 共用伴隨檔複製函式。
   - 重構 `export.py:write_mjcf()` 改用 `xml.etree.ElementTree`；拆分 `preview.py:draw()` 並為 `_MODEL_CACHE` 加上 mtime 檢查與容量上限；拆解 `cli.py:cmd_asset()` 與 `build_parser()`；修正 `packs.py:70` 遮蔽函式名的 `preset` 參數。
2. **Backends 一致化與去重**
   - 讓 `MockBackend` 複用 `SceneBackedSimBackend`（或共用 mixin）並定義模組級 `MOCK_CAPABILITIES`，移除 `authoring/backends.py:23-25` 的特例分支。
   - 在 `backends/base.py` 統一抽出 `_resolve_view_pose()`、共用基本幾何縮放 helper、共同 `_apply_held_commands` 骨架；將四元數運算收斂回 `kinematics.py`。
   - 移除 `backends/base.py:171-181` 對 `protocol.MODEL_SUFFIXES` 的 monkey-patch，改為 `protocol.load_robot(..., model_suffixes=...)`。
   - 拆解 `genesis/backend.py:_build_scene()`（111L）與 `mujoco/backend.py:_build_scene()`（91L）；以 `_require_server()` / `_require_model()` 取代 16 處 `assert`；預建 MuJoCo robot body ID 索引；在 `core/asset_cache.py` 抽出共用 `_convert_usd_to_mjcf()`。
3. **Core 伺服器拆解與狀態衛生**
   - 從 `core/server.py` 抽出 `core/view_manager.py`（承載 `_OpenHttpView` 與視角生命週期管理）及 `@dataclass ServerConfig`（取代 `__init__` 13 參數）；將 `_handle()`（97L）改為 command dispatch table；將 `FrameStreamServer.Handler` 移出 `__init__` 成為頂層類別。
   - 抽出共用的 `core/ros_msgs.py` 供 `core/ros_bridge.py` 與 `sensors.py` 共用，並以決定性雜湊取代 `ros_bridge.py:147` 的 `hash(key)`；將熱迴圈內的 ROS message import 移至實例／模組初始化階段。
   - 移除全域 `ros_io.CALLS = [0]`，改為 `RosIO` 實例方法傳入 `InstanceActuators` 與 `CoreRosBridge`。
   - 消除 `coordination.py:LockstepGate.blockers()` 的隱藏狀態突變（明確回傳 shortfalls 由呼叫端更新）。

**驗收標準**：
- `python -m unittest discover -s tests -p 'test_*.py'`、`ruff check`、`ruff format --check`、`pyright` 全綠。
- 確認 `world/fw_world/backends/` 與 `world/fw_world/authoring/` 零 runtime `assert`、零 monkey-patch、零 stdout `print()`（CLI 輸出函式除外）。

---

### Milestone 6：Python 舊 Isaac 模組現代化、雙軌收斂與全面型別／日誌統一

**目標**：弭平新舊兩代 Python 模組的品質斷層，將剩餘 10 個舊模組納入型別檢查與統一風格規範，並收斂雙軌控制平面。

**工作清單**：
1. **拆解舊 God 模組**
   - `main.py`（954L）：抽出 `usd_scene.py`（承載 `_build_usd_object` 及其 6 種形狀 builder、共用 transform/collision/rigid-body 設定、pose/remove/inspect）；將 `handle()`（88L）改為 dispatch table；於 `__init__` 初始化所有 metrics 屬性並以 `InstanceSensors.take_lidar_cost()` 取代外部突變；統一 `box` → `object` 內部命名與錯誤文案（保留既有外部命令相容）。
   - `views.py`（687L）：拆為 `views_math.py`（純 numpy，複用 `core/sensor_math.py:turbo_lut` 消除重複）與 `views_rtsp.py`；以清晰介面取代 `Views` 對 `self.world.*` 的多處深層存取，並用明確型別／例外取代 `frame_of()` 的 `tuple | str` 混合回傳。
   - `sensors.py`：拆分 76 行 `publish()` 與過長參數表（引入小 dataclass 承載感測器發佈上下文）。
   - `protocol.py`（605L）：按職責拆分為 `protocol.py`、`world_schema.py`、`robot_schema.py`（由 `protocol.py` re-export 維持既有呼叫點不變）。
2. **雙軌伺服器收斂**
   - 抽出共用的控制平面基類／協調元件給 `main.py:WorldServer` 與 `core/server.py:GenericWorldServer`（或評估將 Isaac 入口統一至 `GenericWorldServer` + `IsaacBackend`）。
   - 統一 `__main__.py` 與 `main.py` 共用 CLI 參數解析器；對齊 `core/server.py` 遺漏的 `participants.prune/recheck` 與 `sent`/`received` 接線。
3. **全面型別化、日誌系統與測試衛生**
   - 為最後 10 個舊模組（`main.py`、`views.py`、`sensors.py`、`rayscene.py`、`ros_io.py`、`instances.py`、`actuators.py`、`perception.py`、`raykernels.py`、`viewkernels.py`）加上 `from __future__ import annotations` 與完整型別標註，將整個 `world/fw_world` 納入 [pyproject.toml](../../pyproject.toml#L58-L74) 的 `[tool.pyright] include`；定義 `RosIOProtocol` 取代 `self.ros: Any`。
   - 導入 Python 標準 `logging`（搭配自訂 `ControlBroadcastHandler`），統一取代散落的 `print()` 與 `traceback.print_exc()`。
   - 清理 `tests/` 內 18 支測試檔的 `sys.path.insert` hack（改透過 editable install / `PYTHONPATH` 執行）。

**驗收標準**：
- `pyproject.toml` `[tool.pyright]` 覆蓋整個 `world/fw_world`（100% 檔案納入）且零錯誤。
- 全專案無未解耦的 500+ 行 God class；`scripts/check.sh` 全綠，且實機 Isaac / MuJoCo / Genesis 煙霧測試零回歸。

---

## 3. 里程碑總覽表

| Milestone | 核心主題 | 影響範圍 | 預估風險 | 主要量化指標 |
|---|---|---|---|---|
| **M1** | 快贏清理、防禦性衛生與檢查閘門 | 全專案（小幅點狀修正） | 極低 | `as unknown as` → 0；`(e as Error).message` → 0；`ruff format` 覆蓋 100% |
| **M2** | TS 分層解耦與共用基礎設施去重 | `extension/src/{shared,runtime,commands,assets,views}` | 低 | `shared/` 0 環狀依賴；4→1 `spawn` wrapper；全面統一 `ui.*` |
| **M3** | TS 巨型模組拆分與目錄正規化 | `extension/src/{world*,commands,editor,viewer,views}` | 中低 | 消除 CC > 30 巨函式；單檔 ≤ 350L；解決命名碰撞 |
| **M4** | Webview 前端工程化與 `unslop` 打磨 | `extension/src/{editor,webview}`, `esbuild.mjs` | 中 | ~1,400 行內嵌 JS 轉 TS + 雙向強型別協定；移除 `toString()` 注入；通過 `unslop` 9-pass 視覺打磨 |
| **M5** | Python Core/Backends/Authoring 去重拆解 | `world/fw_world/{core,backends,authoring}` | 中低 | 0 runtime `assert`；0 monkey-patch；0 全域 `CALLS`；`import_asset` 參數物件化 |
| **M6** | Python 舊 Isaac 模組現代化與雙軌收斂 | `world/fw_world/*.py`, `pyproject.toml`, `tests/` | 中 | `pyright` 覆蓋 100% `fw_world`；統一 `logging`；拆分 `main.py`/`views.py`/`protocol.py` |
