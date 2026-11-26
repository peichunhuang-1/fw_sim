# 計畫：fw_sim（套件 A，fw 模擬器協定的世界端）

> 狀態：2026-11-26 使用者確認架構與分期。S0 完成（見下方「S0 結果」），下一步是 S1。

## 契約

只靠 fw repo 的協定文件，不 `find_package(fw)`：

- 協定：`fw/fw/docs/reference/sim-protocol.md`（英文版在 `fw/fw/docs/en/reference/`），`proto: 1`、`fw_robot: 1`。
- 參考世界：`fw/fw/tools/fw_sim_mock.py`（rclpy）。這裡的 robot.yaml 檢查、`due()`、hello 檢查都照它的行為實作。
- 範例機器人：`examples/rover/robot.yaml`，從 fw 的 fixture 複製而來。另外補上 fixture 缺的 `urdf/rover.urdf`。

## 決定（2026-11-26）

1. **Isaac Sim 6.1.0**（`nvcr.io/nvidia/isaac-sim:6.1.0`，不需要登入就能 pull）。原本選 5.1，但 5.1 在 driver 595.84 上連官方的 headless 啟動都會在 RTX renderer（`librtx.scenedb`）裡 segfault，所以改用 6.1（使用者同意）。
2. **分工**：
   - extension（TypeScript）負責介面與 docker 管理：pull、啟動、停止、設定環境（ROS_DOMAIN_ID、RMW、discovery server、physics/render dt、rtf、額外的 env 與 docker 參數）、看 log。
   - 世界的邏輯全部在容器裡，用 Isaac 的 Python 執行（`world/fw_world`）。
   - 兩邊用本機的 TCP JSON-lines 溝通（`control.py`），extension 不需要 ROS。
3. **用 `docker cp` 把機器人 repo 送進容器**（`/fw_sim/robots/<name>-<hash>`），不必重啟 Isaac。
   - 代價：不會自動同步，所以提供 Reload 指令。
   - 容器刪掉後檔案就沒了，所以 extension 會記住匯入過的清單，每次 Start 時重新複製。
4. **base_twist 一律用運動學處理**：把 Twist 直接設成 root body 在 base frame 的速度，世界不需要知道機器人的運動學。要用物理方式驅動輪子，就在 fw 的圖上綁 `joint_velocity`。
5. 不另做 Dockerfile。直接用官方映像，世界的程式碼以唯讀方式掛到 `/fw_sim/world`。Isaac 的快取放在 docker volume `fw_sim_cache_*`。

## 架構

```
extension/   VS Code extension: docker.ts（CLI 封裝）、world_client.ts（控制通道）、world_controller.ts（生命週期）、views/
world/       fw_world: protocol.py（純 Python）、control.py、ros_io.py（rclpy）、main.py（SimulationApp headless）
examples/    rover：robot.yaml + URDF
tests/       test_protocol.py（unittest）；之後加 conformance.py
```

### 誰負責哪一部分

| 項目 | 負責 | 理由 |
|---|---|---|
| `/clock` | rclpy，每個 physics step 發一次 | 協定要求每個 step 都發；OG 的 tick 是跟 render frame 走的 |
| `/fw_sim/*` | rclpy | JSON String、特定 QoS、查 ROS graph |
| imu / odometry / camera / depth / lidar | OmniGraph，on-demand，在 `due(k)` 時才 evaluate | 由我們控制 rate，也能算出 lockstep 要的 `sent` |
| joint_state | rclpy，讀 articulation | 只發 `joints:` 列出的 joint |
| 致動器 | rclpy 訂閱，再呼叫 Articulation API | 下一個 step 生效並持續；名單外的 joint 只警告一次；計算收到的命令數 |
| truth | rclpy，讀 prim 的 world pose 和 velocity | frame 是 `world`，covariance 為 0 |

physics 每次只前進一個 physics_dt（`world.step(render=False)`）。每 `round(render_dt/dt)` 步呼叫一次 `world.render()`。camera 和 lidar 只在 render 的 step 產生資料。

## 分期

| 期 | 內容 | 完成的標準 |
|---|---|---|
| S0 | extension：pull、啟動、停止、設定、log；world server：headless、ground、`/clock` 每步一次、`/fw_sim/world`（instances 為空）、控制通道 | `ros2 topic hz /clock` ≈ 1/dt；記錄 RTF |
| S1 | 匯入機器人（open folder、TS 驗證、docker cp、URDF/USD）、實例名稱、`/fw_sim/world`、hello/bye 檢查與拒絕原因、移除已消失的 node、Instances 與 Launches 兩個 view | fw `--target sim` 通過連線檢查 |
| S2 | imu、joint_state、odometry、truth | conformance 通過 |
| S3 | joint_* 與 base_twist 致動器 | 送命令後 truth 有反應 |
| S4 | camera、depth、lidar | conformance 通過；記錄頻寬 |
| S5 | 和 fw 端到端（`tests/check_fw_sim.py`） | 閉環能跑 |
| 之後 | P2 reset、P3 lockstep（協調者照 mock）、多台機器人、看畫面、custom | — |

## 協定變更紀錄

### 2026-11-26：lockstep 修訂（proto 仍是 1；fw-d5 通知，fw 使用者已同意）

以 fw 的 `sim-protocol.md`「### lockstep」與 `fw_sim_mock.py`（feat/sim 工作區）為準。做 P3 時要照這版：

