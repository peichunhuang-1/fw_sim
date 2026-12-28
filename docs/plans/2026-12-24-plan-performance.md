# 計畫：效能（記憶體、速度、抖動）

> 狀態：**第一輪完成**（2026-12-24，branch `perf/leaner-worlds`）。第 5 節是下一輪可以做的，還沒開始。
> 之後在 `perf/smoother-views` 改善了視角：滑鼠移動到看見畫面 116 → 51 ms（realtime）、154 → 44 ms（lockstep），Isaac 的 lockstep 可以用 `fwSim.smoothViews` 讓視角到每秒約 40 次。接下來的視角工作在[輕量視角的計畫](2026-12-24-plan-light-views-and-moving-objects.md)。
> 2026-12-25，同一個 branch：Isaac 的物理步快一倍（第 3 節最後一列）。第 1 節的 Isaac 數字是在這之前量的。
> 目標：記憶體 ÷5、速度 ×10、抖動 ÷10。第 1 節是每一項實際到哪裡。
> 測試環境：32 核、60 GB RAM、NVIDIA RTX 5070 Ti（16 GB）、Linux 7.0；Isaac Sim 6.1.0、MuJoCo 3.17、Genesis 1.4.5、ROS 2 Humble、Cyclone DDS。

---

## 1. 結果

`main` 和這個 branch 在同一台空著的機器上輪流跑，取中位數。沒有另外寫的，機器人都是 [examples/rover](../../examples/rover)；物理 500 Hz。

| | `main` | 現在 | |
|---|---|---|---|
| **記憶體** | | | 目標 ÷5 |
| MuJoCo，一台 rover | 555 MiB | 196 MiB | ÷2.8 |
| Genesis，一台 rover | 1680 MiB | 1318 MiB | ÷1.3 |
| Genesis，顯示記憶體 | 1150 MB | 276 MB | ÷4.2 |
| Isaac，一台 rover | 6.42 GiB | 5.70 GiB | ÷1.1 |
| **一步的時間** | | | 目標 ×10 |
| MuJoCo，一台 rover，全速 | 190 µs | 28 µs | ×6.8 |
| MuJoCo，8 台 | 890 µs | 150 µs | ×5.9 |
| MuJoCo，lockstep，感測和控制 50 Hz（`policy`） | 199 µs | 32 µs | ×6.3 |
| MuJoCo，lockstep，每一步都有資料 | 246 µs | 122 µs | ×2.0 |
| Genesis，一台 rover，全速 | 1010 µs | 267 µs | ×3.8 |
| Genesis，8 台 | 2680 µs | 529 µs | ×5.1 |
| **`/clock` 晚到，最慢的 1 %** | | | 目標 ÷10 |
| MuJoCo，一台 rover | 1.04 ms | 0.20 ms | ÷5.2 |
| MuJoCo，加上 640×480 的彩色和深度相機 | 2.51 ms | 0.25 ms | ÷10 |
| MuJoCo，機器很忙（`crowded`） | 4.3 ms | 約 1 ms（每次 0.05～1.7） | 約 ÷4 |
| Genesis，一台 rover | 1.67 ms | 0.64 ms | ÷2.6 |
| Isaac，一台 rover | 5.69 ms | 2.21 ms | ÷2.6 |
| Isaac，兩顆 752×480 的相機加一顆 mid360 | 8.23 ms | 4.31 ms | ÷1.9 |
| **處理器**（佔一顆核心） | | | |
| MuJoCo，一台 rover，realtime | 14 % | 4 % | ÷3.6 |
| Isaac，一台 rover | 54 % | 37 % | ÷1.5 |

「`/clock` 晚到」是另一個 process 裡的訂閱者收到 `/clock` 時，比它該到的時間晚多少，也就是控制器感受到的抖動。

**變差的：**

- Genesis 的啟動 6.9 → 8.9 秒，因為要載入 CPU 版的核心。
- Isaac 的影像晚 1 ms 到（時間戳之後 56.2 → 57.2 ms），應該是因為它改在另一條執行緒上發布，而走步的執行緒這時正忙著趕上進度。如果用 `/clock` 去減時間戳，會看到 48 → 54 ms，這是因為時鐘不再停下來等渲染。

**沒有到的目標，和原因：**

