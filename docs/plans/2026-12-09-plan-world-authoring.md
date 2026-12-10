# 場景生成工具鏈：讓能力不強的模型和人類也能做出場景

## 背景

Opus 做出了 street_world 和 room_world，但套件本身只提供格式和驗證，其餘都是它在套件外自己寫腳本完成的：

- 取得素材，並把 GLB 轉成 USD（處理軸向、單位、貼底、置中、烘焙顏色）。
- 判斷每個模型的比例和正面朝向。
- 計算座標、預覽、驗證。驗證還得自己用 esbuild 打包 TS 才能呼叫。

最花時間的兩件事：

- 摸清楚各 backend 的限制。Isaac 不能直接載入 GLB；MuJoCo 會丟掉顏色，也不處理軸向。
- 判斷模型的正面朝向。

目標是把這些能力做進套件，讓人和 LLM 用同一套實作：

- 人：VS Code 的匯入對話框和 World Editor。
- LLM：`fw-sim` CLI 和 MCP。

範圍是全部五個階段，工具形式是 Python CLI 加上 MCP。

## 架構

- **幾何處理只有一份，用 Python 寫。** 放在 `world/fw_world/authoring/`。
  - 依賴：trimesh、usd-core、pillow、matplotlib、scipy、mcp、mujoco。
  - 安裝方式：pyproject 的 `authoring` extra，或 console script `fw-sim`。
  - 擴充套件另外管理一個獨立的 venv（`EnvKind = "authoring"`，需求寫在 `world/requirements/authoring.txt`）。
- **world.yaml 的解讀以 TypeScript 為準。**
  - `layout:` 的展開（`src/world/layout.ts`）、lint（`src/world/lint.ts`）和整體檢查（`src/world/check.ts`）都寫在 TS，因為編輯器和 Problems 面板要即時顯示。
  - esbuild 把 `src/cli/worldc.ts` 打包成 `worldc.cjs`，Python 透過 node 呼叫它（`FW_SIM_NODE`），所以 Python 端不需要再寫一份 YAML 解析。
- **擴充套件呼叫 Python。**
  - 透過 `src/authoring/cli_bridge.ts`，用 authoring venv 執行 `python -m fw_world.authoring --json …`，跑的就是 LLM 用的同一個 CLI。
  - 沒有 node 時，改用 VS Code 本身的執行檔，並設定 `ELECTRON_RUN_AS_NODE=1`。
- **正面一律統一成 -Y。**
  - 匯入時直接旋轉幾何，讓模型的正面朝 -Y（yaw 0 時）；`front` 欄位只是紀錄。
  - 原檔留在 `src/`，`reimport` 可以重做所有產物。

## 各階段內容與現況

### 階段 1：匯入標準化、asset.yaml v2、檢查與繪圖、規格文件、MCP（完成）

- `asset inspect`：回報模型的原始尺寸、上方軸向和單位（取自檔案，或用猜的）、換算成公尺的尺寸，並畫出四個側面加俯視圖。可以用 `--up` 和 `--unit` 覆寫判斷。
- `asset import`：
  - 用 `--scale-to height=2.1` 或 `--scale` 設定大小，用 `--front` 指定正面朝向。
  - 同時寫出 Isaac 用的 `model.usdc`（Z 軸朝上、單位公尺、每種顏色一個材質）、`model.glb`、MJCF，以及縮圖和四面圖。
- 其他素材指令：`asset reimport`、`asset views`、`asset list`。
- 世界指令：
  - `world check`：檢查 schema、layout、素材和檔案是否存在、機器人，以及 lint（重疊、穿牆、出生點被擋、浮空、下沉、z-fighting）。
  - `world render`：不需要模擬器就能畫出俯視、等角、正面或側面圖，有問題的物件用紅框標出。
  - `world set`：寫入單一項目並保留註解。
  - `world new`：從範本建立新世界。
- `spec`：`conventions`、`world`、`asset`、`layout`、`backends`、`guide`。
- MCP 提供和 CLI 相同的工具，圖片以 image content 回傳。
- asset.yaml v2 的格式定義在 `spec/asset.schema.json`；v1 照樣可以讀；TS 和 Python 共用 `tests/fixtures/assets` 這組測試檔。

### 階段 2：同一份素材給所有 backend、載入測試（完成；Isaac 的部分還沒實測）

- `model:` 改成依 backend 分別指定的 map，`compileWorldIR` 會依目前的 backend 選用對應的檔案。
- MuJoCo 匯出：
  - 每種顏色一個視覺 geom，最多 16 色。
  - 碰撞形狀可選 box、凸包或 CoACD。
- MuJoCo 直接讀 GLB 時（`prepare_mujoco_asset`），也會轉成 Z 軸朝上並保留顏色。
- Isaac：
  - 啟用 `omni.kit.asset_converter`，並設定 `use_meter_as_world_unit`。
  - 參照 Y 軸朝上的 stage 時補一個 X 軸 90° 旋轉，並依 metersPerUnit 縮放。
  - **還沒有在 Isaac 上實測。**
