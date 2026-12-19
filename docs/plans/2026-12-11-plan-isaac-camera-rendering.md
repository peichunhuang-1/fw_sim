# 計畫：Isaac Sim 多相機渲染與影像管線優化

> 狀態：**Phase 1（高優先級）已完成並完成基準測試與回歸驗證**（2026-12-11）；Phase 2（中優先級）與 Phase 3（中長期）列入後續路線圖。
> 測試環境：NVIDIA GeForce RTX 5070 Ti（16 GiB VRAM）、Isaac Sim 6.1.0（`nvcr.io/nvidia/isaac-sim:6.1.0`）、`fw_sim.kit` headless。

---

## 0. 背景與外部提案篩檢結論

2026-12-11 針對一份外部「Isaac Sim 高效能多相機模擬架構提案」逐項對照現有程式碼與實測數據進行審查，確認應**採納／拒絕／延後**的技術方向：

| 提案主張 | 審查與實測結論 | 決策 |
|---|---|---|
| 64 顆 720p RGB8 @ 30 FPS 頻寬估算「1.66 GB/s」 | **算術錯誤**：`1280×720×3 × 64 × 30 = 5.31 GB/s`（低估超過 3×）。 | 不採信其硬體與傳輸估算，以實測 `bench_cameras.sh` 為準。 |
| 畸變與魚眼丟給 Warp / OpenCV CUDA 2D 後處理 | **光學觀念錯誤**：RTX 本身是光線追蹤器，直接用 USD `OmniLensDistortion` schema 在 primary ray 階段成像幾乎零成本且原生支援 >180° 魚眼；2D 後處理無法表達 ≥180° 魚眼且有邊角拉伸模糊。 | **Phase 1 改走 RTX 原生 `OmniLensDistortionOpenCvPinholeAPI` / `FisheyeAPI`**。 |
| 單張渲染後用 Warp 模擬 Rolling Shutter / Motion Blur / 8-bit ISP | **物理觀念錯誤**：單張瞬時畫面缺乏時間維度，無法準確合成 rolling shutter / disocclusion motion blur；8-bit sRGB 已做 tone mapping 與截斷，無法正確做線性曝光與 shot noise。 | 拒絕偽後處理；真正的線性雜訊／曝光列為 Phase 2（需 HDR buffer 或 RTX 物理相機參數）。 |
| 同時引入 CUDA / Warp / NPP / OpenCV CUDA / Kornia / VPI | 過度堆疊依賴；`fw_sim` 已內建 Warp（`raykernels.py`、`viewkernels.py`），像素級後處理單靠 Warp 即可全包。 | **統一使用 Warp**（新增 `camkernels.py`）。 |
| 減少獨立 Render Product、影像留 GPU、消除 GPU→CPU→GPU 搬運 | **完全命中實際瓶頸**：基準測試證實 RGB-D 重複建了 2 個 RP、`pub/rnd` 在 4–8 顆 720p 與 16 顆 640×480 上超過光追本身、`CameraView` 有 CPU→GPU 回傳。 | **Phase 1 立即實作**。 |
| 透過 `OmniSensorAPI` / `omni:sensor:tickRate` 做多頻率渲染 | **Isaac Sim 6.1 實測踩坑**：`omni:sensor:tickRate = 5.0` 雖有節流實際像素更新，但 **`ReferenceTime` 仍隨主 render 格前進**（會將舊畫面打上新時間戳，破壞 ±0.00 ms 精度），且在 2 ms 物理步長下 `30 Hz` 相機因 1 步抖動漏幀 ~10%。 | **暫不啟用**，移入 Phase 2 持續追蹤上游修復或 `CameraSensor` 遷移。 |
| `TiledCameraSensor`（`isaacsim.sensors.experimental.rtx`） | 適合大量**同解析度、同頻率、無畸變衝突**的相機（如 ≥8–16 顆）；但有單一 session tile 解析度衝突與 `OmniLensDistortion` 裁切限制，需先看基準數據門檻。 | **列為 Phase 2**（現有單卡優化後 16 顆 640×480 已達 RTF 1.17）。 |
| `ViewportManager.optimize_render_products()` / 多 GPU | 僅在多 GPU 主機超過 16 顆高解析度相機時有效，單卡無作用。 | **列為 Phase 3**。 |
| `ovrtx` 獨立輕量 RTX Runtime | 目前為 0.4 pre-release 且脫離 Kit/PhysX，短期不適合取代現有 Isaac backend；但**極適合未來 Hybrid Mode（MuJoCo/Newton 物理 + 輕量 RTX 渲染）**。 | **列為 Phase 3**，銜接 `2026-12-06` 計畫 Step 2.4。 |