- **記憶體 ÷5**：MuJoCo 剩下的 190 MiB 裡，MuJoCo 和 OpenGL 驅動約 70 MiB，第一顆相機再加約 66 MiB，其餘是 Python、NumPy、ROS 2。Isaac 剩下的幾乎都是 NVIDIA 自己的（第 4.2 節）。
- **速度 ×10**：MuJoCo 的一步 28 µs，其中 14 µs 是物理本身，單一個世界最多再快一倍。再往上只能一次跑很多個世界（第 5 節第 1 項）。
- **Isaac 的抖動**：剩下的就是一次渲染，一顆相機約 3 ms、兩顆約 4 ms。Kit 只能在主執行緒渲染，物理也在那裡。

## 2. 怎麼量

| 工具 | 量什麼 |
|---|---|
| [tests/bench_backends.sh](../../tests/bench_backends.sh) | 整個世界，含 ROS 2 和一個訂閱者：啟動、記憶體、處理器、一步的時間、每步晚多少、`/clock` 晚到多少。`--tree` 換成另一個版本的世界來比 |
| [tests/bench_parts.py](../../tests/bench_parts.py) | 每步都會跑的零件，一個一個量 |
| [tests/bench_world.py](../../tests/bench_world.py) | 已經在跑的世界，Isaac 也可以 |
| 狀態列的提示、`status` 和 `tick` 的 `late_ms` | 使用中的世界：這一秒最慢的一步晚了多少 |
| `npm run bench`（`extension/`） | 擴充功能這一邊：world.yaml、資產庫、控制通道 |

情境裡有兩個是為了這次加的：`crowded` 把世界擠在 4 個被別的程式佔滿的核心上；`policy` 是 lockstep、感測和控制都是 50 Hz，也就是強化學習訓練好的策略實際跑起來的樣子。比較兩個版本的步驟在 [CONTRIBUTING.md](../../CONTRIBUTING.md) 的「How fast」。

## 3. 做了什麼

| 原本的問題 | 改法 | 效果 |
|---|---|---|
| 一步有一半的時間在 `rclpy.spin_once`（每次都重建 wait set），三分之一在逐欄填訊息 | 每個訂閱直接取訊息；每步都發的訊息只序列化一次，之後把時間和數字寫進同一塊位元組（[ros_msgs.py](../../world/fw_world/core/ros_msgs.py) 的 `Repeated`） | MuJoCo 一步 174 → 41 µs |
| 畫相機和掃雷射時，物理停下來等 | 先把場景凍結（2 µs），再由另一條執行緒去畫（[renderer.py](../../world/fw_world/core/renderer.py)）。後端用 `draws_beside` 說自己能不能這樣做，目前是 MuJoCo | 有相機時 `/clock` 最慢的 1 % 晚 2.4 → 0.24 ms |
| MuJoCo 的雷射也要載入 warp 和 CUDA，340 MB | 32768 條以內由 MuJoCo 自己算，更大才載入 warp | 記憶體 551 → 193 MiB |
| 迴圈醒得晚：垃圾回收每輪 6 ms、執行緒輪流等 5 ms、Linux 把短睡眠延長 50 µs | 世界開好後的物件不再參與回收；兩個等待都調短（[common.py](../../world/fw_world/common.py) 的 `punctual`） | 最慢的 1 % 的步晚 35 → 9 µs |
| 機器很忙時，醒來要排隊 3 ms | 走步的執行緒向 Linux 要求最短的輪次 0.1 ms，不需要權限，也不多佔處理器（Linux 6.12 起） | `crowded` 最慢的 1 % 晚 4.3 → 約 1 ms |
| realtime 時，關節、IMU 和 `/clock` 都等這一步的圖算完 | 先發本體感測和 `/clock`，再畫圖。畫的還是同一步的場景，時間戳不變 | Isaac 的 `/clock` 最慢的 1 % 晚 4.7 → 2.8 ms，Genesis 2.7 → 0.54 ms |
| lockstep 每一步都要和 fw 來回一次 | 沒有資料、也沒有框要做事的步不通知 fw（`sim-protocol.md` 允許） | `policy` 一步 194 → 31 µs |
| Genesis 在 GPU 上走單一個世界，每步的固定成本比物理還多 | 預設改用 CPU，`--device cuda` 留給粒子和軟體 | 一步 1010 → 289 µs，而且沒有 NVIDIA GPU 也能跑 |
| Isaac 的雷射掃描排在同一步的渲染後面等 GPU | 先掃描，再渲染 | 兩顆相機加一顆 mid360：一次掃描 0.98 → 0.55 ms |
| Isaac 渲染完，走步的執行緒還要等影像從 GPU 回來，再發布出去 | 交給另一條執行緒。重置、編輯和 lockstep 的一步結束前都會等它（`settle`），所以 fw 看到的順序不變 | 兩顆 752×480 的相機：`/clock` 最慢的 1 % 晚 5.4 → 4.3 ms |
| Isaac 每次渲染都替沒人看的編輯器視窗多畫一張 1280×720 | 關掉它，也不載入用不到的 51 個擴充 | 記憶體 6.38 → 5.72 GiB，啟動 9.9 → 7.8 秒 |
| 小的雷射掃描也要排 GPU 的隊 | Genesis 和 Isaac 的小掃描改在 CPU 上算（[backends/base.py](../../world/fw_world/backends/base.py) 的 `CPU_WORK`） | Genesis 的一台 rover 不再需要 CUDA，顯示記憶體 1150 → 276 MB |
| 擴充功能每次看資產庫都重新解析所有 asset.yaml | 檔案沒變就用上次的結果 | 300 個資產 32 → 1.6 ms |
| Isaac 的一步約有一半不是物理：Isaac 包在外面的 Python，還有把每個姿態寫進 Fabric（RTX 從那裡畫圖） | 直接叫 PhysX 的 `update_simulation`，畫圖前才寫 Fabric（[physics.py](../../world/fw_world/backends/isaac/physics.py) 的 `render`）。什麼時候不能用，見第 6 節 | 一步（[bench_physics.sh](../../tests/bench_physics.sh)）：一台 rover 0.27 → 0.13 ms，16 台 1.34 → 1.00 ms；用 GPU 算物理時 1.69 → 1.55、2.37 → 2.02 ms。一台 rover 的世界跑 realtime，處理器從一顆核心的約 42 % 降到 34 % |