- `BackendCapabilities` 新增素材相關欄位，`spec/backends.md` 由這些欄位產生。
- `world test`：在 MuJoCo、Genesis 或 mock 上載入世界並跑 N 步，回報掉落、飛走或爆開的物件。
  - 加上 `--docker` 時會開一個用完即丟的容器，不連網路，也不影響正在跑的世界。
  - MuJoCo 在本機跑過、確認正常；Genesis 和 `--docker` 還沒實測。

### 階段 3：`layout:` 和自動高度（完成）

- `position` 只寫 `[x, y]` 時，z 會依素材的 placement 自動計算。
  - 一般物件放在地面上，z = 0。
  - 地面類物件依 layer 疊在地面上方幾公釐。
- 寫 `on: <object>` 會把物件放到另一個物件的頂面上，高度取那個物件的 `surface_height`。
- `layout:` 有四種：`road`、`along`、`grid`、`room`（含門與門楣）。說明見 `spec/layout.md`。
- 用一筆 `room:` 展開出來的牆，和 room_world 手寫的牆完全相同。

### 階段 4：素材來源（完成；官方素材庫 repo 還沒做）

- `asset import-pack --preset kenney-furniture|kenney-city-roads|kenney-city-suburban|kenney-nature`：
  - 由使用者自己下載 zip，因為 Kenney 會擋 curl。
  - preset 用檔名規則決定比例、分類、placement、layer、碰撞形狀和 surface_height。
- Poly Haven：用 `asset search` 搜尋、`asset fetch polyhaven:<id>` 下載。這兩個指令都已在線上實際測試過。
- `asset upgrade`：把 v1 素材庫重建成 v2，可以搭配 preset 使用。
- 官方的 CC0 素材庫 repo（`fw-sim-assets`，附 catalog.json）**還沒建立**；目前的範本直接附帶自己用到的素材庫。

### 階段 5：VS Code 介面、編輯器工具、範本（完成）

- 匯入對話框：
  - 先顯示模型的四個面，讓使用者點選正面所在的那一格。
  - 填真實尺寸（高度、寬度、深度或最大邊）或倍率時，會即時顯示匯入後的尺寸。
  - 也可以設定 placement、碰撞形狀、分類，以及這是不是能放東西的家具。
  - 如果模型看起來是躺著的，可以換上方軸向重畫。
  - URDF、MJCF 檔，或還沒裝 authoring 環境時，改走原本的匯入流程。
- 新指令：
  - Check World：存檔時也會自動跑，結果送到 Problems 面板，定位到出問題的物件那一行。
  - Draw World as a Picture、Load-Test World。
  - Import an Asset Kit、Upgrade Asset Library、Get a Model from Poly Haven。
  - Set Up the fw-sim MCP Server：寫出 `.mcp.json`。
- Create World：可以選空白，或 room、street、warehouse 範本。範本會連同它的素材庫一起複製。
- World Editor：
  - 畫出 layout 展開後的物件（路面在最下層），並標示有問題的物件。
  - 在素材的正面（-Y 邊）畫一條粗線。
  - 自動高度的物件顯示在算出來的高度上；存檔時仍寫回 `[x, y]`，`on:` 也會保留。
  - 只重寫有改動的物件，其他物件的註解和格式不動。修正了一個 bug：以前編輯器會把內部用的 `autoZ` 寫進檔案。
  - Snap to wall：讓物件背貼最近的牆，正面朝向房間內。
  - Shift+點選多個物件後，可以 Align X/Y 或 Space evenly。
  - Repeat in a row：把一個物件改寫成 `layout: along:` 的一整排。
  - 從素材庫拖進來的素材，預設使用 `[x, y]`，高度自動計算。

## 驗證

- `npm run check` 全部通過，包含型別檢查、eslint、prettier，以及 74 個單元測試。測試涵蓋：
  - layout、lint、範本：三個範本都能通過檢查，沒有警告。
  - 編輯器工具：snap、align、array，以及寫回 `[x, y]`。
- `tests/test_authoring.py` 的 22 個測試全部通過：
  - 匯入的正規化、v1 和 v2 的讀取、MJCF 能編譯、CLI 的 check 和 render。
- 手動驗證：
  - room 和 street 範本可以在 MuJoCo 載入並跑步，畫出來的圖顏色、方向和高度都正確。
  - 自動算出的高度和 Opus 手算的一致：電視 0.651 m、螢幕 0.807 m。

## 還沒做或還沒實測

- Isaac：載入 v2 的 USD、GLB 的軸向修正、asset_converter。
- Genesis 的 `world test`，以及 `--docker` 的載入測試。
- 官方素材庫 repo 和「從線上素材庫安裝」的入口。
- 正面朝向目前還是靠人或模型看四面圖判斷，沒有自動猜測。
- 烘焙成面顏色會失去貼圖細節；原檔留在 `src/`，之後可以加一個保留貼圖的匯出選項。