---

## 1. Phase 1（已完成）：基準測試與高優先級優化

### 1.1 新增多相機基準測試工具
- [tests/bench_cameras.py](../../tests/bench_cameras.py)、[tests/bench_cameras.sh](../../tests/bench_cameras.sh)：在隔離測試容器 `fw_sim_test`（port 47812、ROS_DOMAIN_ID 78）下量測 11 組情境（單相機、RGB-D + depth noise、`CameraView` RTSP、異頻相機、觀眾視角、4/8/16 顆 640×480、4/8 顆 720p 及即時 ROS 2 訂閱者吞吐與 P50/P95/P99 間隔）。

### 1.2 已落地改動
1. **同光軸 RGB + Depth 共用 `CameraTarget`（USD Camera + Render Product + `ReferenceTime`）**
   - [world/fw_world/perception.py](../../world/fw_world/perception.py)、[world/fw_world/sensors.py](../../world/fw_world/sensors.py)：依 `(frame_path, w, h, fx, fy, cx, cy, distortion, dlss)` 參照計數共用同一個 USD Camera 與 Replicator Render Product，RGB 與 Depth 直接同幀同步出圖、光追成本砍半。
2. **CUDA-resident Annotator + GPU Warp 後處理 + 批次 Kernel→DMA 排程 + 重用 ROS `Image`/`CameraInfo`**
   - 新增 [world/fw_world/camkernels.py](../../world/fw_world/camkernels.py)：在 GPU 上做 `rgba_to_rgb`（省下 25% PCIe 傳輸與 CPU strided slice）與確定性 `depth_process`（範圍裁切、高斯雜訊、掉點，`wp.rand_init(seed, tid)` 維持 lockstep 確定性）。
   - [world/fw_world/perception.py](../../world/fw_world/perception.py)、[world/fw_world/sensors.py](../../world/fw_world/sensors.py)、[world/fw_world/main.py](../../world/fw_world/main.py)：採 2-pass 排程——先批次提交全部相機的 Warp kernel、再批次提交全部 GPU→pinned host DMA，最後在預設 CUDA stream（`wp.get_stream("cuda:0")`）上做**單次 `wp.synchronize_stream`**，並直接 `np.copyto` 進重用的 `array.array("B")` / `sensor_msgs/Image`（同時優化 [world/fw_world/core/ros_msgs.py](../../world/fw_world/core/ros_msgs.py) 與 [world/fw_world/core/ros_bridge.py](../../world/fw_world/core/ros_bridge.py) 移除 `.tobytes()` 中介拷貝）。
   - [world/fw_world/views.py](../../world/fw_world/views.py)：`CameraView` 直接讀取 GPU 上的 `c.last_gpu` 餵給 `viewkernels`，徹底消除 `GPU → CPU → GPU` 回傳與 CPU 補 alpha。
   - 順手修正 [world/fw_world/main.py](../../world/fw_world/main.py) 中 `--render-dt`（`render_every`）原本排在 `publish()` 後導致 `shot_due` 漏收延遲 1–2 幀畫面的問題。
3. **原生 RTX 鏡頭畸變／魚眼與每相機可配置 DLSS**
   - [world/fw_world/protocol.py](../../world/fw_world/protocol.py)、[extension/src/robot_yaml.ts](../../extension/src/robot_yaml.ts)、[extension/src/shared/constants.ts](../../extension/src/shared/constants.ts)、[tests/fixtures/contract.yaml](../../tests/fixtures/contract.yaml)：新增選填欄位 `distortion: { model: plumb_bob | rational_polynomial | equidistant, d: [...] }` 與 `dlss: performance | balanced | quality | auto`（Python/TS 契約測試 100% 同步）。
   - [world/fw_world/perception.py](../../world/fw_world/perception.py) 依模型原生套用 `OmniLensDistortionOpenCvPinholeAPI` / `OmniLensDistortionOpenCvFisheyeAPI` 並寫入 `CameraInfo`。