## 4. 量過之後不做的

### 4.1 試過、沒有好處或代價太高

| 想法 | 為什麼不做 |
|---|---|
| 提早把下一步算好，時間到再發 | fw 的命令會晚一步生效，換來的抖動只有幾十 µs |
| MuJoCo 的雷射全部交給 warp | 每次掃描快 0.2～1.1 ms，但它已經不在走步的執行緒上，快了也沒人感覺到，卻要多 340 MB |
| 只含 CPU 的 Genesis 映像（18 GB → 約 5 GB） | 粒子、軟體和之後的批次訓練都要 CUDA |
| 讓 Kit 在自己的執行緒渲染（`app.asyncRendering = true`） | 渲染其實還在主執行緒，只是多了一條空轉的執行緒，佔滿一顆核心。看起來快了兩成，是因為 CPU 不再降頻：旁邊放一個和 Isaac 無關的空轉程式，效果一樣（見第 5 節第 3 項） |
| 用設定關掉 Isaac 每步寫 Fabric（`physics.fabricUpdateTransformations`、`physics.fabricEnabled`） | 關掉前者，連 `force_update` 也寫不出姿態，影像會停在起點；關掉後者，暫停和繼續會失效。所以改用不寫 Fabric 的 `update_simulation`（第 3 節） |

### 4.2 Isaac 剩下的 5.7 GiB 是什麼

- 2.6 GB 是私有記憶體：其中 599 MB 是 NVIDIA `libcarb.cudainterop.plugin.so` 裡的一個固定陣列，約 1.3 GB 是啟動時建好的 RTX pipeline 和材質。
- 0.86 GB 是顯示驅動程式的映射。
- 其餘是函式庫和檔案的對應。

這些設定都試過，沒有效果：`persistent.rtx.modes.pt/minimal.enabled=false`、縮小上傳緩衝區和 UJITSO 快取、`multiGpu.enabled=false`、`MALLOC_ARENA_MAX=2`、`malloc_trim`。改 `rtx.reservedDescriptors` 或關掉 Aftermath 會讓 Isaac 開不起來。

所以不需要 RTX 畫質的時候，省記憶體的辦法是換後端：同一個 world.yaml 用 MuJoCo 開只要 190 MiB。

## 5. 下一輪

依「效果 ÷ 代價」排序。

