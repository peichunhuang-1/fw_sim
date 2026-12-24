# 感測器教學：LiDAR 掃描模式、Height Scanner 與深度相機預設

本教學說明如何在 `robot.yaml` 設定 `fw_sim` 支援的所有進階 LiDAR 掃描模式（整合自 [OmniPerception](https://github.com/aCodeDog/OmniPerception)）、自遮擋、確定性雜訊與深度相機硬體預設，並涵蓋 Livox 掃描表快取管理與各後端由誰計算。

整體世界操作與啟動流程請先參閱 [使用指南（quickstart.md）](./quickstart.md)。

---

## 1. 快速上手：完整 `robot.yaml` 範例

以下是一台同時掛載 **Livox Mid-360**、**地形 Height Scanner** 與 **RealSense D455 深度相機** 的機器人設定，可直接改寫成自己的 `robot.yaml`：

```yaml
fw_robot: 1
name: my_quadruped
model: urdf/robot.urdf

sensors:
  # 1) Livox Mid-360 非重複滾動掃描（10 Hz，降採樣 2x -> 每幀 10,000 點，開啟自身遮擋與雜訊）
  lidar:
    kind: lidar
    frame: lidar_link
    rate: 10
    pattern: mid360
    downsample: 2
    self_occlusion: true
    noise:
      range: 0.01          # 固定測距標準差 1 cm
      range_scale: 0.002   # 隨距離線性增加（10 m 時額外 +2 cm）
      angle: 0.05          # 射線角度擾動標準差 0.05°
      dropout: 0.01        # 1% 隨機掉點

  # 2) 地形高程掃描（車身周圍 2.0 m x 1.6 m，解析度 10 cm，只跟航向轉動不受俯仰傾斜影響）
  terrain:
    kind: lidar
    frame: base_link
    rate: 20
    pattern: height_scanner
    size: [2.0, 1.6]
    resolution: 0.1
    offset: [0.2, 0.0]
    height: 1.5
    align: yaw

  # 3) RealSense D455 深度相機預設（480x270、fov 87°、0.2–15 m），外加確定性深度雜訊
  front_depth:
    kind: depth
    frame: cam_link
    rate: 15
    preset: d455
    range_max: 6.0         # 覆寫預設最大測距（15 m -> 6 m）
    noise:
      range: 0.005
      range_scale: 0.004
      dropout: 0.02

actuators:
  base: { kind: base_twist }

truth: [base_link]
```

> 不認得的 `kind`（例如為較新版 fw_sim 寫的機器人）只會略過那個感測器或致動器：匯入時顯示警告，世界的 log 也會列出，其餘照常建立。`fw_robot` 可以是 `1` 或 `2`；用到舊版（0.2.0 之前）不認得的種類時請寫 `2`，舊版才會說明版本不符。
>
> 所有新增欄位都是選填的：原本只寫 `kind: lidar` 或 `kind: depth` 的既有 `robot.yaml` 完全相容，行為不變。
>
> `frame` 省略時，感測器在和它同名的連桿上；模型裡沒有這個連桿時，在機器人的底座上。

---

## 2. LiDAR 掃描模式（`kind: lidar`）

`pattern:` 決定射線的分佈方式，省略時預設為 `grid`。除 `grid` 搭配 `scan: true` 發布 `sensor_msgs/LaserScan` 外，其餘模式皆發布位於 `frame` 座標系的 `sensor_msgs/PointCloud2`（僅包含有效命中點）。

### 2.1 `pattern: grid`（均勻格線，預設）

適合 2D 雷射掃描儀或自訂均勻多線 LiDAR：

- **2D 單層雷射（發布 `LaserScan`）**：
  ```yaml
  scan_2d:
    kind: lidar
    frame: laser_link
    rate: 15
    channels: 1
    samples: 720
    fov: 270           # 水平 -135° ~ +135°
    range_min: 0.12
    range_max: 12.0
    scan: true         # 僅 channels: 1 且 pattern: grid 可設為 true
  ```
- **非對稱 3D 視野**（例如只掃前方與偏下方）：
  ```yaml
  front_3d:
    kind: lidar
    frame: lidar_link
    rate: 10
    channels: 16
    samples: 180
    horizontal_fov_min: -60
    horizontal_fov_max: 60
    vertical_fov_min: -25
    vertical_fov_max: 5
  ```
  > `fov` 與 `horizontal_fov_min`/`max` 二選一；`vertical_fov` 與 `vertical_fov_min`/`max` 二選一，不可同時指定。

---

### 2.2 Livox 非重複滾動掃描

直接採用 OmniPerception 實測掃描序列（`.npy` 射線方向表），每幀沿循環游標前進，因此連續多幀會自然累積出高密度點雲（與真實 Livox 特性一致）。**按下 Reset 或切換 lockstep 時，游標會歸零，確保每次重跑 bit-exact 可重現。**

| `pattern` | 每幀預設點數 | 水平視野 | 垂直視野 | 預設測距（m） | 掃描檔大小 |
|---|---:|---:|---:|---:|---:|
| `mid360` | 20,000 | 360.0° | 59.0° | 0.1 – 70 | ~6.4 MB |
| `avia` | 24,000 | 70.4° | 77.2° | 0.1 – 200 | ~7.7 MB |
| `horizon` | 24,000 | 81.7° | 25.1° | 0.1 – 200 | ~7.7 MB |
| `hap` | 45,300 | 120.0° | 25.0° | 0.1 – 200 | ~8.4 MB |
| `mid40` | 24,000 | 38.4° | 38.4° | 0.1 – 200 | ~3.2 MB |
| `mid70` | 10,000 | 70.4° | 70.4° | 0.1 – 90 | ~3.2 MB |
| `tele` | 24,000 | 14.5° | 16.1° | 0.1 – 200 | ~7.7 MB |

- **調整點雲量**：
  - `downsample: 2`（正整數）以跨步方式將每幀點數減半（例 `mid360` 20,000 → 10,000），適合多台機器人或高頻率降低 ROS 傳輸負擔。
  - `samples:` 可直接覆寫每幀取樣數（例如 `samples: 8000`）。
- **限制**：Livox 模式不可設定 `channels`、`fov`、`vertical_fov` 或 `scan: true`。

---

### 2.3 傳統旋轉式多線型號

內建四款常見機械旋轉式 LiDAR 的實測仰角分佈（不需下載 `.npy` 檔）：

| `pattern` | 線數（Channels） | 預設水平取樣（`samples`） | 垂直仰角範圍 | 預設測距（m） | 說明 |
|---|---:|---:|---:|---:|---|
| `hdl64` | 64 | 1024 | -24.9° ~ +2.0° | 0.5 – 120 | Velodyne HDL-64E 雙區塊仰角 |
| `vlp32` | 32 | 1024 | -25.0° ~ +15.0° | 0.4 – 100 | Velodyne VLP-32C 非均勻線束（近水平密集） |
| `os128` | 128 | 1024 | -22.5° ~ +22.5° | 0.3 – 120 | Ouster OS1-128 均勻 128 線 |
| `bpearl` | 32 | 360 | 0° ~ +90° | 0.1 – 30 | RoboSense RS-Bpearl 360°×90° 補盲雷達 |

可用 `samples` 與 `downsample` 覆寫水平解析度：

```yaml
top_lidar:
  kind: lidar
  frame: lidar_link
  rate: 10
  pattern: vlp32
  samples: 512         # 32 x 512 = 16,384 點／幀
```

---

### 2.4 `pattern: height_scanner`（地形高程掃描網格）

適合四足、人形與越野機器人的局部地形感知（elevation mapping / RL 觀測）：從感測器上方一塊規則 2D 網格平行向下（或自訂方向）發射射線，並自動將命中點轉回 `frame` 座標系發布為 `PointCloud2`。

| 參數 | 預設值 | 說明 |
|---|---|---|
| `size` | `[1.6, 1.0]` | 網格長寬 `[lx, ly]`（m，沿局部 X、Y） |
| `resolution` | `0.1` | 格點間距（m）；格點數為 `(floor(lx/res)+1) × (floor(ly/res)+1)` |
| `offset` | `[0.0, 0.0]` | 網格中心相對於 `frame` 的平面偏移 `[ox, oy]`（m） |
| `height` | `1.0` | 射線起點高出 `frame` 的高度（m），避免起點低於高處台階 |
| `direction` | `[0.0, 0.0, -1.0]` | 射線方向向量（自動歸一化），預設垂直向下 |
| `align` | `yaw` | 網格對齊模式（見下方說明） |
| `range_min` / `range_max` | `0.0` / `20.0` | 有效測距範圍（m） |

#### `align` 三種模式怎麼選？

- `yaw`（**預設，最常用**）：網格跟著機器人的航向角（yaw）轉動，但**忽略車身的 roll 與 pitch**，永遠維持水平投影、垂直向下打到地面，即使爬坡或機身晃動也不會歪斜。
- `full`：網格完全固定在 `frame` 連桿上，隨 roll / pitch / yaw 一起旋轉。
- `world`：網格固定對齊世界座標軸，只跟隨 `frame` 平移。

---

### 2.5 自遮擋（`self_occlusion`）與測距盲區

- **`self_occlusion: false`（預設）**：光線穿透機器人自身的連桿碰撞幾何，只量測環境與其他機器人，適合單純做導航／SLAM 測試。
- **`self_occlusion: true`**：機器人自身的碰撞形狀（如車殼、機械臂、支架、腿部）會遮擋 LiDAR 光線。
  - 若感測器裝在車身正上方或支架旁，設定合適的 `range_min`（盲區下限）可模擬真實 LiDAR 的近距盲區；命中距離小於 `range_min` 的光線會回傳無效（`inf`／不輸出點），**不會穿透障礙物打到背面**。

---

### 2.6 LiDAR 確定性雜訊（`noise:`）

所有雜訊都由實例與感測器的名稱決定的確定性亂數產生，每次 Reset 從頭開始（所以 Reset 或 lockstep 重跑的結果完全一樣）：

```yaml
noise:
  range: 0.01          # 固定高斯測距標準差（m），>= 0
  range_scale: 0.002   # 距離比例係數，>= 0；總標準差 sigma = range + range_scale * d
  angle: 0.05          # 射線方向切平面等向高斯角誤差標準差（度），>= 0
  dropout: 0.01        # 隨機掉點機率 [0, 1)，掉點變成 inf（不進 PointCloud2）
```

加完雜訊後若測距超出 `[range_min, range_max]`，該點會自動被濾除（`inf`）。

---

## 3. 深度相機預設、測距與雜訊（`kind: depth` / `kind: camera`）

`camera` 與 `depth` 皆支援硬體 `preset:`；`range_min`、`range_max` 與 `noise` 僅適用於 `kind: depth`。

### 內建硬體預設

| `preset` | 預設解析度 | 預設水平 `fov` | 預設深度範圍（`kind: depth`） | 對應硬體 |
|---|---|---|---|---|
| `d455` | 480 × 270 | 87.0° | 0.2 – 15.0 m | Intel RealSense D455 |
| `oak_d` | 480 × 270 | 72.0° | 0.7 – 12.0 m | Luxonis OAK-D |

- 使用 `preset` 時，仍可個別覆寫 `width`、`height`、`fov`（或改寫 `intrinsics`）、`range_min`、`range_max`。
- 若同時寫 `fov` 與 `intrinsics` 仍會報錯（兩者互斥）。

### 深度雜訊與有效範圍（僅 `kind: depth`）

```yaml
rgbd_color:
  kind: camera
  frame: cam_link
  rate: 15
  preset: d455

rgbd_depth:
  kind: depth
  frame: cam_link
  rate: 15
  preset: d455
  range_min: 0.3       # 覆寫為 0.3 m（小於 0.3 m 輸出 inf）
  range_max: 8.0       # 覆寫為 8.0 m（大於 8.0 m 輸出 inf）
  noise:
    range: 0.005       # 固定深度標準差 5 mm
    range_scale: 0.004 # 隨距離線性增加（sigma = range + range_scale * d）
    dropout: 0.02      # 2% 像素隨機掉點為 inf
```

深度影像為 `32FC1`（單位 m），超出 `[range_min, range_max]` 或掉點的像素皆為 `inf`。在 Isaac Sim 後端中，掛在同一個 `frame`、同解析度／內參／畸變／DLSS 的 `camera` 與 `depth` 會自動共用同一組 USD Camera 與 Render Product，且深度雜訊與裁切直接在 GPU Warp 上計算。

### 鏡頭畸變與渲染模式（`distortion` / `dlss`，適用於 `kind: camera` 與 `kind: depth`）

- **`distortion:`**：在 Isaac Sim 中透過 RTX 原生光線追蹤 `OmniLensDistortion` schema 成像（無需 2D 後處理超採樣，並同步寫入 ROS 2 `CameraInfo.distortion_model` 與 `d`）：
  - `model: plumb_bob`（預設，4 或 5 係數 `[k1, k2, p1, p2(, k3)]`）
  - `model: rational_polynomial`（8 或 12 係數 `[k1, k2, p1, p2, k3, k4, k5, k6(, s1..s4)]`）
  - `model: equidistant`（OpenCV 魚眼，4 係數 `[k1, k2, k3, k4]`）
- **`dlss:`**（選填，`performance` | `balanced` | `quality` | `auto`，預設 `quality`）：Stereo / VIO 等對次像素銳利度敏感的相機可單獨設為 `dlss: auto`（原生解析度）；輔助視角可設 `performance`。

```yaml
front_fisheye:
  kind: camera
  frame: cam_link
  rate: 20
  width: 640
  height: 480
  fov: 120
  dlss: auto
  distortion:
    model: equidistant
    d: [-0.02, 0.005, -0.001, 0.0002]
```

---

## 4. Livox 掃描表快取與離線管理

Livox 7 款掃描表合計約 43 MB，**不會**放進 git 或 `.vsix`，而是以本機單一共用快取存放：

- **主機預設路徑**：`~/.local/share/fw_sim/packages/omniperception/scan_mode/*.npy`
- **環境變數覆寫**：`FW_SIM_OMNIPERCEPTION_DIR=/custom/cache/path`
- **容器內掛載路徑**：啟動 Isaac / Genesis / MuJoCo 容器時自動唯讀掛載至 `/opt/omniperception`
- **完整性驗證**：每次下載皆鎖定上游 commit `a1059ae3ffb91ebea2854f8633a28027a0477d1c` 並進行 SHA-256 校驗與原子寫入。

### 三種取得方式

1. **自動按需下載（推薦）**：在 VS Code 啟動世界、匯入／重新載入機器人，或在暫停時套用 `world.yaml` 變更，擴充套件會自動偵測機器人所需的 Livox 型號，只下載缺少的檔案並顯示進度條（可取消）。
2. **VS Code 命令面板手動預載**：按 `Ctrl+Shift+P` 執行 **fw sim: Download LiDAR Scan Patterns…**，勾選想先下載的型號（預設已勾選尚未快取的項目）。
3. **命令列工具（無 VS Code / CI / Docker 預熱）**：
   ```bash
   # 查看所有 Livox 型號快取狀態與路徑
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor list

   # 下載單一或多個型號
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor fetch mid360
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor fetch mid360 avia

   # 一次預先下載全部 7 款（適合離線部署前準備）
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor fetch all
   ```
   > 若工作站完全離線，只要將另一台有網路機器上的 `~/.local/share/fw_sim/packages/omniperception` 整個目錄複製過來（或用 `FW_SIM_OMNIPERCEPTION_DIR` 指向共用 NFS／資料夾），即可直接使用。

---

## 5. 各後端支援矩陣與由誰計算

| 功能 | Isaac Sim | Genesis | MuJoCo | Mock |
|---|---|---|---|---|
| `grid`（含非對稱 FOV / `scan: true`） | Warp（CPU／GPU） | Warp（CPU／GPU） | CPU `mj_multiRay`；超過 32768 條射線用 GPU Warp | 支援（全 `inf`） |
| 7 款 Livox 滾動掃描（零拷貝） | Warp（CPU／GPU） | Warp（CPU／GPU） | 同上 | 支援（推進游標） |
| 旋轉式預設（`hdl64`/`vlp32`/`os128`/`bpearl`） | Warp（CPU／GPU） | Warp（CPU／GPU） | 同上 | 支援 |
| `height_scanner`（`yaw`/`full`/`world`） | Warp（CPU／GPU） | Warp（CPU／GPU） | 同上 | 支援 |
| `self_occlusion: true / false` | 支援 | 支援 | 支援 | N/A |
| LiDAR / Depth 確定性雜訊 | 支援 | 支援 | 支援 | 支援 |
| Depth `preset: d455 / oak_d` 與測距裁切 | 支援 | 支援 | 支援 | 支援 |

### 由誰算，一次掃描多久

- **Isaac、Genesis**：都由 Warp 算。射線數加上會動的三角形數（機器人與能動的物件）少時用 CPU，多時用 CUDA GPU，沒有 GPU 就一律用 CPU。界線在 Genesis 是 16384：不開 CUDA 就省下約 300 MB 顯存和 200 MB 記憶體。Isaac 反正已經在用 CUDA，界線是 1024，只看哪邊快。
- **MuJoCo**：32768 條以內用它自己的 CPU 光線，在另一條執行緒上算，不佔物理步的時間；超過才交給 GPU 上的 Warp（要有 CUDA GPU 和 `warp-lang`，一載入就多佔約 340 MB 記憶體）。

下表是一台 rover 加 8 個箱子的實測（毫秒／次，桌機 CPU 與 RTX 5070 Ti）。粗體是 MuJoCo 和 Genesis 會用的那一種：

| 掃描 | 射線數 | MuJoCo 自己的光線（CPU） | Warp（CPU） | Warp（GPU） |
|---|---|---|---|---|
| `samples: 360` | 360 | **0.015** | **0.056** | 0.084 |
| `height_scanner`，41 × 41 | 1681 | **1.2**（平行光線要一條一條問） | **0.090** | 0.084 |
| 16 × 360 | 5760 | **0.089** | **0.26** | 0.087 |
| `mid360` | 20000 | **0.30** | 0.68 | **0.099** |
| `hdl64` | 65536 | 0.77 | 2.5 | **0.11** |

> **升級既有的本機 venv 或 Docker 映像以啟用 Warp**：`world/requirements/genesis.txt` 與 `world/requirements/mujoco.txt` 已加入 `warp-lang>=1.4`。若你使用的是舊版已建好的環境，重新執行 **fw sim: Prepare / Pull simulator environment**（或在對應 venv 執行 `pip install "warp-lang>=1.4"`）即可。沒有 `warp-lang` 時，MuJoCo 用自己的 CPU 光線（`mj_multiRay`），Genesis 沒有 LiDAR 資料，log 會說明原因。

### 在本機跑 LiDAR 基準測試

```bash
# 依序實測 1x360、16x360、32x1024、mid360 (20k)、height_scanner (41x41) 與 8 台機器人併發
tests/bench_lidar.sh
```

---

## 6. 常見問題排解

| 問題現象 | 原因與處理方式 |
|---|---|
| `Livox scan table 'mid360.npy' not found` | 本機尚未快取該掃描表，或容器未掛載 `/opt/omniperception`。請執行 **fw sim: Download LiDAR Scan Patterns…** 或 `fw-sim sensor fetch mid360`；離線環境請設 `FW_SIM_OMNIPERCEPTION_DIR`。 |
| `scan: true requires pattern: grid and channels: 1` | `sensor_msgs/LaserScan` 只支援單層均勻角度格線；Livox／多線型號／`height_scanner` 請維持預設（發布 `PointCloud2`）。 |
| `self_occlusion: true` 時下方出現一片空洞（全 `inf`） | 射線打到車身且距離小於 `range_min`（盲區）。若希望看到車身遮擋點，請調小 `range_min`（例如 `0.02`）；若要避開車身遮擋，將 `self_occlusion` 改為 `false` 或墊高 `lidar_link`。 |
| `height_scanner` 爬坡時高度歪斜 | 確認 `align` 是否被改成 `full`；需要水平投影請使用預設 `align: yaw`。 |
| 編輯 `robot.yaml` 改了感測器參數但世界沒變 | 先暫停世界，在 Robots 清單對該機器人按 ⟳ **Reload**（或重啟世界）。 |
| Genesis log 出現 `uses pattern 'mid360', which requires warp-lang` | 該 Genesis 環境尚未安裝 `warp-lang`。請重建 Genesis 環境或執行 `pip install "warp-lang>=1.4"`。 |
