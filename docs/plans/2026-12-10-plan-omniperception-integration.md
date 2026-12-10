# OmniPerception（LidarSensor）整合設計與實作計畫

> **參考來源**：[`aCodeDog/OmniPerception`](https://github.com/aCodeDog/OmniPerception)（CoRL 2025，檢視基準 commit：`a1059ae3ffb91ebea2854f8633a28027a0477d1c`）
> **核心策略**：將 OmniPerception 作為**外部依賴套件／共用快取**納入（不將 43 MB `.npy` 掃描表寫進 git 與 `.vsix`），按需拉取一次存入共用快取或 Docker 環境；在執行期**取其精華**（Livox 非重複實測掃描表、傳統旋轉式型號、Height Scanner、雜訊與自遮擋模型），並**橋接至 `fw_sim` 既有的多機器人 Warp `RayScene` 與四後端感測器管線**，維持與 `fw_robot: 1` 及 `sim-protocol.md` 100% 向後相容。

---

## 1. 現況盤點與 OmniPerception 技術稽核

### 1.1 `fw_sim` 現有感測器與 Raycasting 架構

| 後端 | 目前 LiDAR 實作 | 現行限制 |
|---|---|---|
| **Isaac Sim** | [rayscene.py](../../world/fw_world/rayscene.py) + [raykernels.py](../../world/fw_world/raykernels.py)（NVIDIA Warp，`wp.Mesh` + 動態 link refit） | 僅支援固定射線陣列 `Rays(dirs)`；永遠忽略自身機器人（無法開啟自遮擋）；無雜訊模型 |
| **Genesis** | [genesis/backend.py](../../world/fw_world/backends/genesis/backend.py#L351-L396)（`gs.sensors.Raycaster` + `_FixedDirs`） | 射線在 `scene.build()` 時寫死（無法滾動掃描）；每物理步（500 Hz）皆射線；永遠打到自身（無法忽略自身） |
| **MuJoCo** | [mujoco/backend.py](../../world/fw_world/backends/mujoco/backend.py#L524-L562)（CPU `mj_multiRay` + 最多 8 次自體穿透迴圈） | 僅單一原點 `mj_multiRay`；永遠忽略自身；無雜訊模型；20k+ 射線在純 CPU 下耗時較高 |
| **Mock** | [mock/backend.py](../../world/fw_world/backends/mock/backend.py#L186-L188)（回傳固定長度 `inf`） | 僅固定長度陣列，尚未支援動態射線數／雜訊 |
| **共用模型** | [perception.py](../../world/fw_world/perception.py#L100-L135)（`Lidar`）、[ros_msgs.py](../../world/fw_world/core/ros_msgs.py#L171-L191) | 僅支援對稱均勻格線（`samples`, `channels`, 對稱 `fov`/`vertical_fov`）；`cloud_msg` 假設所有射線起點皆在原點 `(0,0,0)` |

### 1.2 OmniPerception 原始碼稽核：可直接取用 vs 上游缺陷

實際檢視 `aCodeDog/OmniPerception`（`a1059ae3`）原始碼後，發現數個關鍵包裝與實作問題，**不能直接無腦 `pip install` 並呼叫 `LidarSensor` 主類別**，必須有選擇地接入：

| 項目 | 上游實況與稽核結論 | `fw_sim` 採用策略 |
|---|---|---|
| **倉庫體積拆解** | 整庫 clone 達 **258 MB**（`.git` 95 MB + `LidarSensor/resources` G1/Go2 STL 94 MB + `resources` GIF 27 MB），但真正核心的 7 個 Livox 實測掃描表 `scan_mode/*.npy` 僅 **43 MB**（單一 `mid360.npy` 僅 **6.1 MB**），Python 碼 < 1 MB | **禁止整庫 clone 進 Docker**；改以鎖定 commit SHA 的單檔下載或 `sparse-checkout`（僅取 `sensor_pattern/sensor_lidar/`），且做 SHA-256 校驗 |
| **`LidarSensor/setup.py` 打包缺陷** | ① 缺少 `package_data`/`MANIFEST.in`，非 editable 的 `pip install git+...#subdirectory=LidarSensor` 會**漏掉全部 `.npy` 檔**；② `sensor_config/` 與 `sensor_kernels/` **缺少 `__init__.py`**，`find_packages()` 不會打包它們；③ `install_requires` 強制依賴 `torch>=1.4.0`，若直接裝進 `fw-sim-mujoco`（純 CPU 1.2 GB image）會暴增 ~2.5 GB | 若以套件安裝進環境，必須採 `pip install --no-deps -e`（針對 sparse-checkout 目錄）或直接由我們的快取解析器讀取 `scan_mode/*.npy` 與純 NumPy 生成器，完全不拖入 `torch` |
| **純 NumPy 掃描模式 (`genera_lidar_scan_pattern.py`)** | `LivoxGenerator`（7 款 Livox 滾動視窗）與 `SpinningLidarGenerator`（`hdl64`、`vlp32`、`os128`）**零 torch/warp/taichi 依賴**，純 NumPy；搭配 IsaacLab 範例的 `bpearl_pattern` 與 `grid_pattern`（Height Scanner）非常乾淨 | **直接納入／對齊**作為掃描幾何來源；`scan_mode/*.npy` 由套件／快取載入 |
| **上游 `LidarSensor.py` + `lidar_kernels_warp.py`** | ① Warp kernel 只打單一靜態 `mesh_ids[0]`，**不支援多台動態關節機器人**與自體跳過（`fw_sim` 既有的 `rayscene.py` 反而更先進）；② `LidarConfig` 裡的 `min_range`、`enable_sensor_noise`、`random_distance_noise`、`random_angle_noise`、`pixel_dropout_prob`、`height_scanner_offset` **在 `LidarSensor.py` 中完全未實作**（僅 `example/isaaclab/` 做了部分）；③ CUDA Graph capture 後呼叫 `update_ray_vectors()` 重建 buffer 會造成 dangling pointer bug | **不直接呼叫 `LidarSensor.LidarSensor`**；保留並升級 `fw_sim` 的 `rayscene.py` + `raykernels.py`（已具備多機器人 link refit 與 `rmin`），補上零拷貝滾動索引、多起點 `height_scanner`、自遮擋開關與確定性雜訊 |
| **上游 MuJoCo Taichi (`mj_lidar.py`)** | ① import 時直接執行 `ti.init(arch=ti.gpu)`；② 僅支援 6 種基本 geom、**不支援 mesh / hfield**；③ 無 BVH，暴力 $O(N_{\text{rays}} \times N_{\text{geoms}})$；④ 強制需要 Taichi + GPU，破壞 `fw-sim-mujoco` 免 GPU 設計 | **不採用 `mj_lidar.py`**；MuJoCo 維持原生 C++ `mj_multiRay`（支援 mesh + BVH + 純 CPU），並優化自遮擋與 height scanner 支援；未來有 GPU 時可選共用 Warp `RayScene` |
| **上游 Genesis Taichi (`lidar_kernels_taichi_bvh.py`)** | import 時直接執行 `gs.init(backend=gs.gpu)`；其 `mesh_query_ray_bvh` 註解自承為 brute-force + AABB culling 原型（未走完 LBVH 遍歷） | **不採用 `lidar_kernels_taichi_bvh.py`**；Genesis 優先共用 `fw_sim` 的 GPU Warp `RayScene`（CUDA 環境本就有 GPU），無 Warp 時退回既有 `gs.sensors.Raycaster` |
| **授權條款** | README 標示 MIT、`setup.py` 標示 BSD-3-Clause（倉庫根目錄未附獨立 LICENSE 檔）；外部拉取／依賴時需於文件清楚標註出處（`aCodeDog/OmniPerception`, CoRL 2025） | 以**外部依賴拉取**方式使用（不將第三方二進位 `.npy` 複製進本 repo），並於文件與快取 metadata 註明來源與 commit SHA |

---

## 2. 套件安裝與快取架構（不進 git、不進 `.vsix`）

### 2.1 為什麼需要統一的「套件／共用快取」機制？

`fw_sim` 有四種執行環境（見 [docker/README.md](../../docker/README.md)、[docker_runtime.ts](../../extension/src/runtime/docker_runtime.ts)、[env_manager.ts](../../extension/src/runtime/env_manager.ts)）：
1. **Isaac Sim**：直接 `docker pull nvcr.io/nvidia/isaac-sim:6.1.0`（**沒有自建 Dockerfile**），透過 named volumes（`CACHE_VOLUMES`）與 `:ro` bind-mount（`/fw_sim/world`、`/robots`、`/assets/global`）注入程式與資料。
2. **Genesis**：由 `docker/Dockerfile.genesis` 建置 `fw-sim-genesis:humble-<hash>`（6–8 GB CUDA image），改動 Dockerfile 會改變 tag hash 並觸發完整重建。
3. **MuJoCo**：由 `docker/Dockerfile.mujoco` 建置 `fw-sim-mujoco:humble-<hash>`（~1.2 GB CPU/EGL image）。
4. **Mock / Local Python**：本機獨立 venv（`~/.local/share/fw_sim/envs/<backend>`）。

此外，[extension/esbuild.mjs](../../extension/esbuild.mjs#L97) 會將整個 `world/` 複製到 `dist/world` 並打包進 `.vsix`，因此 **`.npy` 檔案絕對不可放進 `world/`**。

### 2.2 兩種部署方式比較與推薦架構

| 比較項目 | 方案 A（推薦主軸）：共用環境套件快取 + 按需拉取一次 + 容器掛載 | 方案 B（選配互補）：預先裝進 MuJoCo/Genesis Docker image |
|---|---|---|
| **存放位置** | 主機 `~/.local/share/fw_sim/packages/omniperception/`（與既有 `envs/`、`assets/` 同層），唯讀掛載至所有容器 `/opt/omniperception:ro` | `Dockerfile.genesis` / `Dockerfile.mujoco` 內建 `/opt/omniperception`（sparse-checkout + `pip install --no-deps -e`） |
| **Isaac Sim 支援** | **原生無縫支援**（不需改寫或自建 30 GB Isaac image，直接多掛一條 `/opt/omniperception:ro`） | Isaac Sim 無自建 Dockerfile，仍須依賴外部 volume 或 bind-mount |
| **磁碟佔用** | 四個後端**共用單一份**；只下載有用到的型號（例只用 `mid360` 僅 **6.1 MB**，全 7 款共 **43 MB**） | 每個 image 各存一份 43 MB（且建置時須連網） |
| **映像檔重建成本** | **0 次重建**（不影響 `backendImage()` hash） | 修改 Dockerfile 會觸發 `fw-sim-genesis`（6–8 GB）與 `fw-sim-mujoco` 重建 |
| **離線獨立 `docker run`** | 若主機未預抓則需先跑一次 `fw-sim sensor fetch` 或加 `-v` 掛載 | 建好後完全自包含，免掛載即可離線使用 |

> [!TIP]
> **推薦落地方式：三層統一解析器（支援方案 A 為預設，同時無縫相容方案 B 與手動 `pip install`）**

```mermaid
flowchart TD
  YAML["robot.yaml\npattern: mid360"] --> Loader["fw_world.omniperception_store\n(三層解析器)"]
  Loader -->|"1. 優先：環境變數 / 掛載 / 預裝路徑"| T1["FW_SIM_OMNIPERCEPTION_DIR\n或 /opt/omniperception\n(主機快取掛載 :ro 或 Docker 預裝)"]
  Loader -->|"2. 其次：已安裝的 Python 套件"| T2["importlib.util.find_spec('LidarSensor')\n(使用者自行 pip install -e)"]
  Loader -->|"3. 最後：按需拉取一次並快取"| T3["~/.local/share/fw_sim/packages/omniperception\n(或容器 rw volume /cache/omniperception)"]
  T3 -.->|"僅在快取未命中時 HTTP GET\n鎖定 commit SHA + SHA-256 校驗"| GH["GitHub Raw\naCodeDog/OmniPerception@a1059ae3"]
```

### 2.3 具體的「Pull 一次」與快取細節

1. **鎖定上游版本與完整性校驗（`world/fw_world/omniperception_store.py`）**：
   - 鎖定 `OMNIPERCEPTION_COMMIT = "a1059ae3ffb91ebea2854f8633a28027a0477d1c"`。
   - 內建 7 個 Livox 掃描表的檔名、預設射線數與 SHA-256 雜湊清單（純文字常數，佔不到 1 KB）：

   | `pattern` | 上游檔名 | 大小 | Shape (`float32`) | 單幀預設點數 | SHA-256（前 12 碼） |
   |---|---|---|---|---:|---|
   | `mid360` | `mid360.npy` | 6.10 MB | `(800000, 2)` | 20,000 | `9fa0165576f0` |
   | `avia` | `avia.npy` | 7.32 MB | `(960000, 2)` | 24,000 | `2054fc915ad5` |
   | `horizon` | `horizon.npy` | 7.32 MB | `(960000, 2)` | 24,000 | `bf7706c899b0` |
   | `hap` | `HAP.npy` | 8.00 MB | `(1048575, 2)` | 45,300 | `0a1552624f3f` |
   | `mid40` | `mid40.npy` | 3.05 MB | `(400000, 2)` | 24,000 | `87e0b4347468` |
   | `mid70` | `mid70.npy` | 3.05 MB | `(400000, 2)` | 10,000 | `fed2a4eda89b` |
   | `tele` | `tele.npy` | 7.32 MB | `(960000, 2)` | 24,000 | `3a5d0240fdaf` |

   - **純數學型號零下載**：`grid`、`hdl64`、`vlp32`、`os128`、`bpearl`、`height_scanner` 完全由數學公式計算，不碰網路也不碰磁碟快取。
   - **首次使用才抓對應檔案（原子寫入 `.tmp` → 驗 SHA-256 → `os.replace`）**：
     - **VS Code Extension 路徑（主流程）**：在 `Start`（或新增機器人）前，Extension 掃描該世界所有 `robot.yaml` 宣告的 Livox `pattern`，若主機 `~/.local/share/fw_sim/packages/omniperception/<short-sha>/scan_mode/<file>` 不存在，直接於主機側顯示進度條下載一次並驗證 SHA-256，接著把該目錄唯讀掛載進容器 `/opt/omniperception:ro`（與 `/assets/global:ro` 同機制，且同時適用 Isaac / Genesis / MuJoCo，容器內部不需要網路也不需要 root 權限！）。
     - **CLI / 獨立執行路徑**：提供 `fw-sim sensor fetch [mid360|...|all]` 指令（亦可於 Python runtime 缺檔且快取目錄可寫時自動按需下載；離線無快取時報出明確錯誤訊息與下載指令）。
   - **選配 Dockerfile 預裝（方案 B 開關）**：
     - 在 `Dockerfile.genesis` 與 `Dockerfile.mujoco` 預留 `ARG INSTALL_OMNIPERCEPTION=0`（可依審閱決定預設 `0` 或 `1`）；開啟時透過 `git clone --filter=blob:none --sparse` 僅取出 `LidarSensor/setup.py` + `LidarSensor/LidarSensor/__init__.py` + `LidarSensor/LidarSensor/sensor_pattern/sensor_lidar/`（刪除 `.git`），執行 `pip install --no-deps -e /opt/omniperception/LidarSensor`（體積僅增 ~43 MB，**不裝 PyTorch**）。
     - `Dockerfile.genesis` 另可視 Phase 3 決策加入 `warp-lang`（~80 MB）以啟用與 Isaac 共用的 GPU Warp `RayScene`。

---

## 3. `robot.yaml` 規格擴充與協議相容性

### 3.1 與 `fw_robot: 1` / `sim-protocol.md` 的相容保證

- `kind` 維持既有 `lidar`，**不新增 sensor kind**（確保 `tests/check_contract.py` 與 `fw` 端完全相容）。
- ROS 2 輸出 topic 與型別維持不變：
  - 預設輸出 `sensor_msgs/msg/PointCloud2`（`xyz` float32，感測器 `frame` 座標系，僅含有效命中點）。
  - `scan: true` 維持輸出 `sensor_msgs/msg/LaserScan`（僅限 `pattern: grid` 且 `channels: 1`）。
- 既有所有 `robot.yaml` 不做任何修改即可獲得與改動前完全一致的行為。

### 3.2 `kind: lidar` 新增選填欄位規格

```yaml
sensors:
  # 1) Livox 非重複滾動掃描（帶雜訊與自遮擋）
  mid360:
    kind: lidar
    frame: lidar_link
    rate: 10
    pattern: mid360          # grid (預設) | mid360 | avia | horizon | hap | mid40 | mid70 | tele | hdl64 | vlp32 | os128 | bpearl | height_scanner
    downsample: 1            # 正整數，預設 1（Livox / spinning 降採樣倍率；例如 2 -> mid360 每幀 10,000 點）
    range_min: 0.1           # 可覆寫型號預設
    range_max: 40.0          # 可覆寫型號預設
    self_occlusion: true     # 預設 false（忽略自身機器人，與既有行為相容）；true 時自身連桿會遮擋光線
    noise:
      range: 0.02            # 高斯測距標準差 (m)，預設 0
      range_scale: 0.002     # 隨距離線性增加的標準差係數 (m/m)，sigma = range + range_scale * d，預設 0
      angle: 0.15            # 射線角度高斯擾動標準差 (deg)，預設 0
      dropout: 0.01          # 隨機掉點機率 [0, 1)，預設 0

  # 2) 傳統旋轉式預設（Velodyne VLP-32 非均勻 32 線）
  vlp32:
    kind: lidar
    frame: lidar_link
    rate: 10
    pattern: vlp32           # 亦可選擇覆寫 samples（每圈水平點數）

  # 3) 非對稱 FOV 格線（如自訂 16 線斜向視野）
  tilted_16:
    kind: lidar
    frame: lidar_link
    rate: 10
    channels: 16
    samples: 360
    vertical_fov_min: -24.9  # 度，與 vertical_fov 互斥；需 < vertical_fov_max，範圍 [-90, 90]
    vertical_fov_max: 2.0
    # 同理支援 horizontal_fov_min / horizontal_fov_max（與 fov 互斥，總跨度 <= 360）

  # 4) Height Scanner（平行向下網格，給足式機器人地形觀測）
  terrain:
    kind: lidar
    frame: base_link
    rate: 50
    pattern: height_scanner
    size: [2.0, 2.0]         # [length_x, width_y] (m)，> 0
    resolution: 0.1          # 格點間距 (m)，> 0
    offset: [0.0, 0.0]       # [x, y] 網格中心偏移 (m)，預設 [0, 0]
    height: 2.0              # 射線起點高於 frame 之高度 (m)，預設 2.0（須 > 0）
    direction: [0.0, 0.0, -1.0] # 預設向下
    align: yaw               # yaw（預設，隨機器人水平偏航轉動、不受 pitch/roll 傾斜）| full | world
    range_min: 0.0
    range_max: 10.0
```

### 3.3 雙端一致驗證（Python + TypeScript + Contract）

比照 [protocol.py](../../world/fw_world/protocol.py#L125-L149) 的 `check_camera` 與 [robot_yaml.ts](../../extension/src/robot_yaml.ts#L63-L107) 的 `checkCamera`：
- 在 [protocol.py](../../world/fw_world/protocol.py) 新增 `check_lidar(e, where)`，並在 [robot_yaml.ts](../../extension/src/robot_yaml.ts) 新增對應的 `checkLidar(e, where)`。
- 驗證規則（報錯文字兩端一致，並補齊案例進 [tests/fixtures/contract.yaml](../../tests/fixtures/contract.yaml)）：
  - `pattern` 必須屬於允許集合（未填時為 `"grid"`；大小寫不敏感正規化如 `HAP` → `hap` 或強制小寫——建議與 `fw_sim` 全小寫慣例一致，接受 `"hap"` 並給清楚提示）。
  - `scan: true` 僅允許 `pattern == "grid"` 且 `channels == 1`。
  - `vertical_fov` 與 `vertical_fov_min`/`vertical_fov_max` 互斥（且 min/max 必須成對出現、$-90 \le \text{min} < \text{max} \le 90$）；`fov` 與 `horizontal_fov_min`/`horizontal_fov_max` 同理。
  - `size`/`resolution`/`offset`/`height`/`direction`/`align` 僅用於 `pattern == "height_scanner"`，不可混用於其他模式。
  - `downsample` 為正整數 $\ge 1$；`self_occlusion` 為布林值；`0 <= range_min < range_max`。
  - `noise` 僅允許鍵 `{range, range_scale, angle, dropout}`，皆為有限非負數，且 `dropout < 1`。

---

## 4. 核心演算法與跨引擎架構設計

### 4.1 統一掃描幾何與狀態機（`world/fw_world/lidar_patterns.py`）

將 [perception.py](../../world/fw_world/perception.py#L100-L135) 的 `Lidar` 拆出純 NumPy 的掃描模式層 `lidar_patterns.py`（無任何模擬器、torch 或 warp 依賴，可在純 Python 環境完整單元測試）：

1. **三種掃描幾何抽象**：
   - **`StaticRayPattern`**（`grid`、`hdl64`、`vlp32`、`os128`、`bpearl`）：固定單位向量 `dirs: ndarray[N, 3]`，起點皆為 `(0, 0, 0)`。
     - `hdl64`：64 線均勻分布在 `[-24.9°, +2.0°]`，預設每圈水平點數可設 `samples`（OmniPerception 預設 `f_rot=10, sample_rate=2.2e6` 約 3438 點/線、總計 22 萬點對單幀 ROS2 過重，因此建議**預設合理 `samples` 如 1024 或 1800，並允許 `samples` 與 `downsample` 覆寫**，這一點會於實作前與使用者確認！）。
     - `vlp32`：採用 OmniPerception 的 32 個非均勻真實仰角（`-25.0°` 到 `+20.0°`），水平預設 `samples: 1800`（或依 `sample_rate`）。
     - `os128`：128 線均勻分布在 `[-22.5°, +22.5°]`，水平預設 `samples: 1024`。
     - `bpearl`：RoboSense RS-Bpearl 360° × 90° 補盲半球（32 線仰角 `0°` 到 `90°`）。
   - **`RollingRayPattern`**（7 款 Livox）：
     - 初始化時從 `omniperception_store` 載入 `(M, 2)` `[theta, phi]`，一次轉換為單位向量表 `table_dirs: ndarray[M, 3] (float32)`（透過 `lru_cache` 在多個同型號感測器之間**共享唯讀記憶體**！）。
     - 維護滾動游標 `cursor: int = 0`；每次掃描取窗口 `[cursor, cursor + window)`（跨尾自動環繞）並按 `downsample` 步距取樣，完成後推進 `cursor = (cursor + window) % M`。
     - 提供 `reset()` 將 `cursor` 歸零（於 `InstanceSensors.reset()` 與 `SensorSampler.reset()` 呼叫），確保 **lockstep 與 Reset 後的掃描序列 100% 確定性重現**。
   - **`GridOriginPattern`**（`height_scanner`）：
     - 預計算局部位移 `origins: ndarray[N, 3]`（在 `[-sx/2, sx/2] × [-sy/2, sy/2]` 加上 `offset`、`z = height`）與單位方向 `dirs: ndarray[N, 3]`（預設 `[0, 0, -1]`），以及 `align: "yaw" | "full" | "world"`。
     - **修正 `PointCloud2` 座標轉換**：[ros_msgs.py](../../world/fw_world/core/ros_msgs.py#L181-L191) 的 `cloud_msg()` 改呼叫 `lidar.ranges_to_points(ranges, frame_q)`：
       - 一般原點射線：直接 `dirs_used[hit] * ranges[hit, None]`（維持零額外開銷）。
       - `height_scanner`：先於對齊座標算出命中點 `origins[hit] + dirs[hit] * ranges[hit, None]`；若 `align == "yaw"` 或 `"world"`，再轉回感測器 `frame` 座標系，確保發布的 `PointCloud2` 嚴格符合 `header.frame_id` 的座標語意！

### 4.2 跨後端一致的確定性雜訊模型（`world/fw_world/core/sensor_math.py`）

比照既有 GPS 雜訊（[sensors.py:257](../../world/fw_world/sensors.py#L257)、[ros_bridge.py:25](../../world/fw_world/core/ros_bridge.py#L25)），每個 LiDAR 持有以 `SHA-256(f"{epoch}:{ns}/{name}")` 初始化的獨立 `np.random.Generator`：

1. **角度擾動（射線發射前，僅 `angle > 0` 時執行）**：
   - 在每條射線單位向量 $\mathbf{d}_i$ 的正交切平面取兩個標準常態樣本 $(\delta_u, \delta_v) \sim \mathcal{N}(0, \sigma_\theta^2)$，將 $\mathbf{d}_i$ 偏轉並重新歸一化（在 GPU Warp 路徑可直接於 kernel 內用 `wp.rand_init(seed, i)` 計算，無須 CPU→GPU 傳遞擾動後射線！）。
2. **測距雜訊與隨機掉點（射線發射後，四個後端共用同一函式 `apply_lidar_noise()`）**：
   - 對所有有效命中點（`finite`）：$r'_i = r_i + \mathcal{N}(0,\; \sigma_r + k_r \cdot r_i)$。
   - 超過 `[range_min, range_max]` 者設為 `np.inf`。
   - 依 `dropout` 機率以 `rng.random(n) < dropout` 將命中點置為 `np.inf`。
   - 若所有雜訊參數為 0，直接略過（零效能損耗）。

### 4.3 四大後端 Raycasting 升級設計

```mermaid
flowchart LR
  Lidar["perception.Lidar\n(Static / Rolling / HeightScanner)"] --> Isaac["Isaac Sim\nWarp RayScene (升級)"]
  Lidar --> Genesis["Genesis\n共用 Warp RayScene\n(無 Warp 時退回 gs.Raycaster)"]
  Lidar --> MuJoCo["MuJoCo\nCPU mj_multiRay / mj_ray\n(可選 GPU Warp 擴充)"]
  Lidar --> Mock["Mock\n動態長度 inf + 雜訊管線"]
  Isaac --> Noise["core.sensor_math\napply_lidar_noise()"]
  Genesis --> Noise
  MuJoCo --> Noise
  Mock --> Noise
  Noise --> ROS["ros_msgs\nPointCloud2 / LaserScan"]
```

#### (A) Isaac Sim（[rayscene.py](../../world/fw_world/rayscene.py) + [raykernels.py](../../world/fw_world/raykernels.py)）
- **零拷貝滾動表（超越上游 OmniPerception 的實作）**：
  - `Rays` 改為支援三種模式：
    1. 靜態表：`table_dirs (N, 3)`，`offset=0, stride=1`。
    2. 滾動表（Livox）：將整張 `(M, 3)` `float32` 方向表（Mid-360 約 9.6 MB）**於初始化時一次性上傳 GPU**；每次 `cast()` 只需傳入純量 `(offset, stride, n_out)`，於 Warp kernel 內算 `idx = (offset + i * stride) % table_len`！**每幀零 CPU→GPU 拷貝**。
    3. `height_scanner`：上傳 `origins (N, 3)` + `dirs (N, 3)` 與 `align_mode (0=full, 1=yaw, 2=world)`，在 kernel 內依 `align_mode` 擷取 yaw 四元數旋轉起點（沿用 OmniPerception `draw_height_scanner_kernel` 的 yaw-only 數學，並修正其 `offset` 未套用的 bug）。
- **自遮擋控制**：
  - `self_occlusion=False`（預設）：`skip = self.order.index(own) + 1`（維持原行為）。
  - `self_occlusion=True`：`skip = -1`（將自身機器人 refit 後的動態網格納入光線相交測試；`rmin` 負責濾除感測器外殼自身極近碰撞）。
- **GPU 角度擾動**：kernel 增加 `angle_sigma: float, noise_seed: int` 參數，當 `angle_sigma > 0` 時在 GPU thread 內直接以 `wp.rand_init(noise_seed, i)` 擾動 `d`。

#### (B) Genesis（[genesis/backend.py](../../world/fw_world/backends/genesis/backend.py)）
- **現況痛點**：`gs.sensors.Raycaster` 每物理步（500 Hz）都射線、無法排除自身機器人、射線表寫死。
- **升級設計（主路徑 + 退回路徑）**：
  1. **主路徑（CUDA + `warp-lang` 可用時）**：將 `rayscene.py` 抽離 USD 專屬收集邏輯為共用基底 `WarpRayScene`（只吃 `(static_mesh, robot_link_meshes)` 與各步 `link_transforms`），由 `GenesisBackend` 在 `scene.build()` 後從 `scene.entities` / `link.geoms` 取出靜態環境與各機器人連桿的三角形網格建置 `WarpRayScene`。
     - 只在 `SensorSampler` 判定該 LiDAR **到點（如 10 Hz）時才呼叫 `cast()`**（相較 500 Hz 節省 **50×** 光線追蹤算力）。
     - 完整支援 **Livox 零拷貝滾動掃描**、**`height_scanner`**、**`self_occlusion: false | true`** 與 **GPU 角度擾動**，與 Isaac Sim 行為 100% 一致。
  2. **退回路徑（本機 macOS Metal 或未安裝 `warp-lang` 時）**：保留既有 `gs.sensors.Raycaster`，僅對靜態方向模式支援；遇到滾動模式或 `self_occlusion: false` 時輸出一次性警告（`WarnOnce`）並提示需安裝 `warp-lang`。

#### (C) MuJoCo（[mujoco/backend.py](../../world/fw_world/backends/mujoco/backend.py)）
- **不破壞純 CPU / 1.2 GB image 定位**：預設維持 MuJoCo 原生 C++ `mj_multiRay` / `mj_ray`：
  - **Livox 滾動模式**：每次掃描從 `lidar.sample_rays()` 取得當幀 `(N, 3)` 射線（已套用角度擾動若開啟），旋轉至世界系後呼叫 `_multi_ray`。
  - **`height_scanner`**：因每條射線起點不同，以 `mj_ray` 迴圈投射（典型 21×21 = 441 條射線在 C API 下 < 0.2 ms）。
  - **`self_occlusion` 開關**：
    - `self_occlusion=True`：直接以 `exclude_body=-1` 呼叫 `_multi_ray`（**完全略過 8 次穿透 Python 迴圈**，自身連桿自然遮擋，且速度更快）。
    - `self_occlusion=False`（預設）：維持穿透迴圈；若機器人僅單一 body（`len(own) == 1`），直接將該 body 傳入 `exclude_body` 省去穿透迴圈。
  - **效能考量與進階選項**：於 20,000 條射線（Mid-360）在純 CPU 下 `mj_multiRay` 單幀約 5–15 ms（10 Hz 尚可即時，亦可搭配 `downsample: 2` 減半）；若未來使用者在 GPU 主機跑 MuJoCo 且有大量高密度 LiDAR 需求，因 Phase 3 已將 `WarpRayScene` 抽離 USD 依賴，可輕易在 Phase 5 作為選配開啟（偵測到 `warp` + CUDA 時從 `MjModel` geoms/meshes 建 `WarpRayScene`）。

#### (D) Mock（[mock/backend.py](../../world/fw_world/backends/mock/backend.py)）
- `lidar_ranges()` 呼叫 `lidar.sample_rays()` 推進滾動游標並回傳對應長度的 `np.inf`（可於測試中搭配 mock 命中距離驗證雜訊統計與 `PointCloud2` 打包）。

---

## 5. 分階段實作計畫與驗收標準

### Phase 1：外部套件快取層、掃描模式核心與 `robot.yaml` 契約
- **新增檔案**：
  - `world/fw_world/omniperception_store.py`：三層解析器（`FW_SIM_OMNIPERCEPTION_DIR` / `/opt/omniperception` → `LidarSensor` 套件 → 主機／容器按需拉取一次 + SHA-256 校驗 + 原子寫入）。
  - `world/fw_world/lidar_patterns.py`：純 NumPy 實作 `StaticRayPattern`（`grid` 含非對稱 FOV、`hdl64`、`vlp32`、`os128`、`bpearl`）、`RollingRayPattern`（7 款 Livox，共享唯讀 cache）、`GridOriginPattern`（`height_scanner`）。
- **修改檔案**：
  - `world/fw_world/protocol.py`：新增 `check_lidar()` 並串入 `check_robot()`。
  - `extension/src/robot_yaml.ts` & `extension/src/shared/constants.ts`：新增對等的 `checkLidar()` 與允許的 `LIDAR_PATTERNS`。
  - `tests/fixtures/contract.yaml`：新增所有合法與非法 `lidar` 設定案例（確保 Python 與 TypeScript 報錯完全一致）。
- **驗收標準**：
  - 新增 `tests/test_lidar_patterns.py`（純 NumPy，含模擬 `.npy` 測試滾動環繞、reset 確定性、SHA-256 校驗失敗拒絕、所有 13 種 pattern 的射線數量／FOV 邊界／歸一化長度驗證）。
  - `scripts/check.sh` 100% 通過。

### Phase 2：雜訊管線、多起點 PointCloud2 與感測器生命週期整合
- **修改檔案**：
  - `world/fw_world/core/sensor_math.py`：新增 `perturb_ray_dirs()` 與 `apply_lidar_noise()`（固定 + 距離比例高斯雜訊、範圍裁切、隨機掉點）。
  - `world/fw_world/perception.py`：升級 `Lidar` 整合 `lidar_patterns`（`sample_rays()`, `ranges_to_points()`, `reset()`、`self_occlusion`、`noise`）。
  - `world/fw_world/core/ros_msgs.py`：`cloud_msg()` 改用 `lidar.ranges_to_points()` 支援 `height_scanner` 與滾動模式當幀射線。
  - `world/fw_world/core/sensor_sampler.py` & `world/fw_world/core/ros_bridge.py` & `world/fw_world/sensors.py`：於掃描後套用確定性雜訊、於 `reset()` 重置滾動游標與 RNG。
  - `world/fw_world/backends/mock/backend.py`：對接動態射線取樣。
- **驗收標準**：
  - 擴充 `tests/test_rayscene.py` 與 `tests/test_sensor_pipeline.py`：驗證 Livox 兩幀射線不同且 Reset 後與第一幀完全相同、驗證 `noise` 的統計均值／標準差／dropout 率與跨次重跑確定性、驗證 `height_scanner` 的 `PointCloud2` 局部座標轉換正確。

### Phase 3：Isaac / Genesis / MuJoCo 三後端 Raycasting 升級
- **修改檔案**：
  - `world/fw_world/rayscene.py` & `world/fw_world/raykernels.py`：
    - 抽離 USD 相關程式碼，讓 `WarpRayScene` 可接受任意靜態與動態機器人網格。
    - 升級 `cast` kernel 支援滾動表 `(table_len, offset, stride)`、`height_scanner`（`origins` + `align_mode`）、`self_occlusion`（`skip=-1`）與 GPU 角度擾動。
  - `world/fw_world/backends/genesis/backend.py`：
    - 提取 Genesis 實體碰撞網格與每步 link pose 建置 `WarpRayScene`；無 Warp 時自動退回 `gs.sensors.Raycaster`。
    - `world/requirements/genesis.txt` 與 `pyproject.toml`（`genesis` extra）評估加入 `warp-lang`。
  - `world/fw_world/backends/mujoco/backend.py`：
    - 支援滾動模式、`height_scanner`（`mj_ray`）與 `self_occlusion` 開關（含單體機器人快速路徑）。
- **驗收標準**：
  - 擴充 `tests/test_mujoco_backend.py` 與 `tests/test_genesis_backend.py`：實測 `self_occlusion: false` vs `true`（光線打穿 vs 打中自身車身）、`vlp32`、`height_scanner` 與模擬 Livox 滾動掃描。
  - 擴充 `tests/bench_lidar.sh` 加入 `mid360`（20k rays）與 `height_scanner` 在 Isaac / Genesis / MuJoCo 的單幀耗時與 RTF 基準。

### Phase 4：VS Code Extension、Docker 掛載與 CLI 拉取整合
- **修改檔案**：
  - `extension/src/shared/constants.ts` & `extension/src/docker.ts` & `extension/src/runtime/docker_runtime.ts`：
    - 定義主機共用套件快取路徑 `~/.local/share/fw_sim/packages/omniperception` 與容器內掛載點 `/opt/omniperception:ro`。
    - 啟動世界（Isaac / Genesis / MuJoCo）前，自動掃描 `world.yaml` 中機器人的 `robot.yaml`，偵測需要的 Livox 掃描檔並**自動按需拉取一次**（附進度通知與 SHA-256 校驗），再唯讀掛載進容器。
    - （若採用方案 B）於 `docker/Dockerfile.genesis`、`docker/Dockerfile.mujoco` 加入選配 `INSTALL_OMNIPERCEPTION` 預裝步驟（sparse-checkout + `pip install --no-deps -e`）。
  - `world/fw_world/authoring/cli.py`：新增 `fw-sim sensor fetch [mid360|...|all]` 與 `fw-sim sensor list` 指令，方便無 VS Code / CI / Docker 預熱使用。
  - `docs/quickstart.md` & `docker/README.md`：補齊新 LiDAR 型號、雜訊、自遮擋、快取位置與來源歸屬說明。
- **驗收標準**：
  - 擴充 `extension/test/unit.test.ts` 與 `extension/test/robot_yaml.test.ts` 驗證容器掛載參數、快取路徑映射與 `robot.yaml` 契約測試。
  - `extension/fw-sim-*.vsix` 打包體積**不增加任何 `.npy` 二進位檔**。

### Phase 5（已完成）
- **深度相機硬體預設與雜訊**：在 `kind: depth` 支援 `preset: d455 | oak_d`、`range_min`/`range_max` 與 `noise: { range, range_scale, dropout }`（對齊 OmniPerception `d455_depth_config.py` / `luxonis_oak_d_config.py`）。
- **MuJoCo GPU Warp 加速路徑**：在有 CUDA GPU 且裝有 `warp-lang` 時，自動將 MuJoCo 場景幾何（plane/sphere/capsule/ellipsoid/cylinder/box/mesh）轉入共用 `WarpRayScene`（CPU／無 Warp 自動退回原生 `mj_multiRay`）。
- **VS Code 擴充套件補完**：`Robots.applyNow()` 於 `rebuild_on_pause` 手動編輯 `world.yaml` 時同步預抓 Livox 掃描表，並新增命令面板指令 `fw sim: Download LiDAR Scan Patterns…`（`fwSim.downloadLidarPatterns`）。

---

## 6. 決策紀錄（已定案並全數實作）

1. **Docker 預裝 vs 主機共用快取**：採 **方案 A**（主機 `~/.local/share/fw_sim/packages/omniperception` 按需拉取一次 + SHA-256 校驗，`:ro` 掛載至所有容器的 `/opt/omniperception`，零 git 與 `.vsix` 膨脹）。
2. **Genesis 與 MuJoCo 加入 `warp-lang>=1.4`**：已加入 `world/requirements/{genesis,mujoco}.txt` 與 `pyproject.toml`，Isaac / Genesis / MuJoCo 共用 `fw_world.rayscene.RayScene`（無 Warp／無 CUDA 時各自安全退回原生 raycaster）。
3. **傳統旋轉式預設水平點數**：採用實用即時預設（`hdl64`/`vlp32`/`os128`: `1024`，`bpearl`: `360`），可透過 `samples:` 與 `downsample:` 覆寫。
4. **實作範圍**：Phase 1–5 全部完成。
