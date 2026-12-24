# fw_sim 改進計畫（修訂版 v3）

> **本版已依最新討論與深度調研更新**：
> 1. **編輯體驗**：在模擬運行時新增／修改／移除物件或機器人，改為**自動暫停世界並顯示 Warning 提示**（不再硬擋要使用者手動去按 Pause）。
> 2. **多引擎分層調研與路線定案**：完成開源與商業多引擎架構深度調研（Omniverse、Newton、Genesis、RoboVerse/MetaSim、Gazebo ECS、Drake、CoppeliaSim、Unity+MuJoCo、Vortex Studio），從 Day 1 訂清楚 **Scene → Physics（動力學/粒子）→ SceneState → Renderer（渲染）** 的切分邊界；短期低複雜度（先做 **Genesis → MuJoCo** 輕鬆切換），中長期可無痛長出「跨引擎混搭渲染與動力學」及「多物理粒子」。
> 3. **簡化轉檔與碰撞體管線**：放棄原先過度設計的 5 套件自建編譯器，改採**「保留原始格式 + 善用引擎內建能力（Genesis 內建 CoACD、Isaac 內建 Asset Converter/PhysX 分解）+ 僅對 MuJoCo 補單一現成工具（`obj2mjcf` / `usd2mjcf`）」**的極簡務實方案。
> 4. **PolyLayout**：不含原始照片/影片前處理（SfM），僅保留遠期架構預留，暫不實作。

---

## 0. 現況盤點與目標分層

### 現況痛點摘要

