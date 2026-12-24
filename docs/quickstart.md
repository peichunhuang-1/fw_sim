# fw_sim 使用指南（世界端）

fw_sim 是一個 VS Code extension：它在 docker 裡跑 Isaac Sim headless，你把機器人放進去，fw 再用 `--target sim` 連進來。fw 端的用法請看 [fw 的 sim-quickstart](../../fw/docs/sim-quickstart.md)。

## 需要什麼

- Linux 和 docker。Isaac Sim 還要 NVIDIA GPU 與 NVIDIA Container Toolkit；MuJoCo 和 Genesis 沒有 GPU 也能跑，有的話由它畫畫面，快很多。
- 第一次使用 Isaac Sim 要下載映像，約 10 GB。

## 安裝

在要跑世界的那台機器的終端機執行一行（以 Remote SSH 工作時，用 SSH 視窗的終端機）。世界端的 Python 已經包在 `.vsix` 裡，不需要這個 checkout。版本號換成 [Releases](https://github.com/peichunhuang-1/fw_sim/releases) 上要裝的那一版：

```bash
V=0.2.0-rc.4; curl -fLO https://github.com/peichunhuang-1/fw_sim/releases/download/v$V/fw-sim-$V.vsix && code --install-extension fw-sim-$V.vsix --force
```

裝好後執行 **Developer: Reload Window**（或重開 VS Code）。

由原始碼打包：`scripts/package.sh fw-sim-dev.vsix`，再 `code --install-extension fw-sim-dev.vsix --force`。

開發時也可以不安裝：`code fw_sim/extension`，按 F5 開一個載入 fw sim 的新視窗。

在新視窗的活動列點地球圖示（fw sim），會看到 World、Robots、Views、fw launches 四個 view。

## 世界資料夾

世界是一個資料夾，根目錄有 `world.yaml`，描述 fw sim 在 Isaac Sim 裡建的東西：名字、physics 的步長、世界在地球上的位置、地面、光、物件與機器人。

- 用 VS Code 開這個資料夾（**File → Open Folder**），世界就屬於這個視窗。
- 沒有 `world.yaml` 的話，World view 會顯示 **Create a default world here**，建一份預設的，每一項都寫上預設值和說明。
- 機器人是機器人、世界是世界：機器人的 repo 放在 robots 資料夾（見「放機器人」），`world.yaml` 只用 robot.yaml 的 `name` 指它們，所以專案換一台機器也能用。
- 世界資料夾以唯讀方式掛在容器的 `/scene`。容器裡的世界只讀它；要改，就在 VS Code 裡改這份檔案。
- 世界只在**暫停或停止時**改變。
  - 世界跑著時存檔，修改不會套用，World view 會顯示「applies at the next pause」，暫停時就套用。
  - `name`、`physics_dt`、`geo_origin`、`ground`、`light` 要等下次 Start 才生效（會跳 Restart 提示）。
- 一台機器同時只跑一個世界。另一個視窗開了別的世界資料夾時，它會顯示「another folder's world is running」，要先停掉那個世界。

```yaml
fw_world: 1
name: yard
physics_dt: 0.002           # s，必須不大於 fw 圖裡最短的週期
geo_origin: { lat: 47.3977, lon: 8.5456, alt: 488.0 }   # 世界的 (0, 0, 0) 在地球上的位置（x 朝東、y 朝北、z 朝上），gps 用它換算
ground: true
light: 1000
objects:                    # 會碰撞的靜態方塊：box 是尺寸（m），position 是中心
  wall: { box: [0.2, 4, 2], position: [3, 0, 1] }
robots:                     # 實例名稱（ROS namespace）：robot 是 robot.yaml 的 name
  r1: { robot: rover, position: [0, 0, 0], yaw: 0 }
views:                      # 觀眾視角（見「觀眾視角」）：不是模擬的一部分，存檔就生效
  overview: { position: [-4, -4, 3], look_at: [0, 0, 0.5] }
  chase:    { follow: r1, mode: yaw, offset: [-3, 0, 1.5], smooth: 0.3 }
```

## 建世界：範本、模型、檢查

- **Create a world here** 可以選空白，或從範本開始：`room`（有家具的房間）、`street`（街道）、`warehouse`（倉庫）。範本會連同它用到的素材庫一起複製過來。
- **匯入模型**：在命令面板執行 **fw sim: Import 3D Asset File…**，選 `.glb`、`.gltf`、`.obj`、`.stl` 或 `.usd`。
  - 畫面上會出現模型的四個面，點選正面所在的那一格，再填上真實尺寸（例如高度 0.75 m）和擺放方式。
  - 匯入後會替每個 backend 各存一份模型：Isaac 用 USD，MuJoCo 和 Genesis 用 MJCF，其他用 glTF。
  - 每個素材都轉成正面朝 -Y、底部貼在 z = 0。
  - 第一次使用時會問你要不要安裝 authoring 環境（約 300 MB）。
- **一次匯入整套**：先下載 Kenney 的 zip，再執行 **Import an Asset Kit…**，挑對應的 preset，比例和分類會自動套用。
- **Poly Haven**：執行 **Get a Model from Poly Haven…**，用關鍵字搜尋，免費（CC0）模型會直接下載並匯入。
- **舊素材庫**：執行 **Upgrade Asset Library…**，把 v1 素材重做成 v2（每個 backend 一份模型，並補上尺寸、四面圖和擺放方式）。
- **world.yaml 的寫法**：
  - `position: [x, y]` 只寫兩個數字時，高度會自動算出來。
  - `on: desk` 讓物件放在桌面上。
  - `static: false` 加上 `mass` 的物件可以被機器人推動；整個 `group` 寫 `static: false` 就當成一整塊移動。
  - 門、窗、抽屜用 `joint:`，例如 `joint: { type: hinge, at: [-0.45, 0, 0], range: [0, 110] }`（`hinge` 是鉸鏈，用角度；`slide` 是滑軌，用公尺）。寫法和範例見 [spec/conventions.md](../spec/conventions.md) 的 What moves。模型檔（URDF、USD、MJCF）自帶的關節也會動。
  - `layout:` 用一行描述一整條路、一排樹、一個有門的房間或一片貨架，詳見 [spec/layout.md](../spec/layout.md)。
- **檢查**：
  - 每次存檔都會在 Problems 面板列出問題：物件重疊、卡進牆裡、機器人出生點被擋住、浮在空中，或素材不存在。
  - **Draw World as a Picture…** 不必開模擬器就能畫出俯視圖或等角圖，有問題的物件會用紅框標出。
  - **Load-Test World…** 會把世界放進 MuJoCo 跑一秒，回報掉下去、飛走或爆開的物件。
- **World Editor**：
  - 素材正面那一側會畫一條粗線。
  - 選一個物件後，可以用 Snap to wall 讓它背貼最近的牆。
  - Shift+點選多個物件，可以對齊或平均分布。
  - Repeat in a row 會把一個物件變成一整排，並寫成 `layout: along:`。
- **給 AI 助手**：
  - 執行 **Set Up the fw-sim MCP Server**，會在資料夾裡寫出 `.mcp.json`。Claude Code 之類的工具讀到它，就能自己列素材、匯入、檢查和畫圖。
  - 不用 MCP 的話，可以在終端機用 `fw-sim` CLI：先跑 `pip install -e .[authoring]`，再用 `fw-sim guide` 查看步驟。

## 啟動與停止

1. 如果 World 顯示 *no image*，先按 **Pull the image**。後端是 MuJoCo 或 Genesis（`fwSim.backend`）時，image 是在本機 build 的（裡面有 ROS 2 Humble，主機不用裝 ROS），第一次要幾分鐘；目前只支援 Ubuntu。
2. 按 World 標題列的 ▶ **Start**。看到 *running*、狀態列顯示 `sim 1.00×` 就好了，約 30 秒。**第一次打開視角時要編譯 shader，需要好幾分鐘**：這段時間世界停著、不回應任何要求，World、狀態列和視角的 panel 都會寫 *compiling shaders*，按下的 Pause 或 Reset 等編完才生效。中途按 Stop 的話，下次啟動會接著編。
3. 標題列還有 ⏸ 暫停、↺ Reset（見下方）、⟳ 重啟、■ 停止，以及顯示 log。

## 設定（Settings → fw sim）

| 設定 | 說明 |
|---|---|
| `fwSim.rosDomainId` | **必須和 fw 端相同**。留空時沿用本機的 `ROS_DOMAIN_ID`，沒有的話是 0。 |
| `fwSim.rmw` | 預設 `rmw_cyclonedds_cpp`，也要和 fw 端相同（fw 0.3 起預設也是 Cyclone DDS：Humble 的 Fast DDS 在多個行程同時結束時可能崩潰）。 |
| `fwSim.rtf` | 1 是即時；0 是盡可能快。 |
| `fwSim.smoothViews` | 預設關。Isaac 的 lockstep 下，機器人有相機時讓視角更流暢，見「觀眾視角」。下次 Start 生效。 |
| `fwSim.cpuThreads` | 預設 1：Isaac 閒著的 worker 執行緒會空轉，每條約佔 0.6 顆核心，而世界不需要它們。shader 還沒編完以前（第一次使用，或換了 Isaac 的 image），啟動時會自動用 8 條來編譯。 |
| `fwSim.viewPort` | 預設 47820：觀眾視角串流用的 port，從這個開始共 8 個，一個打開的 panel 用一個（見「觀眾視角」）。 |

改了設定要重啟世界才會生效（會跳出提示）。世界本身的東西（名字、physics 的步長、`geo_origin`、地面、光、物件、機器人）在 `world.yaml`，不在設定裡。

## 放機器人

機器人是一個資料夾，根目錄有 `robot.yaml`（範例：`fw_sim/examples/rover`）。

1. 世界跑著也可以放：機器人和物件只在暫停時改變，所以會先自動暫停（右下角會說），放好後按 Resume 繼續。
2. 在 **Robots** 按 **+**，選那個資料夾。
3. 輸入實例名稱，預設是 `r1`。它就是 ROS namespace：topic 是 `/r1/<sensor>` 和 `/r1/<actuator>/cmd`。
4. 機器人寫進 `world.yaml` 的 `robots:`，放在 y 軸上第一個空位（1 m 一格），之後每次 Start 都照它放。位置、朝向可以直接改 `world.yaml`。按 🗑 從世界和 `world.yaml` 移除。
5. 暫停時加入的機器人，在繼續後的第一步建好它的感測器；其他機器人留在原地。

機器人的 repo 一定要放在固定的 robots 資料夾 `~/.local/share/fw/assets/robots` 底下，不用設定（命令 **fw sim: Open the robots folder** 會在檔案管理員打開它，不存在時先建立）。例如放 `~/.local/share/fw/assets/robots/franka`、`~/.local/share/fw/assets/robots/amr`：
- 世界啟動時，會把這個資料夾以唯讀方式掛載到 `/robots`，所以機器人在世界裡的路徑是 `/robots/<name>`。fw 的開發容器也掛同一個資料夾到同一個路徑，兩邊不用設定。
- 系統碟空間不夠時，把 `~/.local/share/fw/assets` 換成指向大硬碟的 symlink。環境變數 `FW_ASSETS_DIR` 可以改用別的資料夾（測試用；fw 也認它）。
- **資料夾名稱必須和 robot.yaml 的 `name` 相同**（`franka/robot.yaml` 裡要寫 `name: franka`），不同的話匯入會被拒絕。
- 在 repo 裡改了 robot.yaml 或 URDF 之後，暫停世界、按 ⟳ **Reload** 就會用新的內容，不用重啟。
- **不在 robots 資料夾裡的機器人不能匯入**（也不會複製進世界）：請把它複製或移到 robots 資料夾。`world.yaml` 裡的機器人在 robots 資料夾找不到時，Start 會被擋下並說是哪一台。
- 一個世界裡，同一個 robot 名稱只能來自一個資料夾。同一個資料夾放好幾個實例（r1、r2）沒有問題。
- 世界在容器裡是用另一個使用者執行的，所以 robots 資料夾和機器人的檔案要讓其他使用者讀得到（robots 資料夾本身 fw sim 會自動開放；機器人的資料夾一般的 repo 預設就可以，不行的話 `chmod -R o+rX <資料夾>`）。

每個資源旁邊會標示「已建好」或「not built yet」。fw 只能綁定已建好的資源。

### 共用的機器人與世界（Shared robots & worlds）

`~/.local/share/fw/assets` 底下的 `robots/` 和 `worlds/`，每個機器人、每個世界都是自己的 git repo，大檔（mesh、貼圖、USD）用 Git LFS。側邊欄的 **Shared robots & worlds** 管理它們，不用開世界資料夾，沒有 GPU 的電腦也能用。需要 `git` 和 `git-lfs`（Ubuntu：`sudo apt install git git-lfs`），缺少時這一區會提示。

- **取得**：在 Robots 或 Worlds 那一行按按鈕：
  - **Clone from Git…**：輸入 URL，可指定 branch、tag 或 commit。LFS 不用先設定，clone 下來的就是真正的檔案。
  - **Import from a folder…**：選 Copy（原資料夾不動）或 Move。沒有 git 的資料夾會變成 repo（`main` 分支、預設的 `.gitattributes`、第一個 commit）；本來就是 repo 的會連歷史一起帶進來；submodule 或 worktree 會 clone 成獨立的 repo，沒 commit 的修改留在原處。
  - **Create a shared world…**：直接在 `worlds/<名字>` 建一個世界。
- **資料夾名稱必須等於 `robot.yaml`／`world.yaml` 的 `name`**，不符合的會標成 not valid。
- **每一行**顯示 branch（或 detached 的 commit）、未 commit 的檔案數、↑ 要推的、↓ 要拉的 commit 數，沒有 remote 時顯示 local only。
- 點**世界**會在新視窗打開它並啟動；點**機器人**打開它的 `robot.yaml`，按 **+** 加進目前的世界。
- 右鍵選單：Fetch、Pull（只做 fast-forward：有未 commit 的修改或兩邊歷史分岔時會拒絕，請用 git 自己 merge）、Push、Set the remote URL…、Commit changes…、Discard changes…（問兩次）、Switch branch, tag or commit…、History…、Tag…、Delete…。標題列的按鈕可以一次 Fetch 全部。
- **Delete**：每一行右邊的垃圾桶按鈕（右鍵選單也有），只刪這台電腦上的資料夾，不動 remote。按下先確認一次，接著向 remote 查詢現況（最多等 20 秒）；remote 已有全部內容就直接刪除，否則列出會失去的東西，再確認一次：未 commit 的修改、remote 沒有的 commit（所有本地 branch）、stash、沒有 remote 或不是 git repo（這是唯一的一份）、remote 連不上而無法比對、目前的世界正在用它。
- GitHub Free 的 LFS 每月 10 GiB 儲存加 10 GiB 下載，用完時 Push 或 Clone 的錯誤會直接說明。

### 範例 rover 有什麼

| 名稱 | 種類 | topic | 說明 |
|---|---|---|---|
| `imu` | imu | `/r1/imu` | 200 Hz，理想 IMU（沒有雜訊），靜止時加速度讀 (0, 0, 9.81) |
| `joints` | joint_state | `/r1/joints` | 每個 physics step 一次（500 Hz），四個輪子 fl、fr、rl、rr |
| `odom` | odometry | `/r1/odom` | 50 Hz，`odom` 的原點是機器人第一次出現的位置 |
| `gps` | gps | `/r1/gps` | 5 Hz，NavSatFix，`gps_link` 在世界中的位置加上高斯雜訊（水平 0.5 m、垂直 1 m），用 `world.yaml` 的 `geo_origin` 換算成經緯度 |
| `front` | camera | `/r1/front`、`/r1/front/camera_info` | 10 Hz，64×48 rgb8，水平視角 90°（見下面的「相機的內參」）。stamp 是畫面那一刻的模擬時間 |
| `lidar` | lidar | `/r1/lidar` | 10 Hz，一圈 360 點的 PointCloud2（只有打到東西的點，在 `lidar_link` 的座標裡）。預設 `pattern: grid`；另支援 Livox 非重複滾動掃描、旋轉式型號、Height Scanner、雜訊與自遮擋（見下方「LiDAR 模式、雜訊與自遮擋」） |
| `wheels` | joint_velocity | `/r1/wheels/cmd` | 輪速（rad/s），下一步生效，維持到下一筆命令 |
| `base` | base_twist | `/r1/base/cmd` | 直接給車身速度（運動學）；送全 0 會停下並放開，輪子才推得動 |
| `base_link` | truth | `/r1/truth/base_link` | 每步一次，真值 pose 與速度（`world` → `base_link`） |

### LiDAR 模式、雜訊與自遮擋

> 完整的 `robot.yaml` 設定範例、所有型號參數表、Height Scanner 對齊模式、深度相機預設與離線快取管理，請見 [感測器教學（sensors-guide.md）](./sensors-guide.md)。

`robot.yaml` 的 `kind: lidar` 預設為均勻格線（`pattern: grid`），也整合了 [OmniPerception](https://github.com/aCodeDog/OmniPerception) 的掃描模式與雜訊參數，四個後端語意一致：

- **掃描模式（`pattern:`）**：
  - `grid`（預設）：均勻球面格線，支援對稱（`fov`、`vertical_fov`）或非對稱（`horizontal_fov_min`/`max`、`vertical_fov_min`/`max`）、`channels`、`samples`、`scan: true`（單層改送 `LaserScan`）。
  - **Livox 非重複滾動掃描**：`mid360`、`avia`、`horizon`、`hap`、`mid40`、`mid70`、`tele`。每幀沿實測掃描序列滾動推進，Reset 時歸零確保 lockstep 可重現；可用 `downsample: 2` 降低每幀點數。掃描表存放在本機共用快取 `~/.local/share/fw_sim/packages/omniperception`（不進 git／`.vsix`），首次啟動世界或放機器人時會自動下載並驗證 SHA-256（亦可從 VS Code 命令面板執行 **fw sim: Download LiDAR Scan Patterns…**，或手動跑 `fw-sim sensor fetch mid360`／`fw-sim sensor list`），並唯讀掛載至所有容器的 `/opt/omniperception`。
  - **傳統旋轉式型號**：`hdl64`（Velodyne HDL-64，64 線 -24.9°–2°）、`vlp32`（Velodyne VLP-32 非均勻 32 線）、`os128`（Ouster OS-128）、`bpearl`（RoboSense RS-Bpearl 360°×90° 補盲），皆可用 `samples` 與 `downsample` 覆寫。
  - **Height Scanner（`pattern: height_scanner`）**：平行向下地形掃描網格，參數有 `size: [lx, ly]`、`resolution`、`offset: [x, y]`、`height`、`direction`、`align: yaw | full | world`（預設 `yaw`，隨航向轉動但不受車身俯仰傾斜影響）。
- **自遮擋（`self_occlusion:`）**：預設 `false`（光線穿透自己這台機器人）；設為 `true` 時，自身連桿碰撞形狀會遮擋 LiDAR（Isaac、Genesis Warp 與 MuJoCo CPU/Warp 一致生效）。
- **由誰算**：小的掃描都在 CPU 上算，大的才用 GPU；Isaac 與 Genesis 用 Warp，MuJoCo 用自己的光線。界線與實測耗時見 [感測器教學第 5 節](./sensors-guide.md#5-各後端支援矩陣與由誰計算)。
- **雜訊模型（`noise:`）**：皆為確定性亂數（每次 Reset 從頭開始，可重現）：
  - `range`：固定高斯測距標準差（m）；`range_scale`：隨距離線性增加的標準差係數（$\sigma = \text{range} + \text{range\_scale} \cdot d$）。
  - `angle`：射線角度高斯擾動標準差（度）；`dropout`：隨機掉點機率 $[0, 1)$。

### 相機的內參

robot.yaml 的 `camera` 與 `depth` 都是理想的針孔相機（沒有畸變），三個後端 render 出來的投影都一樣：

- `width`、`height`：像素，預設 640×480。
- 視野二選一，不能同時寫：
  - `fov: 70`：水平視角（度，1–170），預設 90；像素是正方形，主點在影像中心。
  - `intrinsics: { fx: 458.6, fy: 457.3, cx: 367.2, cy: 248.4 }`：像素為單位，和 CameraInfo 的 K 一樣；`cx`、`cy` 省略時是影像中心。要模擬某一台真的相機，就把它標定出來的 K 寫在這裡。
- 相機固定在 `frame` 那個 link 上，跟著它一起轉（包括車身傾斜）。link 的 +x 是光軸，+y 是影像的左邊，+z 是上面。
- 每張影像都會一起發 `<topic>/camera_info`：`K` 就是上面的內參，`D` 全為 0（plumb_bob），`frame_id` 是 `frame`。fw 那邊的 SLAM（例如 ORB-SLAM3）應該從 `camera_info` 讀內參，不要另外寫死一份。
- depth 是 32FC1，沿光軸的距離（m）；沒打到東西或超出有效測距的像素是 inf。
- `kind: depth` 另支援硬體預設、測距裁切與確定性雜訊：
  - `preset: d455`（RealSense D455：480×270、水平視角 87°、預設測距 0.2–15 m）或 `preset: oak_d`（Luxonis OAK-D：480×270、水平視角 72°、預設測距 0.7–12 m）；`width`、`height`、`fov`、`intrinsics`、`range_min`、`range_max` 皆可個別覆寫。
  - `range_min`、`range_max`：有效深度範圍（m），超出範圍的像素回傳 `inf`。
  - `noise: { range, range_scale, dropout }`：確定性高斯深度雜訊（$\sigma = \text{range} + \text{range\_scale} \cdot d$）與隨機掉點機率 $[0, 1)$（掉點輸出 `inf`）。
- 沒有 fw 連進來（沒有 ROS 訂閱者）時，相機一樣按自己的 rate 拍，panel 照樣看得到。

範例 rover 的 robot.yaml 也有 `hardware:`（輪半徑 60 mm、輪距 0.34 m、輪子最高 30 rad/s）。這一段是機器人的硬體參數，由機器人的作者命名，每項有 `value`、`unit`、`doc`：
- 數字一定要有單位，單位只能是 m cm mm rad deg s ms kg m/s rad/s rpm N N*m A V Hz，或 1（無單位）；數字的 list 整串共用一個單位。
- bool 與字串不能有單位。
- 匯入時會檢查；世界原樣轉給 fw（`/fw_sim/world` 的 `instances[].hardware`），fw 再自己換算單位。

要在場景裡放障礙物（例如讓 lidar 和相機有東西可看），寫在 `world.yaml` 的 `objects:`（會碰撞的靜態方塊）。

## 觀眾視角（Views）

**Views** 列出可以看的畫面，點一下就在旁邊開一個 panel：

- `world.yaml` 的 `views:`：觀眾自己的相機，不是機器人的感測器，不發 ROS topic，fw 也看不到。
  - 固定的：`{ position: [x, y, z], look_at: [x, y, z] }`，座標是世界的。
  - 自由的：固定的再加 `free: true`，世界跑著時（暫停也可以）可以在它的 panel 上用滑鼠移動。
    - 拖曳：繞著 `look_at` 轉；右鍵或 Shift 拖曳：平移；滾輪：拉近拉遠；雙擊：回到 `world.yaml` 的位置。
    - 移動後的位置不會寫回 `world.yaml`，世界停止、或 `world.yaml` 改了這個視角時，就回到 `world.yaml` 的位置。
  - 跟著機器人的：`{ follow: r1, mode: yaw, offset: [-3, 0, 1.5], look_at: [0, 0, 0], smooth: 0.3 }`。
    - `offset` 與 `look_at` 在被跟隨的座標裡，預設是機器人的根 link，`link: cam_link` 可以換成別的 link。
    - `mode: yaw` 只跟位置和航向，畫面保持水平；`full` 整個跟著 link 轉；`world` 只跟位置。
    - `smooth` 是平滑的時間常數（模擬時間的秒）。
  - 兩種都可以加 `fov`：水平視角，單位是度，預設 70。
  - Views 標題列的 **+**（Add a view…）會幫你寫一個進 `world.yaml`，每一項都寫出來，方便直接改。
- 機器人的 camera 與 depth（`r1/front`）：顯示它拍的那一張（和 ROS 發出去的是同一張），世界不會為它多 render；只有暫停中、或 lockstep 還沒有 fw 連進來時，打開它會 render 一張，讓你看到現在的畫面。
  - 小的影像會放大整數倍。
  - depth 用假色顯示：近的藍、遠的紅。

只有 panel 看得到的時候，世界才 render 那個視角。關掉 panel，或切到別的分頁讓它被蓋住，世界就不再 render；再看到它時會重新打開。

- `world.yaml` 的 `views:` 在世界跑著時存檔就生效，因為它不是模擬，不用等暫停。
- realtime 時，視角會讓路給模擬：世界跑得比 `fwSim.rtf` 慢的話，視角就降低 fps，從 30 開始，最高 60、最低 5。機器人有相機時，fps 只會是相機 render 格子的整數倍（例如 20 Hz 的相機：20、40、60），所以一次跳一格；某一格跟不上，會先停在下一格，過一陣子再試。剛打開一個視角時，模擬會停頓一次約 0.2 秒。
- lockstep 時，視角只在模擬時間的格子上 render。機器人有 5 Hz 以上的相機時，視角只跟著相機的 render 一起更新，所以開不開視角，相機影像發出的步與拍攝的時刻都一樣（像素不保證：RTX 每次跑本來就略有不同）。
  - 打開 `fwSim.smoothViews`（Isaac）：視角在相機的 render 之間也 render，每秒約 40 次（牆上時間，取相機格子的整數倍）。相機影像仍在同一步發出、拍的是同一刻，像素的差異也和預設時開著視角差不多，開著視角時模擬慢一些、GPU 用得較多（實測 diffbot：視角 18 → 33 fps，RTF 0.89 → 0.83，GPU 24% → 45%）。
- panel 照每張畫面拍攝的時刻播放，把網路的忽快忽慢攤平；點右下角的數字，`smoothing` 是為此多等的時間（最多 100 ms）。用滑鼠移動視角時不等，直接顯示最新的一張。
- 暫停時，畫面停在暫停的那一刻。打開或修改視角、或場景有變動時才 render，沒有變動就完全不 render。用滑鼠拖曳自由視角時，暫停中也約 30 fps 更新，放開後就停。
- 解析度跟著 panel 大小，在 640×360、960×540、1280×720 之間選。
- 畫面是在 GPU 上編碼的 H.264（NVENC），透過 RTSP 從 `127.0.0.1:47820` 起的 port 送進 VS Code。
  - 只有 panel 開著時才有串流；資料走一條本機 TCP 連線，不會廣播，也不經過網路卡。
  - port 聽在所有介面上，所以同一個區網的人知道 port 也能連上看（只能看，不能控制）。

### Isaac 的 render 成本

Isaac 用 RTX 光線追蹤 render，畫面比 MuJoCo、Genesis 的 OpenGL 光柵化擬真得多，但每一張都貴得多，瓶頸在 GPU。

- 機器人相機與觀眾視角各自的畫質：相機用 DLSS Quality（約 2/3 解析度 render 再放大），觀眾視角用 DLSS Performance（約一半）。觀眾視角是給人看的，開不開、開幾個都不會改變相機的影像。
  - 實測（room_world、RTX 5070 Ti，960×540 視角加兩台 752×480、20 Hz 相機）：視角 60 fps，相機影像約晚 30 ms 拿到。
  - 相機改原生解析度會稍微銳利一點，但 GPU 會滿、開始掉幀，對 SLAM 更糟。要改的話是 `world/fw_world/backends/isaac/cameras.py` 的 `CAMERA_DLSS`。
- 相機越多越慢，大致是線性的：每台 752×480 的相機每次 render 約多 4 ms GPU，成本跟像素數成正比。20 Hz 時大約 10 台以後 realtime 跟不上，RTF 會低於 1。
- 開著觀眾視角時，每次 render 都會把所有相機一起畫（Isaac 沒辦法只畫該拍的那幾台），所以相機多時，視角會被 Pacer 降到 40 或 20 fps。相機本身的 rate 不受影響。
- panel 詳細資訊裡 Isaac 的 `render N ms CPU` 只是呼叫 render 的 CPU 時間；GPU 是在後面非同步做的，真正的成本要看 `nvidia-smi` 的 GPU 使用率。

## 在 fw 那邊連進來

在 fw 的視窗，圖的最外層寫：

```yaml
robots:
  rover: { kind: rover }    # kind 是 robot.yaml 的 name
```

然後用 Sim 執行（`fw launch --target sim`）。fw 會在世界裡找 `rover` 這種機器人；只有一台時就直接用它。有好幾台時，在同一項寫出實例：`rover: { kind: rover, instance: r1 }`，或用 `fw launch --instance r1`。綁定的名稱就是上表的名稱（例如 block 的 `sim: { imu: imu }`）。

機器人只寫在 `robots:`。圖的 `sim:` 只放世界的設定（`mode`、`step_timeout`）；舊寫法 `sim: { robot: rover }` 與 `sim: { instance: r1 }` 在 fw 是錯誤，訊息會寫出 `robots:` 該怎麼寫。圖有 `sim:`，或有 block 綁定到世界時，才有 sim target。

舊的圖也能重新連上：實例名稱和機器人名稱在世界重啟後都不會變，因為 `world.yaml` 的機器人每次 Start 都用同一個名字放回去。

## Reset

按 World 標題列的 ↺ **Reset**：
- 世界會先通知 fw 的每個框停下，等它們回覆 ready（最多 10 秒）。
- 接著把所有機器人放回原本的位置並靜止，清掉維持中的命令，時間從 0 重新開始。
- 最後通知 fw 重新開始。fw 的框會自己重新 activate，不用重新 launch。

## lockstep

世界沒有 mode 的設定：它照連進來的 fw 圖的 mode 跑。fw 的圖除了上面的 `robots:`，寫上 `sim: { mode: lockstep }`，launch 連上時世界就切到 lockstep，從第 0 步重新開始（如同 Reset：機器人回到放的位置，時間從 0 開始）。之後世界每一步都等 fw 的每個框處理完才前進，所以結果和電腦快慢無關。

- **沒事的步不用等**：這一步沒有感測資料，也沒有哪個框到了該做事的時間（`PERIOD`、watchdog 等），世界就直接往下走，到有事的那一步才通知 fw（最久隔 0.1 秒模擬時間）。結果和每一步都等一樣，只是快：物理 500 Hz、感測和控制都是 50 Hz 時，來回只剩五分之一。沒寫 `rate` 的感測每個物理步都要發，就每一步都得等；`truth` 有人訂閱時才算。有三分之一以上的步只是為了這種感測在等時，世界的 log 會說一次是哪個感測、最多能省幾成，滑鼠停在狀態列的 `sim` 上也看得到：不需要每一步都有的話，在 robot.yaml 給它 `rate`。
- 沒寫 mode 的圖是 realtime。realtime 的圖連上 lockstep 的世界時，世界從目前的狀態切回 realtime。
- 已經有一個 launch 連在世界上時，另一種 mode 的 launch 會被拒絕（fw launches 顯示 *refused* 與原因），它的框不會啟動。
- lockstep 的 launch 結束時（它的框都停了），世界馬上從目前的狀態回到 realtime，不會停在那裡；要停在最後的畫面就按 Pause。框是被強制結束的（沒有通知世界），約 3 到 5 秒後才回到 realtime。
- **每一次 lockstep 的 launch 都從第 0 步開始**，不管隔多久再 launch。想從目前的狀態接著跑，就不要停掉 launch，用 Pause 和 Resume。
- 世界在等 fw 的時候（框還沒連上、已經結束，或一步處理超過 1 秒），World、狀態列和視角的 panel 會寫 *waiting for …* 和它在等誰。
- 世界開機時是 realtime。World view 的 Mode 一行顯示目前的 mode。

## 常見錯誤

| 現象 | 原因與處理 |
|---|---|
| fw 說找不到 `/fw_sim/world` | `ROS_DOMAIN_ID` 或 RMW 兩邊不同；或世界還沒到 *running*；或世界跑在沒有 `rclpy` 的本機 Python（log 有 `rclpy not found`），沒有上 ROS。 |
| fw 說實例不存在，或資源沒建 | 看 Robots 裡的實例名稱，以及資源是否已建好。 |
| fw launches 出現 *refused* | 展開它就能看到原因，例如 mode、ns 或 ros_distro 不符。 |
| 第一次打開視角很久沒畫面、CPU 滿載、顯示 *compiling shaders* | 正在編譯 shader，要好幾分鐘，每個 Isaac image 只會發生一次。等它編完就好。 |
| log 說 Isaac 在 GPU 上當掉，接著自己又啟動一次 | 主機記憶體零碎時，NVIDIA driver 偶爾在 Isaac 開機時配不到記憶體（多半是一天的第一次）。extension 會自動再啟動一次，通常就好了。常發生的話，啟動前先 `sudo sysctl -w vm.compact_memory=1`。 |
| 機器人匯入失敗 | 看 log。常見原因：robot.yaml 格式錯、`model` 指的檔案不在資料夾內。 |
| 跨電腦連不上 | 要在同一個網段；跨網段請設 `fwSim.discoveryServer`，fw 端也要設同一個。 |
| docker 沒有 nvidia runtime | 安裝 NVIDIA Container Toolkit。 |
| 世界幾乎不動、視角約 1 fps、顯示 *waiting for …*（lockstep） | 世界每一步都等 launch 的每個框。*it has ended*：那個框連上後又結束了（多半是啟動失敗），原因在 fw 的輸出；修好再重新 launch。*no hello yet*：框還沒連上。 |
| fw 說世界沒有換成圖的 mode | 另一種 mode 的 launch 還連在世界上：fw launches 會顯示這個框被 *refused* 與原因。先停掉那個 launch。 |
| 視角的 panel 一直顯示 connecting、或說 no free port | 47820 起的 8 個 port 被別的程式佔了（或另一個世界用了同一組）：改 `fwSim.viewPort`。 |
| realtime 時，控制迴圈覺得 `/clock` 忽快忽慢 | 滑鼠停在狀態列的 `sim` 上，會看到上一秒最慢的一步晚了多少（`… began 0.2 ms late`）。MuJoCo 通常不到 0.5 ms；Isaac 渲染時物理要等，所以大約就是一次 render 的時間，3–7 ms，相機越多越久。電腦的電源模式是「平衡」時，CPU 一閒下來就降頻，這個數字會大一些，可以換成「效能」再比較。要結果完全不受快慢影響，就用 lockstep。 |
| 視角的 fps 很低 | 世界跑不到 `fwSim.rtf`，視角讓路給模擬。panel 右下角顯示兩個量到的數字：`fps` 是每一秒牆上時間 panel 收到幾張；`Hz sim` 是每一秒模擬時間有幾張，用每張畫面的 stamp 算的。20 Hz 的相機在 realtime 時，`fps` 會在 19–21 之間跳（一秒牆上時間剛好落進幾張），`Hz sim` 是 20.0；模擬跑得比真實時間快或慢時，兩個數字就會不一樣。縮小 panel 會用較小的解析度。Isaac 上相機多時視角會降 fps，見「Isaac 的 render 成本」。 |

除錯時可以從外部檢查世界（各感測器的頻率、stamp、frame）。世界用 Cyclone DDS（fw 的預設），檢查的容器也要用它：`ros_client_image.sh` 印出裝了 Cyclone 的 `ros:humble-ros-base`（第一次會建置）：

```bash
docker run --rm --network host -e ROS_DOMAIN_ID=<id> -e RMW_IMPLEMENTATION=rmw_cyclonedds_cpp \
  -v $PWD/fw_sim:/s:ro "$(fw_sim/tests/ros_client_image.sh)" \
  bash -c 'source /opt/ros/humble/setup.bash; python3 /s/tests/check_world.py --show'
```

整條閉環（fw 讀 truth、驅動輪子往前 1 m）可以一個指令測完。它會開一個自己的測試世界，不會碰你的世界：

```bash
fw_sim/tests/check_fw_sim.sh <fw 的 checkout> s5
```