### 1.3 實作過程中抓到的三個關鍵 GPU/CUDA 實證發現（避免日後踩回頭坑）
1. **絕不可在相機讀回呼叫 `wp.synchronize_device("cuda:0")`**：它會等背景中下一幀 RTX 光追整張算完，讓 `pub/rnd` 暴增 10–25 ms、GPU 利用率掉到 ~50%。必須使用 `wp.synchronize_stream(...)`。
2. **多相機不可交替提交 `[kernel_i, dma_i]`**：16 顆相機在同一 stream 上交替啟動 Compute 與 Copy Engine 會觸發 16 次跨引擎 handoff 等待（`sync = 14.42 ms`）；改為**先全部 `wp.launch`、再全部 `wp.copy`** 後 `sync` 驟降至 **`0.73–0.90 ms`（~16–20× 快）**。
3. **相機 kernel 必須排在預設 CUDA stream（`wp.get_stream("cuda:0")`）**：實測獨立高優先級 non-blocking stream（`priority=-1`）會搶先在 Replicator 預設 stream 把上一幀寫入 CUDA annotator 前讀走舊像素（`check_render_latency.sh` 抓出 `+100 ms` 延遲與 `15.7 ms` 抖動）；改回預設 stream + `synchronize_stream` 後，三種模式皆回到 **`+0.00 ms（spread 0.00 ms）`** 且維持同等吞吐。

### 1.4 基準測試前後對照（RTX 5070 Ti、Isaac Sim 6.1.0）

#### 全 11 組基準（Baseline，優化前）vs 核心情境最終實測（Final，預設 stream 2-pass 批次）

| 情境 | Baseline `rtf` (`rnd/s`) | Final `rtf` (`rnd/s`) | 吞吐變化 | Baseline `pub/rnd` | Final `pub/rnd` | `pub/rnd` 變化 | Baseline `rnd_ms` | Final `rnd_ms` | GPU%（前→後） | CPU%（前→後） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `rgbd1_480`（D455 RGB+Depth+noise） | 2.423 (48.5) | **3.173 (63.4)** | **+30.7%** | 3.60 ms | **2.12 ms** | **-41.1%** | 6.10 ms | **3.21 ms (-47.4%)** | 34.8% → 33.8% | 232% → **129%** |
| `rgbd1_view`（同上 + 雙 `CameraView`） | 2.323 (46.5) | **3.043 (60.9)** | **+31.0%** | 4.13 ms | **2.35 ms** | **-43.1%** | 6.10 ms | **3.20 ms (-47.5%)** | 35.6% → 34.5% | VRAM -102 MiB |
| `rgb4_720`（4× 720p @ 20 Hz） | 1.464 (29.3) | **2.040 (40.8)** | **+39.2%** | 13.48 ms | **4.39 ms** | **-67.4%** | 8.04 ms | **7.76 ms** | 69.8% → **95.4%** | 240% → 218% |
| `rgb4_720_sub`（4× 720p + ROS 訂閱） | 1.378 (27.6) | **1.892 (37.8)** | **+37.0%** | 15.18 ms | **6.23 ms** | **-59.0%** | 8.13 ms | **7.73 ms** | 65.6% → **88.4%** | 226% → **143%** |
| `rgb8_720`（8× 720p @ 20 Hz） | **0.990** (19.9) | **1.175 (23.5)** | **+18.7%** | 23.52 ms | **6.39 ms** | **-72.8%** | 11.64 ms | 21.28 ms* | 88.7% → **99.0%** | 253% → **131%** |
| `rgb16_640`（16× 640×480 @ 20 Hz） | **0.883** (17.7) | **1.167 (23.3)** | **+32.2%** | 19.18 ms | **6.83 ms** | **-64.4%** | 17.95 ms | **16.84 ms** | 77.8% → **95.7%** | 238% → **137%** |

*\* `rgb8_720` 的 `pub/rnd` 降 72.8% 後，CPU 不再餓死 GPU，RTX 5070 Ti 推滿至 99.0% 利用率，因此 `rnd_ms` 反映真實 GPU 背壓，但整體 `eff_ms` 仍從 `50.23 → 42.54 ms`，成功從不及即時（RTF 0.990）跨過即時門檻（RTF 1.175）；`rgb16_640` 同樣從 RTF 0.883 拉升至 1.167。`rgb4_720_sub` 的 Fast DDS UDPv4 即時傳輸達 **416.1 MB/s**（37.62 Hz/cam、零掉幀、P50 從 36.08 降至 26.37 ms、P99 從 47.86 降至 37.02 ms）。*