| # | 做什麼 | 預期 | 代價和風險 |
|---|---|---|---|
| 1 | **一次跑很多個世界**：在現有後端外面包一層批次介面（fw 的 learning 計畫裡的 GPU batch），先接 Genesis 的 `n_envs` 或 MuJoCo Warp | 訓練的總步數多一到兩個數量級。單一世界已經到底，這是唯一還有 ×10 的地方 | 大。要先定好每個環境各自重置的介面。`--device cuda` 為此保留 |
| 2 | 可以選擇給容器 `SYS_NICE`，走步的執行緒用即時優先權 | `crowded` 的 1 ms 估計再少一個數量級 | 小。多給一個權限，所以要由使用者打開 |
| 3 | 電腦的電源模式不是「效能」時提醒使用者。平衡模式下核心一閒就降頻，下一步要等它升回來 | Isaac 的物理步 0.21 → 0.15 ms，`/clock` 最慢的 1 % 約少 1 ms（讓一顆核心保持忙碌量到的，還沒有直接量「效能」模式） | 小。只能提醒，設定是使用者的 |
| 4 | Isaac 渲染時物理照樣走步 | 抖動從 3～4 ms 降到 MuJoCo 的水準 | 大。Kit 一定要在主執行緒，所以要把走步搬出去。最乾淨的做法是混合後端：物理用 MuJoCo，Isaac 只負責畫，每張圖畫的是凍結的狀態（`draws_beside`） |
| 5 | Genesis 的啟動（現在 9 秒）：大多在載入編譯好的核心 | 約 3～5 秒 | 中。要看 Genesis 的快取格式 |

## 6. 不要退回去的

- `/clock` 之前不要加會等 GPU 的東西。GPU 閒著時會降頻，讀一次結果要 1.4 ms。
- Isaac 的相機照 [2026-12-11 的計畫](2026-12-11-plan-isaac-camera-rendering.md)：先送出全部 kernel，再送出全部複製，最後同步一次。[tests/check_render_latency.sh](../../tests/check_render_latency.sh) 要維持 +0.00 ms。
- Isaac 的 `update_simulation` 照場景自己的步長走，那是「每秒整數步」。步長對不上時，它會走長一點、短一點，或這次不走：`physics_dt` 不是整數分之一秒、某些頻率的浮點誤差（例如 82 Hz）、機器人的模型帶了自己的 `PhysicsScene`。[usd.py](../../world/fw_world/backends/isaac/usd.py) 的 `scene_steps` 說可以才用它，否則用照給定長度走的 `simulate`。升級 Isaac 後，[契約測試](../../tests/backend_contract.py)的 `test_a_step_is_as_long_as_the_world_says` 和 `test_isaac_draws_a_robot_where_it_is` 一定要過。
- lockstep 每個 epoch 的第 1 步一定要通知 fw。ROS 2 的時間 0 等於沒有時間，fw 每個框的週期從第一個不是 0 的時刻算起；少了它，框的時間會隨感測的頻率平移。[tests/check_fw_sim.sh](../../tests/check_fw_sim.sh) 的 `quiet` 用真的 fw 檢查這件事。
- 誰算參與、模式、重置、epoch 這些規則要改時，先改 [Launches.tla](../../tests/model/Launches.tla) 再改程式。之前有四個「兩邊永遠互等」的情況是它找到的，手寫的測試都沒想到。
- 後端要能在別的執行緒畫圖，才可以宣告 `draws_beside`。畫的是凍結的狀態，不是正在走的那一份。

## 7. 和之後的計畫

- **gamepad、`joint_pd`、新的 truth**：本體感測和 truth 都走同一條路（[robot_io.py](../../world/fw_world/core/robot_io.py)），新的種類照樣加一個產生訊息的函式。每步都發的，用 `Repeated` 就不會變慢。
- **強化學習**：`policy` 情境就是它的基準。機器人的感測都寫上 `rate`，lockstep 才能跳過中間的步。沒寫、而 fw 在那些步又沒有別的事時，世界會說是哪個感測（`unrated`）。
- **不同後端混用**：渲染端有自己的 `freeze`、`thaw`、`draws_beside`，混合後端的渲染器可以走同一條路。[tests/backend_contract.py](../../tests/backend_contract.py) 是新後端要先通過的測試，四個後端和一個 MuJoCo＋mock 的混合都跑它。剛體和軟體分在兩個引擎裡互相推擠，還是照 [2026-12-06 的計畫](2026-12-06-plan-sim-architecture-and-world-editor.md)不做。
