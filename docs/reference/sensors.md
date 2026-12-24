[fw_sim 文件](../README.md) › 參考

# 感測器

`robot.yaml` 裡 `kind: lidar`、`camera`、`depth` 的每個鍵。怎麼加進機器人見[設定 LiDAR 和深度相機](../guides/sensors.md)。

掃描模式整合自 [OmniPerception](https://github.com/aCodeDog/OmniPerception)，四個後端的語意一致。新的鍵都是選填的。

## LiDAR（`kind: lidar`）

`pattern:` 決定射線的分佈方式，省略時預設為 `grid`。除 `grid` 搭配 `scan: true` 發布 `sensor_msgs/LaserScan` 外，其餘模式皆發布位於 `frame` 座標系的 `sensor_msgs/PointCloud2`（僅包含有效命中點）。

### `pattern: grid`（均勻格線，預設）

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

### Livox 非重複滾動掃描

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

### 傳統旋轉式多線型號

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

### `pattern: height_scanner`（地形高程掃描網格）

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

### 自遮擋（`self_occlusion`）與測距盲區

- **`self_occlusion: false`（預設）**：光線穿透機器人自身的連桿碰撞幾何，只量測環境與其他機器人，適合單純做導航／SLAM 測試。
- **`self_occlusion: true`**：機器人自身的碰撞形狀（如車殼、機械臂、支架、腿部）會遮擋 LiDAR 光線。
  - 若感測器裝在車身正上方或支架旁，設定合適的 `range_min`（盲區下限）可模擬真實 LiDAR 的近距盲區；命中距離小於 `range_min` 的光線會回傳無效（`inf`／不輸出點），**不會穿透障礙物打到背面**。

### LiDAR 確定性雜訊（`noise:`）

所有雜訊都由實例與感測器的名稱決定的確定性亂數產生，每次 Reset 從頭開始（所以 Reset 或 lockstep 重跑的結果完全一樣）：

```yaml
noise:
  range: 0.01          # 固定高斯測距標準差（m），>= 0
  range_scale: 0.002   # 距離比例係數，>= 0；總標準差 sigma = range + range_scale * d
  angle: 0.05          # 射線方向切平面等向高斯角誤差標準差（度），>= 0
  dropout: 0.01        # 隨機掉點機率 [0, 1)，掉點變成 inf（不進 PointCloud2）
```

加完雜訊後若測距超出 `[range_min, range_max]`，該點會自動被濾除（`inf`）。

## 相機的內參（`kind: camera`、`kind: depth`）

robot.yaml 的 `camera` 與 `depth` 都是理想的針孔相機（沒有畸變），三個後端 render 出來的投影都一樣：

- `width`、`height`：像素，預設 640×480。
- 視野二選一，不能同時寫：
  - `fov: 70`：水平視角（度，1–170），預設 90；像素是正方形，主點在影像中心。
  - `intrinsics: { fx: 458.6, fy: 457.3, cx: 367.2, cy: 248.4 }`：像素為單位，和 CameraInfo 的 K 一樣；`cx`、`cy` 省略時是影像中心。要模擬某一台真的相機，就把它標定出來的 K 寫在這裡。
- 相機固定在 `frame` 那個 link 上，跟著它一起轉（包括車身傾斜）。link 的 +x 是光軸，+y 是影像的左邊，+z 是上面。
- 每張影像都會一起發 `<topic>/camera_info`：`K` 就是上面的內參，`D` 全為 0（plumb_bob），`frame_id` 是 `frame`。fw 那邊的 SLAM（例如 ORB-SLAM3）應該從 `camera_info` 讀內參，不要另外寫死一份。
- depth 是 32FC1，沿光軸的距離（m）；沒打到東西或超出有效測距的像素是 inf。
- 沒有 fw 連進來（沒有 ROS 訂閱者）時，相機一樣按自己的 rate 拍，panel 照樣看得到。

## 深度相機的預設、測距與雜訊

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

## 各後端支援什麼、由誰算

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

量自己的電腦：`tests/bench_lidar.sh`。