其他 5 組於 2-pass 批次測試的對照數據：`rgb1_640`（`pub/rnd` 2.27 → 1.96 ms）、`mixed_rate`（`pub/rnd` 2.50 → 1.86 ms，RTF 1.857 → 1.961）、`cam_plus_view`（`pub/rnd` 3.80 → 2.94 ms，RTF 1.000）、`rgb4_640`（`pub/rnd` 5.82 → 3.39 ms，RTF 1.932 → 2.168）、`rgb8_640`（`pub/rnd` 10.53 → 4.80 ms，RTF 1.373 → 1.632）。

### 1.5 驗證通過清單
- `scripts/check.sh`：TypeScript 91 項（含 `contract.yaml` 新規則）、Python 182 項全數通過。
- `tests/check_render_latency.sh`：on-demand、`--render-dt 0.002`、開觀眾視角三種模式，depth 與 lidar 皆為 **`+0.00 ms`（spread `0.00 ms`）**。
- `tests/check_views.sh`：雙觀眾視角、`CameraView`、縮放、暫停、reset 全數 PASS。
- 端對端新功能驗證（RGB-D 共用、GPU depth 雜訊/掉點、RTX 原生 `plumb_bob` 畸變與 `equidistant` 魚眼）：全部 PASS。

---

## 2. Phase 2（中優先級，視多相機擴展需求依序導入）

Phase 1 完成後，單卡 8 顆 720p 與 16 顆 640×480 的瓶頸已成功從 CPU 拷貝轉移回 **RTX 光追與多 Render Product 固定開銷**（GPU 利用率 95–99%）。下一步針對 16–32+ 顆相機與高擬真感測器模型的路線如下：