| 領域 | 現況檔案 | 核心痛點 |
|---|---|---|
| **程式碼品質與風格** | [world_file.ts](../../extension/src/world_file.ts)、[robot_yaml.ts](../../extension/src/robot_yaml.ts)、[extension.ts](../../extension/src/extension.ts)、[main.py](../../world/fw_world/main.py)、[protocol.py](../../world/fw_world/protocol.py) | 驗證工具（`num`/`isNumber`、`show`、`NAME_RULE`）與錯誤型別（`RootProblem` 放在 [docker.ts](../../extension/src/docker.ts#L36)）散落重複；四個 TreeView 樣板重複；[robots.ts](../../extension/src/robots.ts#L147-L180) 混雜 boxes 同步；[extension.ts](../../extension/src/extension.ts)（307 行）與 [main.py](../../world/fw_world/main.py)（756 行）職責過重；缺少 ESLint/Prettier/Ruff。 |
| **模擬器耦合** | [world_controller.ts](../../extension/src/world_controller.ts)、[docker.ts](../../extension/src/docker.ts)、[settings.ts](../../extension/src/settings.ts)、[main.py](../../world/fw_world/main.py) | `WorldController` 綁死 Docker 與 Isaac；後端未把協議核心與引擎 API 分離；更未將「物理求解（Physics）」與「視覺渲染（Render）」切開。 |
| **世界編輯與物件庫** | [world_file.ts](../../extension/src/world_file.ts#L21)、[main.py](../../world/fw_world/main.py#L549-L579) | `world.yaml` 的 `objects:` 僅支援無旋轉靜態方塊；無物件庫管理與視覺化編輯介面；編輯時遇到模擬執行中會報錯中斷流程。 |

---

## 專題調研 A：多引擎分層架構（渲染 × 動力學 × 粒子）業界怎麼做？

> 為了不從零盲目試錯，我們調研了**開源與商業**共 6 個主流解耦架構，重點看它們如何切開 **渲染（Rendering）**、**剛體動力學（Rigid-Body Dynamics）** 與 **粒子／軟體物理（Particle / Soft-Body Physics）**。

### 1. 現有框架與商業套件深度比較

| 專案／產品（類型） | 切分機制與核心資料層 | 能否混搭「渲染 vs 動力學」？ | 能否混搭「剛體 vs 粒子/軟體」？ | 對 `fw_sim` 的關鍵借鏡 |
|---|---|---|---|---|
| **NVIDIA Omniverse**<br>*(商業生態：OpenUSD + Fabric + Hydra)* | **OpenUSD**（單一真相場景檔，含 `UsdPhysics` / DeepMind `MjcPhysics`）→ **Fabric**（高速狀態記憶體表）→ **Hydra**（可插拔 Render Delegates：RTX、Path Tracing、3DGS NuRec、Blender Cycles、Unreal） | **可以（工業標竿）**：Hydra 讓渲染層完全獨立於物理求解器，只需消費 Fabric 狀態表。 | 透過 USD Physics schema 切換整體物理後端（PhysX 或 **Newton**），不跨兩個獨立引擎做粒子雙向耦合。 | 驗證了「**狀態匯流排（State Bus）**」是切開物理與渲染的唯一標準解。 |
| **Newton Physics Engine**<br>*(開源 / Linux Foundation：NVIDIA + DeepMind + Disney)* | `OpenUSD` → `Newton Model / State / Control` → `Collision Pipeline` → **可插拔 Solvers（MuJoCo-Warp、Implicit MPM、VBD、XPBD、Kamino）** → 獨立 Renderer（Isaac Sim / Viser / OpenGL） | **可以**：Newton 本身不做擬真渲染，透過 `isaacsim.physics.newton` 或 USD 把狀態交給外部渲染器。 | **原生強項**：在同一份 NVIDIA Warp GPU `State` 上混用 **MuJoCo-Warp（剛體）+ Implicit MPM（顆粒/沙/土/軟體）+ VBD（布料）**。 | **未來最值得直接接入的物理底座**！想讓 MuJoCo 剛體跟 MPM 粒子互動，走 Newton（而非跨程序橋接）才是正道。 |
| **Genesis**<br>*(開源：Python-native 多物理平台)* | **"One Scene, One State"**：內部拆為 `RigidSolver`、`MPMSolver`、`SPHSolver`、`FEMSolver`、`PBDSolver` + 可抽換 **`Coupler`（Legacy / SAP / IPC）**；渲染層獨立（`Nyx` 光追、`Luisa`、`Pyrender`、`Madrona`）。 | **可以**：物理運算在 GPU 內核完成，渲染器只在需要畫面時讀取狀態，且內建多種可選渲染器。 | **原生強項**：透過統一 `Coupler` 在每個 sub-step 零拷貝交換剛體與 MPM/SPH/FEM 粒子動量與接觸力。 | 短期若需要粒子/軟體模擬，直接用 Genesis 內建多物理求解器即可；同時可借鏡其 `Solver` 與 `Renderer` 分離寫法。 |
| **RoboVerse / MetaSim**<br>*(開源：跨模擬器學習抽象層)* | 統一 `ScenarioCfg` + `BaseSimHandler`（包裝 Isaac、Genesis、MuJoCo、SAPIEN、PyBullet、Blender）+ **`HybridSimHandler`**。 | **可以（最務實範本！）**：`HybridSimHandler` 讓 **MuJoCo 跑 `step()`**，把標準化 `SimState`（root pose + dof pos + link poses）同步給 **Isaac Sim（關閉物理）只跑 `render()`**！ | 僅支援切換整體引擎，不做跨兩個獨立引擎的雙向粒子耦合。 | **最適合 `fw_sim` 中期採用的跨引擎混搭模式**！結構極簡（Python Handler + 標準 `SimState`），甚至可直接參考其 `SimState` 欄位定義。 |
| **Gazebo (`gz-sim`) & MIT Drake**<br>*(開源機器人系統架構)* | `gz-sim` 用 **ECS**（`EntityComponentManager`）切開 `gz-physics`（DART/Bullet）與 `gz-rendering`（Ogre2/OptiX）；Drake 用 **`SceneGraph`** 切開 `MultibodyPlant` 與 `RenderEngine`（含 `RenderEngineGltfClient` 遠端叫 Blender 渲染）。 | **可以**：兩者都將渲染器視為只讀 `SceneGraph` / `ECM` 的外掛系統。 | 以單一物理引擎內建能力為主（Drake 有 hydroelastic 軟接觸）。 | 再次印證：**渲染層只需一個唯讀的 `SceneState`（poses + 可選粒子/網格頂點）即可任意抽換**。 |
| **CoppeliaSim / Unity+MuJoCo Plugin / CM Labs Vortex / Simscape+Unreal**<br>*(商業／遊戲引擎生態)* | **主殼當編輯器與渲染器，物理引擎當外掛**：例如 DeepMind 官方 **MuJoCo Unity Plugin** 關閉 Unity PhysX，每幀跑 MuJoCo `mj_step` 再把 Transform 寫回 Unity 渲染；CoppeliaSim 熱抽換 Bullet/ODE/Vortex/Newton/MuJoCo 插件；Vortex 透過 Dataflow 分離重工業剛體/纜繩/土壤與視覺。 | **可以（成熟商業模式）**：遊戲/視覺引擎只做編輯與光影渲染，專業物理引擎只算數學。 | Vortex 在自己引擎內做剛體+土壤粒子耦合，再對外串流視覺狀態。 | 證明商業軟體也遵循同一鐵律：**渲染可以跨產品混搭，緊耦合粒子/剛體物理必須在同一個記憶體空間內解**。 |

### 2. 關鍵結論：我們從一開始該怎麼切？（避免走冤枉路）

從上述 6 個系統歸納出兩條**物理與工程鐵律**：

1. **「渲染層（Render）」與「物理層（Physics）」非常適合跨引擎抽換**（單向資料流）：
   - 渲染器不需要回傳力給物理引擎，它只需要吃一份標準化的 **`SceneState`**（`body_poses`、`joint_positions`、以及選配的 `particle_positions` / `deformable_vertices`）就能出圖。
   - 因此 **「MuJoCo 算動力學 + Isaac Sim 或 Genesis 做渲染」** 在工程上完全可行、穩定且好維護（即 MetaSim `HybridSimHandler` / Unity-MuJoCo 模式）。
2. **「剛體動力學」與「粒子/軟體物理」的雙向互動，不要跨兩個獨立引擎硬接**：
   - 剛體推擠沙土/流體/布料需要在每個 physics sub-step（毫秒以下）做雙向動量與接觸力迭代，跨程序（如 MuJoCo C++ ↔ Genesis GPU）同步會遇到數值發散與大量 CPU-GPU 拷貝瓶頸。
   - 正確解法是**交給內建多物理 Coupler 的引擎處理**：需要粒子/軟體互動時，Physics 層直接選 **Genesis（Rigid+MPM/SPH/FEM）**、**Isaac（PhysX Particle/Deformable）**，或未來接入 **Newton（MuJoCo-Warp + Implicit MPM）**；渲染層依然可以獨立抽換！

### 3. `fw_sim` 的三層抽象路線（短期低複雜度、長期零重構擴充）

從 Phase 2 第一天起，後端就按這 **三個清楚介面** 設計，而不寫死成一整塊黑盒：

```mermaid
flowchart LR
  IR["WorldIR\n(統一場景描述)"] --> PE["PhysicsEngine\n(step / reset / actuators /\nnon-visual sensors / export_state)"]
  PE -->|"SceneState 快照\n(poses, joints, optional particles)"| RE["RenderEngine\n(apply_state / render_camera /\nrender_view / raycast_lidar)"]
  PE --> ROS["fw_world.core\n(ROS2 / Lockstep / Control / Stream)"]
  RE --> ROS
```

- **階段 A（短期・低複雜度・Phase 2 立即落地）— 同引擎一體模式（Unified Mode）**：
  - `IsaacBackend`、`GenesisBackend`、`MuJoCoBackend` 各自同時實作 `PhysicsEngine` 與 `RenderEngine` 兩個小介面。
  - 當物理與渲染選同一個引擎時（例如都選 Genesis），`export_state()` → `apply_state()` 直接走 **in-memory no-op（零拷貝）**，完全沒有額外複雜度與效能損耗！
- **階段 B（中期・跨引擎混搭渲染與動力學）— 混合模式（Hybrid Mode，參考 MetaSim）**：
  - 只需要寫一個輕量 **`HybridBackend(physics=MuJoCoPhysics, renderer=IsaacRenderer | GenesisRenderer)`**：
    - `world.yaml` 或設定寫 `physics: mujoco`, `renderer: isaac`（或 `genesis`）。
    - 推進流程：`physics.step(dt)` → 僅在相機或觀眾視角需要 render 時才呼叫 `state = physics.export_state()` → `renderer.apply_state(state)` → `renderer.render()`！
  - 因為 Phase 2 第一天就把 `PhysicsEngine` 和 `RenderEngine` 介面切開了，**上層 `WorldServer`、ROS 協議、Extension 前端完全不用改一行**！
- **階段 C（遠期・多物理粒子 / Newton）**：
  - `SceneState` 預留選配 `particles: dict[str, ndarray]`（點雲座標/半徑）與 `deformables: dict[str, ndarray]`（頂點座標）。
  - 物理端可直接使用 **Genesis 內建 MPM/SPH/FEM** 或未來新增 **`NewtonBackend`**（直接獲得 MuJoCo-Warp 剛體 + Implicit MPM 粒子），渲染端若選 Isaac/Genesis 也能透過 `particles` 欄位同步呈現！

---

## 專題調研 B：第三方轉檔與碰撞體生成 — 極簡最佳解法評估

> 回應疑慮：先前提出「自建 5 套件編譯器（`trimesh` + `coacd` + `obj2mjcf` + `urdf2mjcf` + `usd-core`）」確實**過度複雜且維護成本高**。重新盤點各引擎 2025–2026 原生能力與官方工具後，我們整理出大幅簡化的方案比較：

### 三種方案比較

| 方案 | 核心架構 | 額外維護的工具數 | 優缺點評估 |
|---|---|---|---|
| **舊方案（放棄）**：自建多格式預編譯器 | 自己串 `trimesh` + `coacd` + `obj2mjcf` + `urdf2mjcf` + `usd-core` 同時輸出 3 種格式 | **5+ 套件**（高複雜度） | 自己寫 USD/URDF/MJCF 轉換膠水極易踩材質、軸向、慣性矩坑，完全不划算。 |
| **OpenUSD 中心方案**：以 `.usd` 當唯一標準 | 搭配 Newton 官方 **`urdf-usd-converter`** / **`mujoco-usd-converter`** + Lightwheel **`usd2mjcf`** | **2–3 個官方 CLI** | 適合深度綁定 Isaac/Newton/MuJoCo 的團隊；但網路上 90% 的現成 3D 道具是 `.glb`/`.obj`，且 Genesis 原生最順的是 `.obj`/`.glb`/`.urdf` 而非 `.usd`。 |
| **✅ 推薦方案（極簡務實）：保留原始格式 + 善用引擎原生能力 + 單一補位 CLI** | 資產庫直接存原始模型（靜態道具用 **`.glb`/`.obj`**，機器人用 **`.urdf`/`.xml`**，現成 Isaac 資產直接存 **`.usd`**），各後端優先使用**引擎內建轉換與凸分解**，只在引擎缺乏原生支援時呼叫**單一現成 CLI** 並快取結果！ | **平常 0 自寫轉檔碼；僅補 1–2 個現成一鍵 CLI（`obj2mjcf` / `usd2mjcf`）** | **複雜度驟降 ~80%！** 不必自己寫 `usd-core` 或手接 `coacd` 程式碼。 |

### 推薦極簡方案在三個引擎的實際運作方式

| 資產來源格式 | **Isaac Sim 後端** | **Genesis 後端** | **MuJoCo 後端** |
|---|---|---|---|
| **`.obj` / `.glb`（最常見 3D 道具）** | 直接用 Isaac **內建 `omni.kit.asset_converter`** 轉 USD + PhysX **內建 `MeshCollisionAPI("convexDecomposition")`**（快取至 `.cache/isaac/`） | **零轉檔！** 直接呼叫 `gs.morphs.Mesh(file=..., convexify=True, decimate=True)`（**Genesis 內部原生整合 CoACD 與自動快取！**） | 呼叫單一現成 CLI **`obj2mjcf --decompose`**（內部已包好 `trimesh + CoACD`，輸出快取至 `.cache/mujoco/`；`.glb` 僅需一行 `trimesh.load().export(".obj")` 餵給它） |
| **`.usd`（SimReady / Isaac 資產庫）** | **原生零轉檔** | 透過 `usd2mjcf`（Lightwheel AI）轉出 MJCF/mesh 快取後由 Genesis 載入 | 透過單一現成 CLI **`usd2mjcf`**（內建材質拆解與凸分解）轉出 MJCF 並快取 |
| **`.urdf`（機器人 / 關節物件）** | 既有 `URDFImporter`（原生） | **原生 `gs.morphs.URDF`** | MuJoCo 原生 URDF loader 或現成 **`urdf2mjcf`** |
| **`.xml` / MJCF** | Newton 官方 **`mujoco-usd-converter`** | **原生 `gs.morphs.MJCF`** | **原生零轉檔** |

> [!TIP]
> **何時才需要手動鎖定碰撞體？**
> 95% 的環境靜態道具（桌椅、貨架、牆壁）交給上述各引擎原生／一鍵工具即可。若未來有少數關鍵抓取物體（如杯子、夾爪）需要**跨三個引擎 100% 完全一致的凸包碰撞體**，`asset.yaml` 只需支援可選欄位 `collision: ./colliders/*.obj`，三個引擎就會跳過各自自動分解、改吃同一組預產出碰撞檔。

---

## Phase 1：程式碼品質改進與 Coding Style 統一

> **目標**：建立單一真相來源的共用模組、消除重複與反向依賴、拆分巨型檔案、導入自動化風格檢查，且**完全不改變既有對外行為**。

### Step 1.1 自動化風格與靜態檢查工具鏈
1. 根目錄新增 `.editorconfig`（TS/JSON/YAML 2 格、Python 4 格、LF、檔尾換行）。
2. TypeScript（`extension/`）：
   - 新增 `extension/eslint.config.mjs`（`@typescript-eslint`、import 排序、禁止未使用參數與隱式 `any`）與 `extension/.prettierrc`（雙引號、分號、行寬 120）。
   - 強化 [extension/tsconfig.json](../../extension/tsconfig.json)（`noUnusedParameters`、`noImplicitReturns`、`noFallthroughCasesInSwitch`）。
   - 在 [extension/package.json](../../extension/package.json) 新增 `lint`、`format:check`、`check`。
3. Python（`world/`、`tests/`）：
   - 根目錄新增 `pyproject.toml`，配置 `ruff`（lint + format，規則 `E, F, I, W, B, UP, SIM`，行寬 120，清除如 [main.py](../../world/fw_world/main.py#L657) 的 `E731`）與 `pyright`（針對純 Python 模組）。
4. 新增統一檢查腳本 `scripts/check.sh`。

### Step 1.2 TypeScript 端共用層收斂（`extension/src/shared/`）
1. **`shared/constants.ts`**：收攏散落在 [world_file.ts](../../extension/src/world_file.ts#L11-L18)、[robot_yaml.ts](../../extension/src/robot_yaml.ts#L9-L21)、[extension.ts](../../extension/src/extension.ts#L214) 的重複常數，並持續對齊 [contract.yaml](../../tests/fixtures/contract.yaml)。
2. **`shared/validation.ts`**：合併 `num`/`isNumber` → `isFiniteNumber`、合併重複的 `show` → `formatValue`，集中 `parseVec3`、`isPlainObject`、`validateNameMap`。
3. **`shared/errors.ts`**：集中 `FwSimError`、`RootProblem`（從 [docker.ts](../../extension/src/docker.ts#L36) 移出解除反向依賴）、`WorldProblem`、`WorldError`、`RobotError`。
4. **`shared/types.ts`**：統一 `Vec3`、`WorldObject`、`WorldRobot`、`WorldView`，讓 `world_file.ts` 與 `world_client.ts` 共用。
5. **`shared/format.ts`、`shared/paths.ts`、`shared/streams.ts`**：集中 `secs()`（原在 [world_view.ts](../../extension/src/views/world_view.ts#L27)）、`realPath()`/`expandHome()`、以及 `createLineSplitter()`（消除 [docker.ts](../../extension/src/docker.ts#L176-L181) `run()` 與 `follow()` 的重複實作）。

### Step 1.3 TypeScript 端模組職責拆分與「編輯自動暫停」
1. 新增 `views/base_tree.ts` 抽出共用 TreeItem / TreeDataProvider 樣板，簡化四個 View。
2. 拆分 [extension.ts](../../extension/src/extension.ts)（307 行）為：`ui/dialogs.ts`、`ui/status_bar.ts`、`world/world_watcher.ts`、`commands/{world,robot,view}_commands.ts`。
3. 將 [robots.ts](../../extension/src/robots.ts#L147-L180) 裡的 `objects` 同步拆成 `world/world_sync.ts`。
4. **實作「編輯自動暫停 + Warning」**：
   - 在新增／移除／重載機器人或編輯物件時，若世界正在執行（`running && !paused`），自動呼叫 `pause` 並彈出非阻斷 Warning（例如：*「世界已自動暫停以套用場景修改；確認完畢後請按 Resume 繼續模擬」*），直接完成套用而不打斷操作流程（若直接手動編輯 `world.yaml` 存檔，同樣可依設定選擇自動暫停並警告，或維持等待下次暫停）。

### Step 1.4 Python 端共用工具收斂與清理
1. 新增 `world/fw_world/common.py`：抽出 `WarnOnceMixin`（合併 [sensors.py](../../world/fw_world/sensors.py#L66) 與 [actuators.py](../../world/fw_world/actuators.py#L48)）、統一 `is_finite_number`/`parse_vec3`（消除 [protocol.py](../../world/fw_world/protocol.py#L135) 與 [protocol.py](../../world/fw_world/protocol.py#L180) 重複）。
2. 將 [views.py](../../world/fw_world/views.py#L57-L64) 的 `yaw_of`、`yaw_quat` 移入 [kinematics.py](../../world/fw_world/kinematics.py)。
3. 導入 `@dataclass`（如 `StepMetrics` 取代裸 dict `NO_COST`），補齊純 Python 模組型別標註，移除如 [instances.py](../../world/fw_world/instances.py#L107) 的 `__import__("pxr")`。

### Step 1.5 Phase 1 驗收標準
- 現有全部 TS 單元測試、Python 測試與 [check_contract.py](../../tests/check_contract.py) 100% 通過；`scripts/check.sh` 零錯誤。

---

## Phase 2：前後端剝離與可抽換後端（Isaac 重構 → Mock → Genesis → MuJoCo）

> **目標**：依「專題調研 A」的路線，從 Day 1 就把 **Control Protocol v2**、**Runtime Launcher**、**`PhysicsEngine`** 與 **`RenderEngine`** 切分乾淨；短期先做到一鍵切換後端（**Genesis 優先、再 MuJoCo**），中長期無痛支援跨引擎混搭（Hybrid Mode）。

### Step 2.1 前後端協議邊界（`WorldIR` + `Control Protocol v2` + 通用 Viewer 串流）
1. **標準化 `WorldIR`（`spec/world-ir.schema.json`）**：前端將 `world.yaml` 編譯為模擬器無關 JSON（路徑均已依目標 Runtime 映射完畢）。
2. **`Control Protocol v2` 與能力協商（Capabilities）**：
   - 後端於 `status` / `hello` 回報能力矩陣：`physics_backend`、`render_backend`、`lockstep`、`hot_edit_pose`、`hot_edit_topology`（`"in_place"` | `"rebuild_on_pause"` | `"restart_required"`）、`views_stream`、`model_formats`、`sensors`、`particles`。
   - 控制命令一般化：`upsert_object`、`update_object_pose`、`remove_object`、`reload_world`（供 Genesis / MuJoCo 在暫停時於程序內原地重建場景，**保持 ROS 節點與控制通道不中斷**）。
3. **跨引擎通用的 Viewer 串流（`StreamTransport`）**：
   - 前端 [viewer.ts](../../extension/src/viewer.ts) 依後端回報的能力切換 `RtspH264Transport`（Isaac 原有）或 `WsH264Transport` / `MjpegHttpTransport`（後端 `fw_world.core.frame_streamer` 把 Genesis/MuJoCo 的 numpy 畫面直接推送給同一個 `viewer_page.ts`）。

### Step 2.2 Extension 端抽象 `RuntimeProvider`（解耦 Docker / Local / Remote）
1. 定義 `SimulatorRuntime` 介面（`extension/src/runtime/types.ts`）：`checkPrerequisites()`、`prepare()`、`start()`、`stop()`、`inspectState()`、`followLogs()`、`endpoint()`、`mapHostPath()`。
2. 實作三種 Runtime：
   - **`DockerRuntime`**：從 [docker.ts](../../extension/src/docker.ts) 抽離，服務 Isaac Sim（含 shader cache / GPU boot crash retry preset）與選配的容器化 Genesis。
   - **`LocalProcessRuntime`**：直接以指定 Python venv / conda 啟動 `python -m fw_world --backend genesis|mujoco|mock`（免 Docker、啟動快、支援 Linux/macOS 本機開發）。
   - **`RemoteRuntime`**：連線遠端已啟動的 `fw_world` 伺服器（`host:port`），實現前後端跨機器分離。
3. 重構 [world_controller.ts](../../extension/src/world_controller.ts)：移除所有 Docker/Isaac 硬編碼；加入 `SessionRegistry` 解除單容器/單 port 鎖死。
4. 設定分層與切換 UI：
   - 頂層通用：`fwSim.backend`（`isaac` | `genesis` | `mujoco` | `mock` | `remote`）、`fwSim.rosDomainId`、`fwSim.rmw`、`fwSim.rtf`、`fwSim.robotsRoot`、`fwSim.assetsRoot`。
   - 各後端獨立區段：`fwSim.isaac.*`、`fwSim.genesis.*`、`fwSim.mujoco.*`、`fwSim.remote.*`（保留舊設定向後相容）。
   - 新增指令 `fw sim: Select Simulator Backend…` 並在 Status Bar / World View 顯示目前引擎。

### Step 2.3 Python 端分層（`fw_world.core` + `PhysicsEngine` / `RenderEngine`）
```text
world/fw_world/
├── __main__.py                     # CLI: --physics isaac|genesis|mujoco|mock [--renderer same|isaac|genesis|none]
├── core/                           # 100% 模擬器無關
│   ├── interfaces.py               # PhysicsEngine, RenderEngine, SceneState, BackendCapabilities
│   ├── server.py                   # 通用 WorldServer（主迴圈、lockstep、reset、mode、control）
│   ├── hybrid.py                   # (中期啟用) HybridWorld：橋接不同 PhysicsEngine + RenderEngine
│   ├── protocol.py / control.py / coordination.py / participants.py / ros_io.py / kinematics.py
│   ├── sensor_math.py              # 跨引擎共用感測器數學（GPS WGS84/雜訊、odom、depth colormap）
│   └── frame_streamer.py           # 跨引擎共用 numpy RGB/Depth -> H.264-WS / MJPEG 串流
└── backends/
    ├── isaac/                      # Step 2.3a：既有 Isaac 遷移並拆出 Physics + Render 介面
    ├── mock/                       # Step 2.3b：純 Python 無頭測試後端（毫秒啟動）
    ├── genesis/                    # Step 2.3c：Genesis 後端（優先新增）
    └── mujoco/                     # Step 2.3d：MuJoCo 後端（接續新增）
```

各子步驟：
1. **Step 2.3a：定義 `interfaces.py` 與遷移 `backends/isaac/`**：
   - `PhysicsEngine`：`startup(world_ir)`、`step(dt)`、`reset()`、`apply_actuators()`、`read_proprioception()`、`export_state() -> SceneState`、`update_pose()`、`reload_world(world_ir)`。
   - `RenderEngine`：`startup(world_ir)`、`apply_state(SceneState)`、`render_camera()`、`render_view()`、`cast_lidar()`（同引擎時直接共享內部場景物件、零拷貝）。
   - 抽出 `core/sensor_math.py` 確保三大引擎感測器語意一致；遷移既有 Isaac Sim 實作並保證零回歸。
2. **Step 2.3b：實作 `MockBackend`**：純 Python 運動學模擬，搭配 `LocalProcessRuntime` 建立免 GPU 的快速 E2E 測試套件。
3. **Step 2.3c：實作 `GenesisBackend`（優先新增）**：
   - 支援 `gs.init(backend=gs.cuda | gs.cpu | gs.metal)` 與離屏渲染（`RastRenderer` 預設，選配 `RayTracer` / `Nyx`）。
   - 場景與機器人：支援 `gs.morphs.Plane`、`Box`/`Cylinder`/`Sphere`、`Mesh(convexify=True, decimate=True)`、`URDF`、`MJCF`。
   - 感測器與致動器：`joint_state`/`imu`/`odom`/`gps`/`truth` 走 `core/sensor_math.py`；相機走 `scene.add_camera`；LiDAR 直接用 Genesis 內建 `gs.sensors.Lidar(SphericalPattern)`；致動器對接 `control_dofs_position/velocity/force` 與 root velocity。
   - 暫停編輯：移動既有物件即時 `set_pos/set_quat`；增刪實體走 `reload_world()` 於程序內重建 `gs.Scene`（保留 ROS 與控制連線）。
   - 觀眾視角：透過 `core/frame_streamer.py` 串流至 VS Code Viewer Panel。
4. **Step 2.3d：實作 `MuJoCoBackend`（接續新增）**：
   - 採用 **MuJoCo 3.2+ `mujoco.MjSpec` API** 動態組裝地面、燈光、多台機器人（`.xml` 原生，`.urdf` 走內建 loader 或 `urdf2mjcf`）與靜態/動態物件。
   - 致動器自動掛載 `position`/`velocity`/`motor` 並設 gains；`base_twist` 控 freejoint `qvel`。
   - 相機與觀眾視角用 `mujoco.Renderer`（無頭 EGL/OSMesa）接 `core/frame_streamer.py`；LiDAR 用 `mujoco.mj_multiRay()` 批次射線查詢。
   - 暫停增刪實體時由 `MjSpec.compile()` 毫秒級原地重編 `MjModel`/`MjData`。

### Step 2.4（中期獨立里程碑）跨引擎混搭（Hybrid Mode）與多物理擴充
待 Genesis 與 MuJoCo 單獨切換皆穩定後，直接啟用已在 Step 2.3 預留好的邊界：
1. **實作 `core/hybrid.py`（參考 MetaSim `HybridSimHandler`）**：
   - 支援 `physics: mujoco` + `renderer: isaac | genesis`（或 `physics: genesis` + `renderer: isaac`）。
   - 僅在相機或觀眾視角到期時才執行 `state = physics.export_state()` → `renderer.apply_state(state)` → `renderer.render()`，兼顧物理速度與視覺畫質。
   - **現況（2026-12-24）**：這條邊界已由 `core/interfaces.py` 的 `PhysicsEngine` / `RenderEngine` / `SceneState` 與 `core/renderer.py` 定義，`tests/test_hybrid_backend.py` 以 MuJoCo 物理＋Mock 渲染跑過整套後端合約（`tests/backend_contract.py`）；新的組合先通過這份合約再談其他。渲染器若能在自己的執行緒上畫（`draws_beside`），`freeze` 在步進的執行緒上取下當下的狀態、`thaw` 在繪圖的執行緒上放進渲染器，物理就不等畫面（MuJoCo 已經這樣跑）。
   - **尚缺**：資產的模型檔目前只依*一個*後端的 `asset_model_key` 解析（extension 的 `resolveAsset`），物理要 MJCF、渲染要 USD 的組合拿不到兩份檔。啟用前先讓 extension 對物理與渲染各解析一次，WorldIR 的物件多帶一個 `render_file`（沒有就用 `file`）；姿態已用攤平名稱（`group/child`）交換，不必再改；門和抽屜的關節位置在 `SceneState.joints`。除了 Mock，渲染器收到狀態（`apply_state`）只會存著，還不會套用到自己的場景。
   - **輕量 RTX 渲染路線**：待 NVIDIA 嵌入式 RTX SDK **`ovrtx` + `ovstage`** 脫離 pre-release 後，評估以其取代整包 Isaac Sim Kit 作為 Hybrid Mode 的獨立 `RenderEngine`（詳見 [2026-12-11-plan-isaac-camera-rendering.md](./2026-12-11-plan-isaac-camera-rendering.md) Phase 2–3）。
2. **多物理與未來引擎擴充**：
   - 需剛體+粒子/軟體雙向互動時，直接啟用 **Genesis 內建 `MPMSolver` / `SPHSolver` / `FEMSolver` + `Coupler`**；中長期追蹤 Linux Foundation **Newton** 成熟度，必要時以一個新 `backends/newton/` 掛入（零動到上層）。

---

## Phase 3：世界檔編輯功能與極簡 Asset Library 生態系

> **目標**：擴充 `world.yaml` 支援多型態物件與 Asset Library；建立全域與專案雙層安裝管理（Git clone / 本機連結 / 壓縮包 / 單檔匯入）；採「極簡按需轉換策略」對接三大引擎；提供 VS Code 內視覺化世界編輯器。

### Step 3.1 擴充 `world.yaml` Schema（`fw_world: 2`，向下相容 v1）
1. **`objects:` 支援四種型態**：
   - **Primitive**：`box`、`cylinder`、`sphere`、`plane`（含 `position`、`rotation`/`yaw`、`scale`、`color`、`static`、`mass`、`collision`）。
   - **Library Asset**：`asset: "<library>/<asset_id>"`（含 `position`、`yaw`/`rotation`、`scale`、`static`）。
   - **Local File**：`file: "./assets/shelf.glb"`（支援 `.glb/.obj/.stl/.usd/.urdf/.xml`）。
   - **Group / Prefab**：支援群組物件（為未來房間／子場景預留）。
2. **`libraries:` 宣告相依物件庫**：記錄來源 URL、版本 `ref` 與 `scope: project | global`，讓團隊專案可一鍵還原。
3. 註冊 `spec/world.schema.json` 至 VS Code 提供自動補全與紅線檢查，並沿用 `yaml` `parseDocument` 無損寫回保留註解。

### Step 3.2 標準 Asset Library 格式與極簡按需轉檔快取
1. **精簡目錄規範（`spec/asset-library.md`）**：
   ```text
   <library_name>/
   ├── library.yaml              # 庫名稱、版本、授權、標籤、資產清單
   └── assets/
       └── <asset_id>/
           ├── asset.yaml        # 顯示名、分類、model（原始檔路徑）、bbox、up_axis、collision_mode、預設物理屬性、選配 collision 覆寫
           ├── thumbnail.png     # 預覽縮圖（缺省時可自動產生）
           └── model.glb         # 直接放原始檔（.glb / .obj / .usd / .urdf 擇一即可）
   ```
2. **薄型 Engine Adapter + `.cache/<backend>/` 按需快取（依「專題調研 B」）**：
   - **Genesis**：直接讀取 `.glb`/`.obj`/`.urdf`/`.xml` 並啟用內建 `convexify=True, decimate=True`（原生 CoACD）。
   - **Isaac Sim**：`.usd` 原生載入；`.glb`/`.obj` 首次載入時由容器內建 `omni.kit.asset_converter` 轉成 USD + PhysX `convexDecomposition` 並快取。
   - **MuJoCo**：`.xml` 原生載入；`.obj`/`.glb` 首次使用時呼叫現成 CLI **`obj2mjcf --decompose`** 產出快取；`.usd` 呼叫現成 CLI **`usd2mjcf`** 產出快取。
   - 若資產需要跨引擎 100% 相同凸包碰撞體，支援在 `asset.yaml` 指定可選 `collision:` 檔案覆寫各引擎預設分解。

### Step 3.3 Asset Library 管理器（全域 vs 專案空間）
1. **雙層作用域與解析優先序（`extension/src/assets/`）**：
   - **專案空間**：`<world_folder>/libraries/<lib_name>`（優先度高，適合專案專屬資產與版本鎖定）。
   - **全域空間**：`fwSim.assetsRoot`（預設 `~/.local/share/fw_sim/libraries`，跨專案共用）。
   - 缺漏資產且 `world.yaml` 有宣告來源時，提供一鍵「Install missing libraries」。
2. **安裝與管理方式（`LibraryInstaller`）**：
   - **Git Clone**（支援指定 branch/tag/commit、`--depth 1` shallow clone、Git LFS 與 sparse-checkout）
   - **本機資料夾連結（Link Local）**（symlink 開發模式，改完即時生效）
   - **壓縮包安裝**（`.zip` / `.tar.gz`）
   - **單檔快速匯入（Import 3D File…）**：選取 `.glb`/`.obj`/`.usd`/`.urdf`，自動用輕量工具算出 `bbox` 與縮圖並寫好 `asset.yaml` 收入專案或全域庫。
   - 支援「Copy to Project / Promote to Global / Update / Uninstall」。
3. **Runtime 路徑映射**：`DockerRuntime` 自動唯讀掛載全域庫至 `/assets/global`（專案庫已在 `/scene/libraries`）；`LocalProcessRuntime` 直接讀本機路徑。

### Step 3.4 後端物件載入與編輯聯動
- 在 `IsaacBackend`、`GenesisBackend`、`MuJoCoBackend` 實作 `upsert_object`、`update_object_pose`、`remove_object` 與 `reload_world`，並搭配 Phase 1 的「編輯自動暫停 + Warning」機制。

### Step 3.5 VS Code Extension 世界編輯介面（漸進交付）
1. **Step 3.5a：Sidebar 管理視圖**：
   - 新增 **Objects View**（管理場景物件：新增 Primitive、複製、刪除、編輯數值、跳至 YAML 行）。
   - 新增 **Asset Libraries View**（分組顯示 Project / Global 庫與資產，一鍵安裝、匯入單檔、放置進世界）。
2. **Step 3.5b：互動式 World Editor Webview**：
   - 左側 **Asset Palette**（縮圖 + 分類篩選 + 拖放）。
   - 中央 **2D Top-Down 編輯畫布為主力**（零 WebGL2 相依、網格吸附、footprint bbox、旋轉手把、機器人位置顯示），並附選配 **3D 預覽分頁（Three.js，無 WebGL2 自動降級）**。
   - 右側 **Inspector**（數值精調、`Drop to Floor`、Undo/Redo、雙向無損同步 `world.yaml`）。
3. **Step 3.5c：暫停狀態即時預覽**：在 Editor 移動或增刪物件時自動暫停（並 Warning）→ 即時通知後端更新並觸發單次 Viewer render，邊排佈邊看擬真結果。

---

## Phase 4（遠期規劃 / 僅架構預留，暫不實作）：PolyLayout 房間生成與匯出

> **目前定位**：保留擴充概念與檔案介面，**暫不開始實作**；未來接入 **PolyLayout**（`https://ghanning.github.io/PolyLayout/`）時**不包含原始照片/影片前處理（SfM）**，僅支援已具備相機位姿的資料輸入或直接讀取 PolyLayout 輸出。

- **預留銜接點**：
  1. 定義 `RoomLayoutIR`（多房間 Manhattan polygons、牆厚、門洞開口、地板/天花板分層），作為 PolyLayout 與未來程序化房間生成的共同輸入。
  2. 將 `RoomLayoutIR` 擠出為帶精準 Box 碰撞體的厚牆 3D 模型（天花板可切換隱藏），**直接匯出成 Phase 3 的標準 Asset Library 格式**（專案庫 / 全域庫 / 可分享 Git repo），無縫接入 World Editor。

---

## 建議實施里程碑總覽

| 里程碑 | 涵蓋範圍 | 核心交付 |
|---|---|---|
| **M1：整潔地基 + 自動暫停** | Phase 1（1.1–1.5） | ESLint/Prettier/Ruff、TS `shared/`、Python `common.py`、拆分 `extension.ts`、編輯自動暫停 + Warning |
| **M2：前後端剝離 + 介面切分** | Phase 2（2.1–2.3b） | `WorldIR`、`Control Protocol v2`、`RuntimeProvider`（Docker/Local/Remote）、`PhysicsEngine`/`RenderEngine` 切分、`IsaacBackend` 遷移 + `MockBackend` |
| **M3：Genesis 後端** | Phase 2（2.3c） | `GenesisBackend`（含內建 CoACD、LiDAR、相機、`frame_streamer`）+ 後端切換 UI |
| **M4：MuJoCo 後端** | Phase 2（2.3d） | `MuJoCoBackend`（`MjSpec` + `mj_multiRay` + EGL/OSMesa Renderer） |
| **M5：資產庫與極簡轉檔** | Phase 3（3.1–3.4） | `world.yaml v2`、Global/Project Library Manager（Git/Local/Archive/單檔匯入）、引擎內建轉換 + `obj2mjcf`/`usd2mjcf` 快取 |
| **M6：世界編輯器 UI** | Phase 3（3.5） | Objects/Libraries Views、2D/3D World Editor Webview、暫停即時預覽 |
| **M7+（中遠期擴充）** | Phase 2.4 & Phase 4 | `HybridBackend`（MuJoCo 動力學 + Isaac/Genesis 渲染）、Newton 評估；PolyLayout（無前處理）房間生成與匯出 |