1. 每個 epoch 的第 0 步（開啟時、每次 reset 後的 start）不發感測器資料，只發 `/clock` 的起始時間和 step（`sent` 為空）。感測器資料從第 1 步開始。
2. lockstep 下，感測器 publisher 與命令 subscriber 一律 reliable，keep_last 深度至少是一個 topic 一步內的筆數（用 10）。
3. 推進的條件從「相等」改成「不少於」：每條跨框連線 received >= sent；每個命令 topic 世界收到的筆數 >= cmds。
4. links 的名稱改為 `"<topic>><接收的框>"`（例如 `/fw/sense/imu/out>ctl`）。送出端對每個接收的框各報 `[sent, null]`，接收端報 `[null, received]`。
5. done 可能帶 `"lost": {topic: n}`（框等了 step_timeout，預設 2 秒，就放棄）。世界照常前進，並在介面上標示「這次執行不是決定性的」。
6. 世界自己的逾時（2 秒）：所有框都回了 done，但連線或命令仍不足時，照樣推進並回報遺失了什麼。等不到某個框的 done 就繼續等（框自己有逾時）。
7. `next_ns` 包含 input_timeout；`null` 表示這個框沒有任何東西到期。
8. （fw 端 commit 4b2c6b7 時補上）因逾時而推進時，除了回報遺失，還要從此把不足的筆數當成已經到達：
   - 每條連線、每個命令 topic 各記一個 offset（不足的筆數），之後的比較改用 `received + offset >= sent`。否則中途加入的框、或掉過一筆的連線，之後每一步都要再等一次逾時。
   - 連線的計數是從框啟動以來累計，不分 epoch，所以**連線的 offset 在 reset 後保留**。
   - 命令的計數從每個 epoch 開始，所以**命令的 offset 在 reset 時清掉**。
   - 參考實作：mock 的 `lockstep_blockers`（`self.short`）與 `advance_lockstep`（`link_offset` / `cmd_offset`）。mock 的 `--drop TOPIC:N`（每 N 筆算成已送出但不發布）可以用來測試世界端的遺失處理。
9. （lockstep 的 reset）`ready` 會帶上這個框在即將結束的 epoch 裡送給世界的命令數：`{"op":"ready",...,"epoch":e,"cmds":{"/r1/wheels/cmd":61}}`，SAFE_STOP 的停止值也算在內。
   - 世界在重設場景、清除命令計數**之前**，要先等到每個 topic 都滿足「各 ready 的 `cmds` 加總 <= 這個 epoch 收到的命令數 + 第 8 點的 offset」。
   - 逾時（用 reset 的逾時）就記下不足的筆數，照樣開始；這次執行就不是決定性的。滿足條件之後，才 reset_state、清除待處理的命令、清除計數。
   - 原因：SAFE_STOP 的命令可能在世界清除計數之後才到，被算進新的 epoch，之後就永遠差一筆。
   - realtime 的 ready 沒有 `cmds`，行為不變。參考 mock 的 `finish_reset_if_ready`。

realtime 沒有變動；reset 只在 lockstep 下多了第 9 點。

## S0 結果（2026-11-26）

- **驗證**：`tests/check_world.py` 以和 world 不同的 uid 從外部量 20 秒：`/fw_sim/world` 正確；`/clock` 每模擬秒 500.0 則，每步剛好 2 ms，RTF 1.00；每步 physics 約 0.7 ms。檢查程式先用 fw 的 mock 驗證過。
- **Isaac 6.x 的差異**：
  - `isaacsim.core.api`（`World`）移到了 extsDeprecated，改用 `SimulationManager.step()`（只推進 physics）與 `RenderingManager.render()`。
  - Humble 函式庫在 `exts/isaacsim.ros2.core/humble/lib`。這個映像是 Ubuntu 24.04，`python.sh` 預設會選 Jazzy，所以要自己設 `ROS_DISTRO=humble` 和 `LD_LIBRARY_PATH`。
- **容器以 uid 1234 執行**：快取 volume 在映像裡不存在，docker 新建時會是 root 擁有。所以每次 start 前，先用 root 跑一個短命容器把它們 chown 給 1234。
- **Fast DDS 只用 UDP**（`world/fastdds_udp.xml`）：共享記憶體在不同 user 之間送不了資料，症狀是 topic 看得到，卻收不到內容。
- **render 預設 on demand**（`render_dt = 0`）：一次 render 要 6–11 ms，大約是一步 physics 的 10 倍。每 1/60 秒 render 一次的話，RTF 會降到 0.75–0.9。之後只在 camera 或 lidar 到期時才 render（S4）。
- **Kit 的 worker 執行緒用 8 條**（`limit_cpu_threads`，extension 的 `fwSim.cpuThreads`）：
  - 預設 16 條時，閒著的 worker 會 spin，搶走主執行緒的 CPU，RTF 只有 0.9。
  - 4 條時，PhysX 的 `simulate()` 等不到 worker，每步要好幾秒。
  - 8 條時 RTF 1.00。不過 CPU 用量仍有約 1200%，因為 worker 在 spin。
- **第一次啟動要編譯 shader**：一個新的快取 volume 要好幾分鐘，之後就快了。
- **資源**：空的世界就要約 8 GB 記憶體，這台機器總共 16 GB。這會影響之後能放幾台機器人、能不能同時跑其他東西。
- **除錯**：在容器裡對 Python 程序送 `SIGUSR1`（`kill -USR1 <pid>`；`docker kill` 會送到 PID 1 的 bash），所有執行緒的 stack 就會印到 log。