### 2.1 `TiledCameraSensor` 批次化（同規格多相機 ≥ 8–16 顆）
- **目標**：將同解析度、同頻率且無 `OmniLensDistortion` 衝突的相機分組，改以 `isaacsim.sensors.experimental.rtx.TiledCameraSensor` 共用單一 tiled render product，消除每顆獨立 RP 的管理與切換固定成本（目前 `rgb16_640` `rnd_ms` 16.84 ms、`rgb8_720` GPU 已滿載）。
- **前置與驗證條件**：
  1. 依實測避開單一 session 混用多種 tile 解析度的衝突限制；異質解析度或帶魚眼畸變的相機維持獨立 `CameraTarget`（混合共存）。
  2. 確認 `TiledCameraSensor` 取得單張 tile 與 `ReferenceTime` 對時行為，必過 `tests/check_render_latency.sh`。
  3. 順手清理 [world/fw_sim.kit](../../world/fw_sim.kit#L43-L47) 中未直接 import 的舊版 sensor extension（如已於 6.0 deprecated 的 `isaacsim.sensors.camera`），需要 `TiledCameraSensor` 時再掛載 `isaacsim.sensors.experimental.rtx`。

### 2.2 異頻相機獨立節流（Multi-Tick Rendering 追蹤）
- **痛點**：`mixed_rate`（1× 30 Hz + 3× 5 Hz）與「高頻 `Spectator` + 低頻機器人相機」目前仍會在每次 `RenderingManager.render()` 重畫全部 RP，導致低頻相機浪費 GPU 算力。
- **已知阻礙（Isaac Sim 6.1 實測）**：
  - `hydra_texture.set_updates_enabled(False)` 重新開啟後會導致所有 annotator 停止更新（見 `2026-11-28` 計畫 V3）。
  - `OmniSensorAPI` + `omni:sensor:tickRate` 雖能跳過低頻像素渲染，但 `ReferenceTime` 仍隨每次 `render()` 前進（破壞時間戳正確性），且在 2 ms 物理格點上對 30 Hz 相機會因 0.032 s < 1/30 s 漏幀 ~10%。
- **後續做法**：追蹤 Isaac Sim 6.2+ / `CameraSensor`（`isaacsim.sensors.experimental.rtx`）是否修復 multi-tick 的正確幀時間回報與非整除步長排程，或評估可安全 gating 單一 RP 渲染而不破壞其他 annotator 的官方 API。

### 2.3 高頻寬 ROS 2 傳輸最佳化（> 500 MB/s 門檻後導入）
- **現況基準**：Phase 1 後 `rgb4_720_sub` 在 Fast DDS UDPv4 loopback 已能零掉幀穩跑 **416.1 MB/s**（僅比無訂閱多 `1.84 ms`）。
- **何時啟動**：當系統擴展至 16+ 顆 720p @ 30 Hz（> 1.3 GB/s）或開啟大量多機 ROS 訂閱時：
  1. **`realtime` 模式非同步影像發布執行緒**：將 `np.copyto` + `rclpy.publish()` 移至背景執行緒（雙緩衝 pinned memory + CUDA event），不阻塞 `physics_step()` 主迴圈（`lockstep` 模式維持同步以保證 `sent` 與 `/clock` 順序）。
  2. **重新啟用 Shared Memory / 零拷貝傳輸**：容器啟動已有 `--ipc host`（[extension/src/docker.ts](../../extension/src/docker.ts#L118)），若解決容器 `uid 1234` 與主機使用者的 UID 對齊問題，即可移除 [world/fastdds_udp.xml](../../world/fastdds_udp.xml) 的純 UDP 限制，或改評估 CycloneDDS + Iceoryx / Zenoh。
  3. **薄層 C++ `rclcpp` publisher**：若 Python `rclpy` 序列化成為瓶頸，以薄層 C++ 擴充接手高頻寬影像與高頻 `truth`/`joint_state` 發布（不建議直接用 Isaac OmniGraph `ROS2CameraHelper`，因其不易對接 `fw_sim` 的 `ReferenceTime` 與 lockstep `sent` 協定）。

### 2.4 RTX 渲染品質檔位與進階感測器成像模型
- **渲染檔位**：
  - 評估調整 RTX Real-Time 2.0 參數（如 `/rtx/pathtracing/cached/retrace`）並搭配 ORB 特徵點／Stereo 匹配量化驗證，在畫質與 GPU 耗時之間找出最佳點。
  - 提供可選的 `MinimalRendering`（`RTX - Minimal`）世界設定檔，供不需要全域光影的大規模多機／RL 測試使用。
- **GPU Warp RGB 感測器雜訊與真實曝光**：
  - 在 `camkernels.py` 新增可選的確定性 RGB 感測器雜訊與暗角（vignetting）。
  - 若需真實曝光、動態範圍截斷與物理 Shot Noise / ISP 管線，應接入線性 HDR annotator（而非 8-bit sRGB `rgb`）或直接透過 USD Camera 物理曝光屬性（`fStop`、`exposure`、`shutterOpen`/`shutterClose`）控制。

---

## 3. Phase 3（中長期架構擴充）

### 3.1 多 GPU Render Product 分配（> 16 顆高解析度相機）
- 當單張 RTX GPU 達到 99% 滿載（例如超過 8 顆 720p @ 20–30 Hz）且部署於多卡工作站時：
  - 啟用 `--/renderer/multiGpu/enabled=true --/renderer/multiGpu/activeGpus="0,1,..."`。
  - 評估使用 `ViewportManager.optimize_render_products()` 或明確指派各相機群組的 GPU，搭配每張 GPU 各自的 Warp 後處理 stream，避免跨卡搬運，並監控 PCIe 頻寬與 VRAM 平衡。

### 3.2 `ovrtx` + `ovstage` 作為 Hybrid Mode 輕量 RTX 渲染後端
- 銜接 [2026-12-06-plan-sim-architecture-and-world-editor.md](./2026-12-06-plan-sim-architecture-and-world-editor.md#L200-L207) Step 2.4 的 **`HybridBackend`（例如 MuJoCo / Newton 物理 + RTX 渲染）**：
  - 目前以完整 Isaac Sim 6.1 容器充當純渲染器過重（~6 GiB RAM、熱啟動 20–30 秒）。
  - 追蹤 NVIDIA 嵌入式輕量 RTX SDK **`ovrtx` + `ovstage`**（目前 0.4 pre-release）；待 API 與 CUDA buffer 映射穩定後，PoC 以其取代完整 Kit 作為 Hybrid Mode 的獨立 `RenderEngine`。
