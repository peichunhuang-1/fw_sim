# 計畫：fw_sim（套件 A，fw 模擬器協定的世界端）

> 狀態：2026-11-26 使用者確認架構與分期。S0、S1、S2、S3、S5、S4 完成（見下方各期的「結果」）；優化暫停，待查項目在「待查與待辦」。2026-11-27 導師（fw-sim-80）把順序改成 S2 → S3 → S5 → S4：先讓資料進出、閉環能跑，影像與 lidar 之後再做。P2 reset、P3 lockstep 也完成了，fw 的 s6、s7 都通過。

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
3. ~~**用 `docker cp` 把機器人 repo 送進容器**~~（2026-11-27 起不再這樣做：robots root 唯讀掛在 `/robots`，root 必填，root 外的資料夾一律拒絕；見「robots root 必填、拿掉 docker cp」）。
   - extension 仍然記住匯入過的清單，每次 Start 時用同一個名字放回去；改了 repo 按 Reload。
4. **base_twist 一律用運動學處理**：把 Twist 直接設成 root body 在 base frame 的速度，世界不需要知道機器人的運動學。要用物理方式驅動輪子，就在 fw 的圖上綁 `joint_velocity`。
5. 不另做 Dockerfile。直接用官方映像，世界的程式碼以唯讀方式掛到 `/fw_sim/world`。Isaac 的快取放在 docker volume `fw_sim_cache_*`。

## 架構

```
extension/   VS Code extension（TypeScript）
  src/       settings.ts（設定的形狀、預設值、檢查；不 import vscode）、config.ts（從 VS Code 讀設定）、
             robot_yaml.ts（robot.yaml 的檢查，規則同 protocol.py）、docker.ts（docker CLI）、
             world_client.ts（控制通道）、world_controller.ts（生命週期）、robots.ts（匯入與記住的清單）、views/
world/       fw_world（容器裡的 Isaac Python）：protocol.py（協定的常數與規則，純 Python）、ros_io.py（世界的 rclpy node，
             協定 topic 照 protocol.TOPICS 建）、control.py、main.py、instances.py、sensors.py、actuators.py、
             perception.py、coordination.py、participants.py、kinematics.py
examples/    rover：robot.yaml + URDF
tests/       單元測試（test_*.py；extension/test/）、fixtures/contract.yaml（兩種語言共用的規則案例）、
             check_contract.py（對照 fw 的 sim-protocol.md）、對真的世界的檢查（check_*.py、check_fw_sim.sh）
```

**規則只有一個出處**（2026-11-28 起，和 fw 的 refactor 計畫 R4 相同）：協定的常數與規則在每種語言各一處（Python 是 `protocol.py`，TS 是 `robot_yaml.ts`、`settings.ts`）。兩種語言之間不能共用的，用測試比對：`tests/fixtures/contract.yaml` 兩邊都跑；`check_contract.py` 對照 fw 的協定文件；設定的預設值對照 `package.json`。

### 誰負責哪一部分

| 項目 | 負責 | 理由 |
|---|---|---|
| `/clock` | rclpy，每個 physics step 發一次 | 協定要求每個 step 都發；OG 的 tick 是跟 render frame 走的 |
| `/fw_sim/*` | rclpy | JSON String、特定 QoS、查 ROS graph |
| imu / odometry / joint_state | rclpy，讀 PhysX 的 tensor view（S2 改的，見「S2 結果」） | 一步只讀一次 physics；rate 和 `sent` 都在同一個地方算 |
| camera / depth | replicator 的 render product 加 annotator，只在有相機到期的那一步 render，用 rclpy 發布（S4） | 由我們控制 rate，也能算出 lockstep 要的 `sent` |
| lidar | PhysX 的 scene query raycast，不用 render（S4） | 便宜，和 render 無關 |
| 致動器 | rclpy 訂閱，再呼叫 Articulation API | 下一個 step 生效並持續；名單外的 joint 只警告一次；計算收到的命令數 |
| truth | rclpy，讀 PhysX 的 link pose 和 velocity | frame 是 `world`，covariance 為 0 |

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

### 2026-11-28：世界照 fw 的 mode 跑（proto 仍是 1；使用者決定，fw 那邊由這個 session 直接改）

- 原本世界的 mode 由設定決定（`fwSim.mode`），fw 在送 hello 之前比對，不同就不啟動。使用者決定改成反過來：fw 在 hello 裡報 mode，世界照做。詳情見 `2026-11-28-plan-viewer-and-world-folder.md` 的「mode」。
- 規則（fw 的 sim-protocol.md 中英「hello」，fw 的 mock 也照做）：
  - hello 的 mode 和世界不同，而且沒有別的 launch 參與時，世界切過去。
    - 切到 lockstep 開一個新的 epoch，從第 0 步開始，如同 reset，但不發 reset 與 start。
    - 切到 realtime 從目前的狀態繼續。
  - 有別種 mode 的 launch 參與時拒絕。
  - 只算 node 還在 ROS graph 上的 hello；node 晚到時世界最多等 3 s。
  - fw 的框送出 hello 後，等 `/fw_sim/world` 的 mode 變成圖的，再從那則訊息的 epoch 開始計數；5 s 內沒有就啟動失敗。
- 世界：`Participants.takes_mode`、`WorldServer.switch_mode`、`retry_held`；`--mode` 只剩開機的 mode；extension 拿掉 `fwSim.mode`。
- fw（feat/sim）：
  - `check_world` 不再比對 mode。
  - `SimWorld::mode_taken`，由 `fw_container` 在 hello 之後呼叫。
  - 協定文件中英、第 12 章教學的 lockstep 一節中英。
  - mock 跟著切換（`switch_mode`、`retry_held`）。
  - `check_fw_sim_lockstep` 的第二次執行讓 mock 以 realtime 開機，比對它和第一次逐筆相同。
  - `check_fw_isaac` 的 s7 從世界切到 lockstep 之後才開始算。
- 驗證：
  - 世界的單元測試 52 個、extension 17 個、`check_contract` 通過。
  - fw 的 `sim`、`sim_protocol`、`fw_sim`、`fw_sim_lockstep` 通過。
  - 真的 Isaac：
    - s7 對 realtime 開機的世界通過：切到 lockstep，兩個 epoch 逐步相同（6001 步），命令相同（6000 筆）。
    - s5 對 lockstep 開機的世界通過：切到 realtime，0.979 m。
    - `check_lockstep` 對 realtime 開機的世界通過。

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

## 優化（2026-11-26，CPU 和 RAM 跟不上 GPU 的這段期間）

量測工具是 `tests/bench_world.py`：RAM（常駐加 swap）、CPU、RTF、每步耗時。場景是空的，realtime，dt 2 ms。

| 階段 | RAM | CPU | 每步 | RTF |
|---|---|---|---|---|
| S0（Isaac 的預設 app，16 條執行緒） | 9.2 GiB | 500–1400% | 0.93 ms | 0.9–1.0 |
| 精簡 `world/fw_sim.kit` | 6.8 GiB | — | 0.74 ms | 1.00 |
| + PhysX 在推進的執行緒上算（`physics.numThreads = 0`） | — | — | 0.54 ms | 1.00 |
| + 保留 shader 快取，4 條執行緒，主迴圈睡到下一步 | 6.3 GiB | 370% | 0.43 ms | 1.00 |

改了哪些：
- **精簡的 `fw_sim.kit`**：只載入 physics、ROS 2 bridge、OmniGraph、URDF importer 和感測器。`omni.isaac.ml_archive` 必須保留，否則 `deprecation_manager` 找不到 torch 就會讓程序直接結束（退出碼 0，沒有 traceback）。
- **`physics.numThreads = 0`**：機器人這麼小，PhysX 不值得分工給 worker。
- **shader 快取放進 volume**（`fw_sim_cache_kit` 對應 `/isaac-sim/kit/cache`）：
  - 原因：`nv_shadercache` 有 112 MB、`DerivedDataCache` 有 199 MB，原本寫在容器層裡。每次 Start 都會建新容器，所以每次都要在背景重新編譯 RTX shader，CPU 滿載好幾分鐘。前面看到的「worker 空轉」，大部分其實就是這個。
  - 查法：用 gdb sidecar 抓 stack，看到 worker 跑在 `libnvidia-gpucomp`、`glvkspirv`、`rtcore` 裡。
- **`--cpu-threads` 預設 4**：shader 編譯完之後，4 條就夠了。全新的快取第一次啟動時會慢好幾分鐘，但只有一次。
- **主迴圈**：每推進一步才處理一次 ROS 和控制通道，兩步之間睡到下一步，不再每 1 ms 輪詢。
- **暫停時不呼叫 `app.update()`**：它是一整個 Kit frame。而且 timeline 一直在 play，Kit 會用 wall-clock 時間自己推進 physics，暫停就不是真的暫停。曾經在這裡卡住超過 20 秒。

## 待查與待辦

- [x] **還在空轉的執行緒**：CPU 仍有約 370%（2026-11-28 量空世界約 255%），主要是一條不是主執行緒的 `python3` 執行緒（約 90%，從不主動讓出 CPU）和 3 條 TBB worker（各約 60%）。gdb 的 sidecar 抓得到 stack，但 `/proc/<pid>/maps` 讀不到（Permission denied），所以還沒對到是哪個函式庫。下一步：sidecar 也用 `--cap-add SYS_PTRACE` 加 `-u 0` 讀 maps，或在 world 容器裡裝 gdb，並加上 `set sysroot /proc/<pid>/root`。
  - 2026-11-28 照執行緒量（`/proc/<pid>/task/*/stat`，5 秒，一台 rover 靜止）：主執行緒 90%（世界自己的工作：step、發布、相機 render、lidar），3 條 `tbb.worker` 各約 64%（在每 2 ms 一次的短工作之間空轉），另外兩條 python3 各約 10%。
  - 處理：Kit 的執行緒數（`--cpu-threads` / `fwSim.cpuThreads`）預設從 4 改成 1，所以沒有 TBB worker。
    | 執行緒 | 容器 CPU | step | render | RTF | 開機（快取已熱） |
    |---|---|---|---|---|---|
    | 4 | 288% | 0.202 ms | 5.9 ms | 1.00 | 18.3 s |
    | 2 | 169% | 0.202 ms | 5.8 ms | 1.00 | — |
    | 1 | 107% | 0.192 ms | 6.0 ms | 1.00 | 20.4 s |
  - 原本「4 條時 PhysX 的 simulate() 等不到 worker」是 PhysX 還用 worker 的時候；`physics.numThreads = 0` 之後 PhysX 在推進的執行緒上算，不需要 worker。
  - 第一次啟動（還沒有 shader 快取的 volume `fw_sim_cache_kit`）時，extension 自動用 8 條編譯 shader，之後回到設定值。冷啟動沒有實測：要清掉和使用者共用的快取 volume，所以沒做。
  - 剩下的 107%：主執行緒約 90%（真的工作）和兩條約 10% 的 python3 執行緒，還沒查是什麼。
- [x] **TBB worker**：`omni.tbb.globalcontrol/maxThreadCount` 會被 `SimulationApp` 用 `limit_cpu_threads` 覆蓋，沒辦法單獨設定。找出每一步是誰在用 TBB。（2026-11-28：預設 1 條執行緒之後沒有 TBB worker，見上一項。）
- [ ] **RAM 6.3 GiB**：還可以從 `fw_sim.kit` 拿掉更多東西，例如檢查 `ml_archive`、replicator、rtx 是否真的需要，以及 S4 之前沒有相機時能不能延後載入。
- [x] **開機時間**：快取已熱時約 1 分 45 秒。可以看是哪些 extension 啟動最慢。
  - 2026-11-28：快取已熱時，Start 到 running 約 30 秒（真 VS Code 測試的 Start 是 29.6 秒）。1 分 45 秒是 S0 時用 Isaac 預設 app 量的。
- [x] **OmniHub**：一直重連失敗，每 0.3 秒一則警告（`/var/cache/hub` 不能寫，或沒有 hub 程序）。這會讓 log 變大，也浪費 CPU。關掉它，或給它一個可以寫的目錄。
  - 2026-11-28：用 Isaac 6.1 加精簡的 kit 時，警告只出現在開機的前 11 秒（每次約 39 則），不是一直出現。世界不從 Hub 讀任何東西（沒有 `omniverse://` 的資產），所以 `docker run` 加上 `OMNICLIENT_HUB_MODE=disabled`（extension 的 `runArgs` 與 `tests/test_world.sh`）：0 則警告，rover 照常放好，check_world 通過。CPU 沒有差別（空世界都約 255%）。
- [x] **render 的成本**（S4 之前）：關掉預設 viewport 後，量 3 台 640×480 相機每個 frame 的耗時，對照的預算是 30 Hz 時每個 frame 不超過 20 ms。（S4 量過：一次 render 6–7.4 ms，見「S4 結果」；相機共用一個 render 時間格，見該段。）
- [x] **跨 uid 的 shared memory**：如果影像頻寬成為瓶頸，可以讓容器改用主機的 uid 執行，把 Fast DDS 的 shared memory 開回來（S4 量完再決定）。（S4 量完：頻寬最大的是 truth 212 KB/s，瓶頸在 CPU，不在頻寬，所以不需要。）
- [x] **感測器 topic 的 QoS**：reliable、keep_last 10。原本可設成 best_effort（`--sensor-qos`、`fwSim.sensorQos`），2026-11-28 拿掉了（見「接 fw 的 refactor」）。
- [x] ~~**best_effort 只給 realtime**~~：2026-11-28 起資料 topic 在兩種模式都是 reliable，設定已拿掉。

## S1 結果（2026-11-26）

- **world 端**：
  - `instances.py`：匯入 URDF 或 USD，放在 `/World/<ns>`。
  - `participants.py`：處理 hello 和 bye、記下拒絕的原因、移除從 ROS graph 消失超過 3 秒的 node；實例被移除時重新檢查。
  - 控制通道的指令：`add_instance`、`remove_instance`，以及除錯用的 `pose`、`inspect`。
  - 實例有變動時重新發布 `/fw_sim/world`。
- **extension**：
  - Import a robot：選資料夾後，先用 `robot_yaml.ts` 檢查（規則和 protocol.py 相同），再用 docker cp 送進 `/tmp/fw_sim/robots/<name>-<hash>`，然後送 `add_instance`。
  - 匯入過的機器人記在 globalState，每次 Start 後自動重新放回去。
  - Remove 和 Reload 指令。
  - Robots 與 fw launches 兩個 view。
  - 按 F5 可以開一個載入 extension 的開發視窗。
- **驗證**：
  - 單元測試：Python 15 個、extension 10 個。
  - 端到端（用 extension 的 docker 和 client 程式碼）：加入、自動命名、拒絕重複、拒絕不存在的檔案、移除。從 0.5 m 放下的 rover 會掉下來，最後用輪子站在地上：base_link 在 z = 0，輪子在 0.06。
  - fw-d5 的 `isaac_smoke.sh s1`：通過（fw check、fw sim world、box 的 20 ms PERIOD 照 world 的時間跑出每秒 50 次、正常結束），world 的 log 也有 hello 和 bye。
  - **VS Code 的介面流程還沒實際操作過**：選資料夾的對話框、兩個 view、右鍵選單。
- **查到的事**：
  - URDF importer（6.1）把 rigid body、joint 和 articulation root 放在 `Physics` 這個 variant set 後面，而且預設沒有選。不選 `physx`，機器人就完全不在 PhysX 裡，而且不會報錯。
  - importer 會把 link 做成巢狀（`/World/r1/Geometry/base_link/fl_wheel`），所以 robot.yaml 的 `frame` 要在子樹裡用名字去找（`Instances.link_path`）。
  - 加入或移除實例後，要做一次 `RenderingManager.render()`（不推進 physics 的 `app.update()`），PhysX 才會讀進 USD 的變更。
  - PhysX 不會把位置寫回 USD，所以 S2 的 truth 和感測器要從 physics 端讀（`RigidPrim` 或 articulation 的 view），不能讀 USD。
- **S1 新增的待辦**：
  - [x] 建立 PhysX 的讀取 view 之前，要確認 payload 已經載完。S2 查清楚了：見「S2 結果」的「新世界的第一台機器人」。
  - [ ] Robots view 會顯示不是在這個視窗匯入的實例（標成 foreign），但它們沒辦法 Reload。
  - [ ] 加入很大的 URDF 時，主迴圈會停住直到匯入完成，`/clock` 也會跟著停。之後可以考慮在匯入期間暫停，或改成非同步。

## 測試規則（2026-11-26，使用者回報後訂下）

測試 S1 時，我直接透過 world server 放了 r1，沒有經過 extension，也沒有移除，結果留在使用者的世界裡。使用者匯入的 rover 變成 r2，而圖沒有指定實例，fw 就依設計拒絕連線（「有好幾台 rover：r1、r2，請指定一台」）。

- **測試不能動使用者的世界**：一律用自己的容器名稱、control port 和 ROS_DOMAIN_ID（例如 `fw_sim_test`、47812、78）。即使用的是自己的世界，結束時也要 `remove_instance` 掉自己加的實例。
- 改了的地方：
  - extension 會把不在記住清單裡的實例標成「placed by someone else, not remembered」，提供 Keep（選它的資料夾，把它記住）和 Remove。
  - 匯入同一種機器人的第二台時會先警告。
  - `/fw_sim/world` 的實例描述帶上 `robot_yaml`（世界裡的路徑；這是額外欄位，讀的一方會忽略不認識的欄位）。

## S2 結果（2026-11-27）

- **做法**（取代原本 imu / odometry 用 OmniGraph 的打算）：
  - `sensors.py`：每個實例一個 PhysX tensor API 的 articulation view（`omni.physics.tensors`，numpy backend，世界自己建，不用 `SimulationManager` 的）。每一步只讀一次 link 的 pose、速度（需要時加上加速度與 joint），算出 imu、joint_state、odometry、truth，用世界的 rclpy node 發布。順序是：這一步的感測器資料，然後這一步的 `/clock`（lockstep 要的順序）。
  - `kinematics.py`（只用 numpy，有單元測試）：robot.yaml 的 `frame` 可以是 link，也可以是固定在 link 下的 prim。偏移只在 bind 時從 USD 讀一次。PhysX 給的速度和加速度是質心的，這裡換算到 frame 的原點。
  - IMU：理想的 IMU，沒有雜訊和 bias。orientation 是世界座標；angular_velocity 在 IMU 自己的座標；linear_acceleration 是比力（加速度減重力），靜止時讀 (0, 0, +9.81)。
  - odometry：完美的 odometry，`odom` 的原點是第一次看到這台機器人時的 pose。twist 在 `child_frame_id`（nav_msgs 的慣例，fw 也是這樣假設）。
  - truth：`world` 到該 link，每步一次，twist 同樣在 child frame。
  - QoS 是 reliable、keep_last 10（原本可用 `--sensor-qos best_effort` 改，2026-11-28 拿掉）。
  - camera、depth、lidar 還沒建（S4），custom 也還沒，所以都不列在 `/fw_sim/world`，log 會說明。
- **新世界的第一台機器人**：在 physics 執行中加入時，PhysX 只會讀進它的一部分（根 body，或什麼都沒有：「pattern did not match any articulations」）。第二台以後就正常。
  - 處理方式：每次實例有變動，就重建 view，並把 link 數和 dof 數拿來跟 USD 的 body 數、可動 joint 數比對。不足的話，就從 USD 重新載入一次 physics（timeline stop 再 play），然後再建一次。
  - 代價：stop/play 會讓所有機器人回到 USD 的位置。目前只有單台機器人，影響不大；多台時見待辦。
- **效能**：`np.cross` 用在 3 維向量上一次要約 20 µs，原本每步發布要 1.2 ms，RTF 掉到 0.8。改成手寫的 cross 之後，rover 每步發布（joints 與 truth 每步、imu 200 Hz、odom 50 Hz）約 0.3 ms，每步 physics 加發布約 0.45 ms，RTF 1.00。
- **驗證**：
  - 單元測試：Python 21 個（新加 `tests/test_kinematics.py`）、extension 10 個。
  - `tests/check_world.py`（從世界外面，`--at-rest`）：imu 200.0、joints 500.0、odom 50.0、truth 500.0 則／模擬秒，stamp 都在 step 的格點上，frame 正確，靜止時 IMU 讀 (0, 0, 9.81)，RTF 1.0。
  - fw-00 的 `isaac_smoke.sh s2`（fw 50a9c7e，測試世界，domain 78）：通過。imu 200/s、joints 500/s、truth 500/s、wave 50/s，box 正常結束。smoke 的圖沒有綁 odom，只列出、沒有實際用到。
- **測試工具**：`tests/test_world.sh start|rover|stop|logs`（自己的容器 `fw_sim_test`、port 47812、domain 78）、`tests/world_ctl.py`（控制通道的一個請求）。控制通道遇到非 ValueError 的例外時，會把 traceback 印進 log。
- **重新連線要靠的名字**（導師確認過）：fw 的圖裡 `robots:` 那一項的 `kind`（例如 `robots: rover: { kind: rover }`）比對的是 `/fw_sim/world` 的 `instances[].robot`，也就是 robot.yaml 的 `name`；同一項的 `instance` 比對的是 ns。extension 記住 `{folder, ns}`，每次 Start 用同一個 ns 放回去（`Robots.sync`），不會重新編號。entry 名稱照 robot.yaml 原樣發布。
  - 2026-11-28 fw 的寫法改了（fw `85fe765`）：機器人只寫在 `robots:`，舊的 `sim: { robot, instance }` 是錯誤。比對的方式沒有變。見 `docs/plans/2026-11-28-plan-fw-robots.md`。
- **S2 新增的待辦**：
  - [x] 多台機器人時，新世界的第一台加入後要重新載入 physics，這會讓其他機器人回到 USD 的位置。可以改成開機時先把記住的機器人全部放好，再開始 play；或找出讓 PhysX 一次就讀完整的方法（例如 payload 載完再 `force_load_physics_from_usd`）。
    - 2026-11-28 查過（`tests/check_add_robot.py`：r1 開動之後，加一個方塊、再加一台 r9、再移除）：
      - 不只是第一台：世界在跑時加入的**每一台**，PhysX 都要到下一次 simulate 才讀進來，所以剛加完時 view 裡什麼都沒有。原本因此每次都重新載入 physics（stop/play）。
      - 現在改成：世界自己在跑時（realtime、沒暫停、沒在 reset），等下一個 physics step 再 bind（最多 10 步），bind 好就再發布一次 `/fw_sim/world`。不再 stop/play，也不再偷偷多走一步 physics。世界不在跑時（lockstep 停在第 0 步、暫停、reset 中）照舊重新載入，因為等不到下一步。
      - 原本以為 PhysX 讀進新的 articulation 時，其他機器人會回到放進來的位置（r1 從 0.58 m 跳回 0；不重新載入也一樣，加方塊不會）。試過但沒用的：先設成 inactive 再啟用；`flush_changes()`（在 GPU 的 pipeline 上引起 CUDA error 700）；`update_transformations(updateToUsd)` 寫進 USD layer（有 Fabric 時什麼都沒寫）。
      - 真正的原因是 omni.physx.fabric 沒有追蹤世界在跑時加入的機器人（見下面「901ea00 帶進來的 regression」）：Fabric 裡 r1 一直停在放進來的位置，PhysX 讀進 r9 時就照那個位置重設了 r1。bind 完成後重新 attach Fabric（`resync_fabric`）之後，r1 不再移動（0.0000 與 0.0001 m，跑了三次）。`check_add_robot` 把任何跳動都算失敗。
      - [x] 所以這一項整個解決了：世界在跑時加入或移除機器人，其他機器人留在原處，新的機器人一步之後建好，不再 stop/play。
- [x] **PhysX 整個場景改在 CPU 上**（2026-11-28，查上一項時發現）：Isaac 預設的場景即使 device 是 cpu（numpy 的 tensor view 需要），也開著 GPU dynamics 與 GPU broadphase。改成 `enable_gpu_dynamics(False)`、broadphase MBP 之後：
  - 機器人在動時每步 physics 從 1.78 ms 降到 0.27–0.30 ms；靜止時從約 0.45 ms 降到 0.20 ms（`status` 的 `step_ms`）。「機器人在動時每步的成本」那一段量的 1.78 ms，大部分其實是 GPU pipeline 的成本。
  - 在 GPU pipeline 上加入機器人可能引起 CUDA error 700（「Simulation cannot continue」），CPU 上沒有這個問題；CPU 也是 lockstep 要的決定性路線。
  - 開機的 log 會寫出 physics 跑在哪裡（`physics on cpu, broadphase MBP, gpu dynamics False`）。
- [x] **控制通道的 TCP self-connect**（2026-11-28，查測試世界兩次開不起來時發現）：等世界開機時，client 一直連 127.0.0.1:<port>；port（47811、47812）在 Linux 的 ephemeral 範圍（32768–60999）裡，kernel 有時把同一個 port 給 client 當來源，連線就連到自己（`ss` 看得到 `127.0.0.1:47812 → 127.0.0.1:47812`）。這條連線佔住 port，世界開機時 bind 就失敗（`Errno 98 Address already in use`）。
  - extension 的 `WorldClient.connect` 與 `tests/world_ctl.py` 現在把連到自己的連線當成「沒有人在聽」，關掉再試。使用者的世界（47811）在 Start 時也可能遇到，只是還沒發生過。
  - `tests/test_world.sh start` 也會先等 port 空出來。
- **驗證**（CPU 場景、延後 bind、self-connect 之後）：check_add_robot（r9 一步後建好；r1 的跳回是已知的 WARN）、check_world、check_actuators、check_reset 通過；fw 的 s5 通過（0.979 m，原本 0.981：CPU 的解算略有不同），s7 兩個 epoch 逐步相同；`npm run e2e` 通過；真 VS Code `--vsix`（0.1.3）15 個通過。
  - e2e 與 VS Code 測試原本在匯入後馬上讀「建好了哪些」，現在要等世界的事件（晚一個 physics step），兩個測試都改成等它。
- **901ea00 帶進來的 regression，已修**：世界在跑時加入的機器人，相機看不到它在動（`check_render_latency` 的 depth 一直是 2.7000 m，truth 已經從 2.67 走到 1.50 m）。
  - 原因：omni.physx.fabric 只把 simulation 開始時就有的 body 的 pose 寫進 Fabric（相機從 Fabric render）。之後 PhysX 讀進來的機器人，render 出來永遠停在放進來的位置。以前每台加入的機器人都會 stop/play 重新載入，剛好把這個問題蓋掉了；901ea00 改成延後 bind、不再重新載入，問題就露出來了。和 CPU 場景、執行緒數都無關（4 條、`fabricEnabled`、`updateToUsd` 都試過，一樣）。
  - 修法：bind 完成後，把 stage 從 omni.physx.fabric detach 再 attach 一次（`WorldServer.resync_fabric`），它就會找到新的 body。不用 stop/play。修好後 0.00 ms。
  - 901ea00 的驗證沒有包括 `check_render_latency`，所以沒抓到。之後改到 physics、render 或放機器人的流程時，都要跑它。
- **驗證**（1 條 Kit 執行緒、`resync_fabric` 之後）：check_render_latency 0.00 ms；check_add_robot（r1 不動，跑了三次）、check_actuators、check_reset、check_world 通過，容器 CPU 114%；fw 的 s5（0.979 m）、s7（兩個 epoch 逐步相同）通過；`npm run e2e` 通過；真 VS Code `--vsix`（0.1.4）15 個通過。
  - [ ] 不是 articulation 的機器人（單一 rigid body 的 USD）目前沒有感測器。之後改用 `create_rigid_body_view`。
  - [ ] IMU 和 odometry 的雜訊、bias、漂移：robot.yaml 可以加世界自己的欄位（例如 `noise:`）。
  - [x] 每則 Odometry 在 Python 裡組要約 0.18 ms（rosidl 的 setter 會檢查型別）。機器人多了以後，可以考慮重用訊息物件，或改用 Isaac 的 OmniGraph publisher。（已做：訊息重用，見「S4 的 RTF：便宜的那幾項」。）

## S3 結果（2026-11-27）

- **做法**（`actuators.py`）：每個致動器訂閱 `/<ns>/<名稱>/cmd`（reliable、keep_last 10）。收到的命令在下一個 physics step 前套用，之後維持不變。名單外的 joint 只警告一次，之後忽略。用的是 sensors.py 建好的那個 articulation view。
  - `joint_velocity`：PhysX 的 joint drive，stiffness 0、damping 1000，力量上限是 URDF 的 effort limit。
  - `joint_position`：stiffness 1000、damping 100。
  - `joint_effort`：stiffness 和 damping 都設成 0，每步施加一次力。
  - 增益可以在 robot.yaml 的項目裡用 `stiffness:`、`damping:` 改（世界自己的欄位，fw 會忽略）。
  - `base_twist`：用運動學處理（決定 4）。每步把 root body 的速度設成命令的 twist（twist 是 base frame 的，換算到世界座標）。
  - **零 twist 只停一次，之後就放開**：如果一直維持零速度，base 會被釘住，之後輪子的命令就推不動它。
  - 重新載入 physics 之後，drive 會回到 USD 的設定，所以每次 bind 都會重新設 drive，並套回目前維持中的命令。
  - 每個命令 topic 收到的筆數都有記下來（`received`），留給 lockstep 用。
- **驗證**：
  - `tests/check_actuators.py`（從世界外面）：
    - wheels 5 rad/s：joints 讀回 5.000 ± 0.002，truth 在 2 秒內前進 0.59 m；改送 0 之後就停下。
    - 名單外的 joint 只有一則警告。
    - base 0.3 m/s、0.5 rad/s：2 秒內移動 0.56 m、轉了 0.95 rad；送 0 之後停下。
  - fw-00 的 `isaac_smoke.sh s3`：通過，輪速跟著 wave（-0.38 到 +0.34 rad/s）。smoke 只綁了 wheels；base 由我們自己的檢查涵蓋。
- **S3 新增的待辦**：
  - [x] **base_twist 每步要多花約 2 ms**：每步呼叫一次 tensor API 的 `set_root_velocities` 就要約 2 ms（step 從 0.42 ms 變成 2.4 ms，RTF 0.55）。只有 twist 不是零的時候才會這樣，而且資料都照世界的時間，所以結果正確，只是比 wall time 慢。可以試的方向：
    - （已查清：原因是 articulation 醒著，不是 `set_root_velocities`，見「機器人在動時每步的成本」；不寫回 USD 之後是 1.78 ms，剩下的看 solver iteration，使用者說之後再決定。）
    - 用 SimulationManager 的 warp view，或 omni.physx 的 rigid body 介面，看看是不是比較便宜；
    - 只在收到命令時設定，加上每 N 步補一次（摩擦會讓速度在兩次設定之間掉一點）；
    - 改成在 root 上加一個 velocity drive 或 D6 joint，讓 PhysX 自己追 twist。

## S5 結果（2026-11-27）

- **閉環**：fw-00 在 fw 的 `check_fw_isaac.py` 加了 `s5`（fw 0b7dd23）：
  - 迴路：truth/base_link（只有 sim 才有的 block）→ GoAhead（fw 範例套件裡的 P 控制器，往起始方向前進 1 m）→ WheelJs → wheels（joint_velocity）。
  - 判定：在世界時間 12 秒內，世界的 truth 停在目標 ±0.1 m 內、最後一秒移動不到 1 cm，而且 box 正常結束。
  - 所有 port 都是 .msg 型別，所以不需要 TypeAdapter。
- **我們這邊的一個指令**：`tests/check_fw_sim.sh <fw checkout> [s1|s2|s3|s5] [--keep]`。它會開一個自己的測試世界、把 rover 放在原點、跑 fw 的 `isaac_smoke.sh`，最後移除世界。plan 裡原本的 `tests/check_fw_sim.py` 就是它，因為 graph 和 block 都在 fw 那邊，我們不另外寫一份。
- **結果**：fw-00 跑的和 `tests/check_fw_sim.sh` 跑的都通過。
  - rover 停在前方 0.981 m，世界時間 3.4 秒時第一次進入目標範圍。
  - 最後一秒只移動了 0.0001 m，truth 的 twist 為 0。
  - RTF 約 0.97（有相機的 render）。
- **查過的事**：第一次跑時，fw 看到 rover 靜止時 truth twist 有 0.25 m/s。原因是 fw 舊版的控制器在目標附近來回切換輪子方向，車身在原地抖動，所以不是世界的問題。靜止時，以及開動再停下之後，twist 都是 0。
- **使用者還不能用自己的驅動迴路**（fw 端的缺口 #1，導師早上會跟使用者確認）：ekf_nav 的 WheelBus / SpeedPid / WheelMotors 用的是自訂型別（WheelSpeeds、MotorCommand），要先有轉成 JointState 的 TypeAdapter，才能綁到世界的 wheels。世界端不需要改。

## S4 結果（2026-11-27）

- **camera / depth**（`perception.py`）：
  - 在 entry 的 frame 底下建一個 USD camera，看向 frame 的 +x（REP-103）。
  - 每台相機一個 replicator render product，大小是 entry 的 width × height，annotator 用 `rgb`（rgb8）或 `distance_to_image_plane`（32FC1，公尺）。
  - 某一步有相機到期時，世界 render 一次（`RenderingManager.render()`，所有相機共用），再讀 annotator，同時發布 `camera_info`（K 依水平 FOV 算出，`fov` 是世界自己的欄位，預設 90°）。
  - 要讓相機有畫面，需要三件事：
    - `/omni/replicator/captureOnPlay` 必須在 play 之前打開，否則 annotator 一直是空的。
    - 世界預設要放一盞 dome light，否則畫面全黑。
    - `rep.orchestrator.step()` 不要用：它跟 app 的關閉有關聯，而且一次要 45 ms。
- **lidar**：從 frame 出發、在它的 xy 平面上打一圈 PhysX raycast。
  - 世界自己的欄位：`samples` 預設 360、`fov` 預設 360、`range_min` 0.1、`range_max` 30。
  - 輸出 PointCloud2（只有打到的點，在 frame 座標），或寫 `scan: true` 時輸出 LaserScan（沒打到的是 inf）。
  - 打到自己這台機器人的點不算。
- **控制通道**：新增 `add_box`（name、size、position），放一個靜態、會碰撞的方塊，給測試用，也是場景的第一個積木。
- **主迴圈的例外**：`app.close()` 會讓程序以 0 結束，來不及印出 traceback（看起來就像「Simulation App Shutting Down」，什麼都沒說）。現在會先把 traceback 印出來。
- **驗證**（`tests/check_world.py`，兩台：r1 是 rover，r2 是有 depth 和 LaserScan 的變體，前方 2 m 有一面牆）：
  - r1/front：64×48 rgb8，10 Hz，加 camera_info。
  - r2/depth：80×60 32FC1，15 Hz。
  - r1/lidar：PointCloud2，10 Hz，95 點（牆的寬度約 90°）。
  - r2/lidar：LaserScan，5 Hz，87 點。
  - 其他 topic 的 rate 都正確。
- **資源**：
  - 兩台機器人，camera、depth、lidar 全開時，world 程序的 RSS 峰值是 5.8 GiB（VmHWM 6.09 GB），比 S0 空世界的 6.3 GiB 還低，所以 RAM 不是問題。
  - 頻寬（wall time，RTF 0.58 時量的）：

    | topic | 頻寬 |
    |---|---|
    | truth | 212 KB/s |
    | depth 80×60 | 185 KB/s |
    | camera 64×48 | 63 KB/s |
    | joints | 39 KB/s |
    | imu | 38 KB/s |
    | lidar | 6–9 KB/s |

  - **CPU 才是瓶頸**：
    - 一次 render 6–7.4 ms，一次 360 條光線的 lidar 掃描 7.5 ms（Python 每條光線呼叫一次）。
    - 只有一台 rover（camera 10 Hz、lidar 10 Hz）時 RTF 0.95。
    - 兩台時 RTF 0.58，因為兩台的相機時間沒有對齊，要分開 render，lidar 也加倍，每台每步還要發布約 0.7 ms。
    - 資料都照世界的時間，所以結果正確，只是比 wall time 慢。
- **S4 新增的待辦**：
  - [x] **lidar 改成一次批次 raycast**：可以用 Isaac 的 PhysX lidar（C++，`isaacsim.sensors.physx`，已經 deprecated）、RTX lidar（要 render），或自己用 warp 在 GPU 上打光線。目標是一次掃描小於 1 ms。（2026-11-28 做了：warp，一次掃描約 0.6 ms，見「lidar 改在 GPU 上」。）
  - [x] **對齊相機的 render**：rate 不同的相機也盡量在同一步 render，例如把到期時間取整到共同的格點，或允許最多晚一步。（已做，使用者決定：見「相機共用一個 render 時間格」。）
  - [x] **render 的延遲**：還沒量 annotator 給的是不是這一步的畫面（可能晚一個 frame）。可以讓相機前的物體在已知時間移動來量。
    - 2026-11-28 量了（`tests/check_render_latency.sh`：depth 相機以 0.3 m/s 開向牆，每張影像中央的深度對照 stamp 那一步的 truth），**確實晚一個 render**：影像比 stamp 舊 +100.00 ms（10 Hz，散佈 0.34 ms），也就是剛 render 完讀 annotator，拿到的是上一次 render（任何一次 app.update）的畫面。
    - 修法（不多 render，不加成本）：世界記下每次 render 的時間（`WorldServer.render`），影像用它顯示的那一次 render 的時間當 stamp。修好後 0.00 ms；加 `--render-dt 0.02`（相機以外也固定 render）也是 0.00 ms。
    - 結果：影像比 stamp 晚一個 render 才送出（10 Hz 時晚 0.1 s），像真的相機有一個 frame 的延遲，stamp 是畫面的時間。每個 epoch 的第一次相機 render 不送影像（這個 epoch 還沒有畫面）；reset 時會清掉 render 的時間。
    - 驗證：check_world（rate 與 stamp 都在 step 格上）、check_reset、fw 的 s7（lockstep，兩個 epoch 逐步相同）都通過。
    - fw-0d：fw 不假設影像的 stamp 就是它到達的那一步（bridge 照 header.stamp 收，不丟、不重排）。要注意的只有 `ON_SYNC`：依 stamp 配對影像的 block，`MAX_WAIT` 要比一個 render 長，和真的相機一樣由 block 自己設定。寫進協定的句子已交給 fw-0d，等 fw 的使用者同意。
  - [ ] 相機的雜訊、曝光都還沒做。lidar 的多層（`channels`）2026-11-28 做了。

## lidar 改在 GPU 上（2026-11-28，使用者同意）

S4 的 lidar 是 CPU 上的 PhysX raycast，Python 每條光線呼叫一次：一圈 360 條要 1.8 ms，多層做不到（16 層就要約 29 ms）。改成在 GPU 上打光線，順便做了多層。

- **先試了 RTX lidar，沒有採用**（`isaacsim.sensors.experimental.rtx`，探查用的程式在 session 的 scratchpad，沒有放進 repo）：
  - 能用：不帶 asset 的 OmniLidar prim 不必從 NVIDIA 的伺服器下載，掃描的樣式（層數、角度、頻率）都是 prim 的屬性；距離正確（2.500 m 的牆讀 2.500）。
  - 成本：一個 16×360 的 lidar 讓一次 render 多約 2 ms；讀出並解析一次掃描 0.25 ms；Isaac 預設的 128×3600 多約 5 ms，解析 1.1 ms。
  - 不採用的原因是時間：lidar 依 physics 的時間在自己的 tick 上掃描，但掃描顯示的場景比讀到它時舊 1 到 3 次 render，看 render 的頻率而定（只在 lidar 到期時 render 就是 2 次，10 Hz 時 0.2 s）；它的 `timestampNs` 是 tick 的計數，不是模擬時間；把它的 render product 關掉再打開，它就再也不掃描了；Isaac 的 zero-delay 設定（`hydraEngine.waitIdle`、`checkForHydraRenderComplete`）也沒有改變這些。要給正確的 stamp，就得看相機的 render 格怎麼排來推算，很脆弱。
  - 以後要模擬真的 lidar 型號（強度、材質、Ouster 的樣式）時可以再拿出來。
- **採用：自己用 warp 在 GPU 上打光線**（`world/fw_world/rayscene.py`、`raykernels.py`，warp 1.16 本來就在 Isaac 裡，`fw_sim.kit` 有 `omni.warp.core`）：
  - 打到的東西跟 PhysX 碰撞的一樣：每個有 `CollisionAPI` 的 prim（Cube、Sphere、Cylinder、Capsule、Cone、Plane、Mesh）在世界 bind 感測器時（加減機器人或方塊、reset）轉成三角形一次。不屬於任何機器人的（地面、方塊）合成一個靜態 mesh；地面的碰撞 Plane 在 PhysX 裡是無限大，這裡是邊長 2×10 km 的正方形。每台機器人一個 mesh，頂點跟著它所屬的 link。
  - 某一步有 lidar 到期時，先把每台機器人的 mesh 移到 PhysX 這一步的 link pose（一個 kernel，再 refit BVH；同一步不管幾個 lidar 只做一次），再打光線。所以掃描是這一步的場景，跟以前一樣看不到自己這台機器人，也不用 render。
  - Mesh 碰撞形狀打到的是它的三角形（PhysX 對會動的 mesh 可能用 convex 近似）；不屬於機器人的剛體目前當成靜態（現在場景裡沒有這種東西）。
  - robot.yaml 的 lidar 多了 `channels`（層數，預設 1）與 `vertical_fov`（上下總角度，多層時預設 30 度）；`scan: true`（LaserScan）只能一層。PointCloud2 的點一層一層排，從最低的一層開始。
- **結果**（`tests/bench_lidar.sh`，status 新增的 `lidar_ms`：一次掃描的 wall ms，含移動 mesh）：

  | lidar | 光線數 | 一次掃描 | 發訊息（每步平均） | RTF |
  |---|---|---|---|---|
  | 1×360 | 360 | 0.59 ms | 0.26 ms | 1.00 |
  | 16×360 | 5760 | 0.60 ms | 0.26 ms | 1.00 |
  | 32×1024 | 32768 | 0.62 ms | 0.27 ms | 1.00 |
  | 8 台，各 16×360 | 46080 | 0.55 ms | 1.61 ms | 0.59 |

  - 一次掃描的成本幾乎都是固定開銷（kernel 啟動、同步、讀回），跟光線數無關；以前一圈 360 條在 CPU 上 1.8 ms。8 台時剩下的成本是每台每步的 truth（見「physics 能不能讓 CPU 與 GPU 自己分配」）。
  - `tests/check_render_latency.sh` 現在也查 lidar（rover 加一個 16 層 lidar，開向牆，每次掃描正前方牆上的點對照 stamp 那一步的 truth）：depth 與 lidar 都比 stamp 舊 +0.00 ms（散佈 0.00 ms）。
  - `check_world`：範例 rover 的 lidar 10.0 Hz，牆在 2.9 m 時 71 點（一圈 360 條裡大約 ±35° 打到牆）。
- **順便找到的：rclpy 的 `uint8[]` 欄位給 `bytes` 非常慢**：一個 393 KB 的 PointCloud2，設定 `data` 要 28 ms、序列化 33 ms，因為 rclpy 一個一個元素檢查；給 `array.array('B')` 只要 0.03 與 0.2 ms。32×1024 的 lidar 本來每次掃描要約 100 ms 在這上面（RTF 0.61），改了之後 RTF 1.00。相機的影像也一樣改了（`sensors.as_uint8`）：64×48 的 rgb 影像以前每張約 1.5 ms，640×480 的 rgb 會是約 140 ms。
- [ ] lidar 的雜訊（距離的高斯雜訊，像 gps 的 `noise`）與強度還沒做。
- [ ] 不屬於機器人、會動的剛體（以後場景裡可以推的東西）要跟著 PhysX 的 pose 移動。

## P2 reset、P3 lockstep 結果（2026-11-27）

- **reset**（`coordination.ResetWait`）：
  - 觸發方式：控制通道的 `reset`，或 extension 的 ↺ Reset 按鈕。
  - 世界停止推進，發布 `op reset`（epoch + 1），然後等每個參與的框送來 ready，最多等 `--reset-timeout`（10 秒）。lockstep 時還要等 ready.cmds 裡的命令都到達（第 9 點）。
  - 等到之後，從 USD 重新載入 physics。timeline stop 會回到 play 時的狀態，所以每個機器人都回到放進來的位置，而且是靜止的。
  - 清掉維持中的命令和各項計數，odometry 重新起算，`/clock` 從 0 開始，更新 `/fw_sim/world` 的 epoch，最後發布 `op start`。
  - **注意**：USD 的 pose 在執行中會被寫回（render 時），所以「USD 裡存的就是放進來的位置」這個假設是錯的。reset 回去的是 timeline 開始 play 時的狀態。
- **lockstep**（`coordination.LockstepGate`，`--mode lockstep` / `fwSim.mode`）：
  - 第 0 步不帶資料。
  - 每一步依序發布：這一步的資料、`/clock`、`op step`（含這個 epoch 的 `sent`）。
  - 要推進下一步，必須所有參與的框都回了這一步的 done、每條連線 received + offset >= sent、每個命令 topic 世界收到的筆數 >= cmds。
  - 逾時：所有框都回了 done，只是連線或命令不足，超過 `--step-timeout`（2 秒）就照樣推進，記一次遺失，並把不足的筆數當成已到達（第 8 點；連線的 offset 在 reset 後保留，命令的 offset 在 reset 時清掉）。
  - 感測器與命令一律 reliable。
  - 沒有框時停在第 0 步。
  - truth 和 joints 每步都要發，所以不會跳步。
- **驗證**：
  - 單元測試：`tests/test_coordination.py` 11 個。
  - `tests/check_reset.py`（假裝成一個框）：
    - reset 後 rover 回到原點，速度為 0；
    - 維持中的命令被清掉；
    - `/clock` 從 0 開始；
    - 沒有送 ready 的框，在 10 秒逾時後照樣 start；
    - 連續兩次 reset，位置一樣。
  - `tests/check_lockstep.py`（假裝成一個框）：
    - 第 0 步 sent 為空；
    - 1000 步逐一推進，每個 `sent` 都到達；
    - 框不回 done，世界就等；
    - 命令遺失時，2 秒後推進並記錄一次；
    - reset 後新的 epoch 從第 0 步開始。
    - 用 Python 寫的框，約 170 步／秒。
  - fw-00 的 `isaac_smoke.sh s6`（reset，fw 4ad7738 / 7175063）：通過。
    - fw 執行 1.5 秒時，rover 正在行駛，此時送出 reset。
    - 停止值 0 在新 epoch 的命令之前到達 `/r1/wheels/cmd`。
    - 新的 epoch 從 t=0 起算；rover 從原點再走到 0.981 m，停在那裡。
    - fw 端因此修了兩個 bug：stamp 0 被當成「沒有 stamp」；reset 前的資料在 start 之後才到。
  - fw-00 的 `isaac_smoke.sh s7`（lockstep，fw 2bbb872）：通過。
    - 兩個 epoch 各 12 秒，中間 reset 一次。
    - 每個 truth 的 step 都剛好對應一筆命令，而且每筆都等於 GoAhead 對那一步 truth 的回答。
    - 停止值在 epoch 0 的最後一步到達（第 9 點）。
    - **兩個 epoch 的 truth 逐步完全相同（6001 步），fw 的命令也完全相同**：PhysX 在 CPU、4 條執行緒、沒開 enhanced determinism 的情況下，reset 後是決定性的（至少這個場景是）。
    - fw 端因此修了一個 bug：lockstep 下停在第 0 步的 `/clock` 被當成「暫停」。
  - `tests/check_fw_sim.sh <fw> s6|s7` 可以一個指令跑；s7 會自動以 lockstep 開世界。
- **extension 的生命週期 e2e**（`npm run e2e`，不需要 VS Code）：
  - 做法：用一個代替 `vscode` 的 stub，跑 extension 自己的 WorldController 和 Robots，對一個專用的世界（`fw_sim_e2e`、port 47813、domain 79）。
  - 流程：Start → 匯入 rover 成為 r1（sensors 都建好、清單記住）→ Stop → Start（清單用同一個名字放回 r1，沒有多出 r2）→ Reset（epoch + 1）→ Remove。全部通過。
  - 測不到、需要使用者手動確認的：選資料夾和輸入名稱的對話框、三個 view 與右鍵選單、狀態列、改設定後的重啟提示、Pull 的進度。
- **新增的待辦**：
  - [x] 主迴圈的 `spin_once` 原本每次只處理一個 callback，現在會一直處理到沒有待處理的為止（最多 64 個）。
  - [ ] 兩個 Isaac 世界同時跑（各約 6 GB）在 16 GB 的機器上還沒試過；目前測試都是一個一個跑。
  - [x] 接觸很多的場景，要確認是否需要打開 PhysX 的 enhanced determinism（`physxScene:enableEnhancedDeterminism`），lockstep 才會是決定性的。（不需要。2026-12-25：機器人撞進 48 個物件的堆，reset 後重跑，MuJoCo、Genesis、Isaac 的 CPU 與 GPU 都逐位元相同。已加進契約測試。）
  - [x] 跑 s7（lockstep）時，status 顯示每步 physics 2.5 ms，realtime 時是 0.45 ms。原因還沒查，可能和 lockstep 迴路一直在等（`spin(0.0005)`）、Kit 的 worker 搶 CPU 有關。結果是正確的，只是比較慢（RTF 0.39）。（已查清：和 lockstep 無關，是 rover 在動時 articulation 醒著，見「機器人在動時每步的成本」；2026-11-28 的 s7 是 2.06 ms。）

## 在真的 VS Code 裡測 extension（2026-11-27）

- `tests/test_vscode.sh`：在 fw 的 `fw-dev-editor:humble` 映像裡用 `xvfb-run` 跑真的 VS Code（@vscode/test-electron，VS Code 1.148，快取在 `fw-editor-cache` volume，和 fw 的 editor 測試共用）。
  - extension 透過主機的 docker CLI 和 socket，開一個專用的世界（`fw_sim_vscode`、port 47814、domain 80）。
  - repo 要掛在和主機相同的路徑，因為 docker 是在主機上解析 `-v` 的路徑。
  - 一定要加 `--init`：`xvfb-run` 當 PID 1 時收不到 Xvfb 的就緒訊號，會一直卡住（第一次跑就卡了 3 小時）。
- **測試 API**：`activate()` 只在 `ExtensionMode.Test` 時回傳 `{ ctl, robots, views, bar, ui }`。對話框都改成經過 `ui.pickFolder`、`ui.ask`、`ui.confirm`，測試可以換成自己的答案（和 fw editor 的做法一樣）。
- **12 個測試全部通過**（`extension/test/vscode/world.test.ts`）：
  - 每個 contributes 的命令都有註冊；
  - stopped 時，World view（含 Environment）和狀態列的內容正確；
  - Start 之後狀態列顯示速度和時間；
  - 匯入（回答兩個對話框）之後，Robots view 有 r1，以及 sensors、actuators、truth 各項的 topic；
  - 再匯入第二台 rover 時會先問，回答不要就不匯入；
  - 暫停與繼續；
  - fw launches 顯示一個送過 hello 的框（1/2 boxes、est 還沒 hello），以及一個被拒絕的框和原因；
  - Reset 之後 epoch + 1；
  - 從項目選單 Reload；
  - Restart 之後 r1 用同一個名字回來；
  - 從項目選單 Remove；
  - Stop。
- **還是要使用者手動確認的**：
  - 真的對話框長什麼樣子：選資料夾、輸入名稱、modal 警告；
  - view 的畫面與圖示，以及標題列和右鍵選單在各種狀態下是否出現（`when` 子句）；
  - 改設定後的重啟提示；
  - Pull 的進度通知（映像已經在本機，沒辦法測）。

## 機器人在動時每步的成本（2026-11-27）

- **原因**：s7 時 lockstep 每步要 2.5 ms，S3 時 base_twist 每步要 2 ms，其實是同一件事：**articulation 醒著**（機器人在動）時，PhysX 每步的成本約 2.1 ms。靜止時 PhysX 會讓它睡著，只要 0.42 ms。這跟 lockstep 無關，也不是 `set_root_velocities` 造成的。
- **拆開量**（rover 輪子 5 rad/s，每步的 `sim.step()`）：

  | 情況 | ms |
  |---|---|
  | 預設（32 次 position iteration，PhysX 把結果寫回 USD） | 2.1 |
  | 懸空空轉（沒有接觸地面） | 1.9：接觸只佔約 0.2 |
  | broadphase GPU / MBP / SAP | 2.4 / 2.3 / 2.1：差不多 |
  | 關掉 self-collision | 2.1：沒差 |
  | 不寫回 USD | 1.4（省 0.7） |
  | 32 → 8 次 iteration | 1.4（省 0.7） |
  | 兩個都做 | 0.7 |

- **已經改的**：在 `fw_sim.kit` 啟用 `omni.physx.fabric`，並設 `physics.updateToUsd = false`、`physics.updateVelocitiesToUsd = false`。
  - 相機改從 Fabric render。不寫回 USD、也沒有 Fabric 時，相機看不到機器人在動（畫面停在原處）。有 Fabric 時，相機會跟著動（實測過）。
  - USD 會一直保留放進來的位置，reset 回去的就是那裡。
  - 結果：輪子驅動時 1.76 ms，base_twist 時 1.78 ms，靜止時 0.5 ms。check_world、check_actuators、check_reset 都通過。
- **還沒改，要使用者決定**：articulation 的 solver position iteration 從 PhysX 預設的 32 降到 8，每步還能再省約 0.7 ms，但會影響物理的精度（輪子的 drive、接觸）。
  - 可以做成 robot.yaml 裡世界自己的欄位（例如 `solver_iterations: 8`），讓機器人的作者自己決定；
  - 或改成世界的預設值。
- S3 的待辦「base_twist 每步要多花約 2 ms」的原因，以這一段為準：不是 `set_root_velocities`，而是 articulation 醒著。

## S4 的 RTF：便宜的那幾項（2026-11-27）

- **lidar 快了 4.4 倍**：一次 360 條光線的掃描從 7.69 ms 降到 1.76 ms，結果逐點相同。
  - 做法：整圈光線一次用一個旋轉矩陣轉到世界座標，每條光線只剩 raycast 本身。
  - 一次 `raycast_closest` 約 6.3 µs，所以在 Python 裡已經接近極限。要再快，就要用批次（C++ 的 PhysX lidar 或 warp）。
- **訊息重用**：每個 topic 留著上一則 Imu、Odometry、JointState，下次只填欄位，不重新建構（`publish()` 當下就序列化完，所以可以安全重用）。
- **結果**：
  - 兩台機器人、camera、depth、lidar 全開：RTF 0.58 → 0.62。
  - 一台 rover：RTF 0.96。
- **剩下的大項**：
  - 兩台的相機時間沒有對齊（10 Hz 與 15 Hz）：使用者決定要對齊，見下一段。
  - Python 發布，每台每步約 0.5 ms。
  - 機器人在動時，PhysX 每步 1.8 ms（solver iteration，見上一段）。

## 相機共用一個 render 時間格（2026-11-27，使用者決定）

- **做法**（`protocol.due_on_grid`、`render_grid`）：
  - 世界裡所有相機共用一個 render 時間格，頻率是最快那台相機的 rate。
  - 相機只在格點上出圖：每跨過一個自己的週期（以格點數計），就在那個格點出一張。
  - 所以每台的平均 rate 完全不變，影像的 stamp 就是 render 那一步的世界時間。
  - 代價：影像之間的間隔會差到一個格點週期。例如 15 Hz 格上的 10 Hz 相機，是每 3 個格點出 2 張（間隔 0.067 或 0.133 s）。
  - 只有一種 rate（例如只有一台 rover）時，和以前完全一樣。
  - `--render-dt` 的固定 render 遇到同一步已經為相機 render 過時，就不再 render 第二次。
  - status 多了 `renders_per_s`（每 wall 秒的 render 次數）。
- **量測**（兩台機器人：r1 camera 10 Hz，r2 depth 15 Hz，各 30 秒）：

  | | 每世界秒 render 次數 | 一次 render | RTF |
  |---|---|---|---|
  | 對齊前 | 20 | 7.7 ms | 0.645 |
  | 對齊後 | 15 | 7.6–7.7 ms | 0.658、0.682（兩次） |

  - 省下的約是 5 × 7.7 ≈ 38 ms／世界秒，約 2.5%，和量到的相符。這個場景主要的時間不在 render，在 Python 發布與 physics。
- **驗證**：
  - check_world（兩台）：front 10.1 Hz、depth 15.0 Hz，其他 topic 也都在 rate 上，stamp 在 step 格上。
  - fw 的 s5、s7 通過；s7 兩個 epoch 逐步相同。
  - 單元測試 33 個通過。
- **待辦（之後）**：solver iteration 32 → 8（見上面），使用者說之後再做。

## 安裝成 .vsix（2026-11-27，使用者要求）

- `npm run package`（@vscode/vsce）產生 `extension/fw-sim-<version>.vsix`：18 個檔案，101 KB。
  - 世界端的 Python（`world/` → `dist/world`）包在裡面；世界的 docker run 從 extension 安裝目錄（`ctx.extensionPath`）掛載它，不讀這個 checkout。
  - 檢查過 vsix 內容：沒有任何指向 checkout 的路徑。
  - .vsix 已列在 .gitignore。
- 驗證：`tests/test_vscode.sh --vsix` 把 vsix 裝進一個用完即刪的 extensions dir，再對裝好的 extension 跑同一套真 VS Code 測試，13 個全過。
  - 多了一個測試，確認被測的是裝好的那份，不是 checkout。
  - 裝好的 extension 跑在 production mode，所以測試用 `FW_SIM_TEST_API=1` 拿到測試介面；平常使用時不會設這個變數。

## 機器人 repo 改用掛載（2026-11-27，使用者要求）

- **做法**：
  - Start 時，記住的每個機器人 repo 以唯讀 bind mount 掛到 `/robots/<robot.yaml 的 name>`（`docker.robotDir`、`robotMounts`）。這和 fw 端掛載的路徑相同（D10 草案，之後由世界在 `instances[].robot_dir` 回報）。
  - 放機器人時先查容器的 mounts（`docker inspect`）：已經掛載就直接用；沒有的話，用 docker cp 複製到同一個路徑。
  - Reload 一律重新讀 robot.yaml 與 URDF，所以 repo 裡的修改按 Reload 就看得到。
  - 移除的機器人不在記住的清單裡，下次 Start 就不會掛載。
- **世界正在跑時匯入**：選擇沿用 docker cp，而不是跳出重啟提示。
  - 掛載需要新的容器，重啟要 30 秒以上，而且每個正在跑的 fw launch 都會中斷。
  - docker cp 可以立刻放好，下次 Start 起自動改成掛載；這段期間 Reload 會重新複製，所以修改一樣看得到。
  - Robots view 的 folder 會標示 *copied in* 或 *mounted*。
- **限制**：
  - 一個世界裡，同一個 robot 名稱只能來自一個資料夾（`/robots/<name>` 只有一個）；匯入另一個 checkout 會被拒絕，錯誤訊息會指出第一個資料夾。
  - 世界在容器裡是 uid 1234，所以資料夾必須讓其他使用者讀得到；讀不到時，匯入會先擋下並給出 `chmod -R o+rX`。
  - 掛載的來源是 host 路徑，所以 VS Code 必須和 docker 在同一台機器上。這和以前一樣，extension 本來就在 host 上執行 docker。
- **測試**：
  - unit 11 個；`npm run e2e` 全過：即時匯入是 copy；重啟後改成 mount，而且是唯讀；改了 robot.yaml 按 Reload 會生效；第二個 checkout 被拒絕；移除後再重啟，掛載就不在了。
  - 真 VS Code 測試 14 個（dev 與 `--vsix` 都通過），多了「改 robot.yaml → Reload」一項。測試用的是暫存的 rover 副本，不會改到 repo 裡的範例。
  - `tests/test_world.sh` 也改成把 examples/rover 掛到 `/robots/rover`；fw 的 s5 通過。

## 改成一個 robots root（2026-11-27，使用者回饋；與 fw-00 的 D10 一致）

- 這一段取代上一段「每個 repo 各自掛載」的做法：
  - 新設定 `fwSim.robotsRoot`（host 路徑，預設 `~/robots`）。Start 時只把它以唯讀方式掛載到 `/robots` 一次。
  - 這個資料夾底下的機器人直接從 `/robots/<name>` 放，不用複製，世界正在跑時匯入也不用重啟。Import 的資料夾選擇器會先開在 root。
- **名稱規則**（與 fw-00 約定，D10 f554101）：
  - root 底下的機器人，必須是 root 的直接子資料夾，而且資料夾名稱等於 robot.yaml 的 `name`。不符合時匯入會被拒絕，訊息會說要改資料夾名稱或 name。fw 的 `fw check` 也會拒絕。
  - 這樣兩邊的 `/robots/<name>` 都是同一個真實的資料夾，不需要 symlink、容器內的複製或路徑轉換。
- root 以外的資料夾：用 docker cp 複製到 `/tmp/fw_sim/robots/<name>`（`/robots` 是唯讀的，放不進去），並提示使用者一次可以把它移進 root。
  - 這種機器人在 /fw_sim/world 裡沒有 `robot_dir`；沒有設定 root（或資料夾不存在）時，所有機器人都沒有 `robot_dir`。
  - fw 讀的是自己掛載的 `/robots/<name>`，再和世界送來的 `hardware` 逐項比對；所以複製的機器人只要內容相同也能用。
- 仍然是一個名稱只能有一個 checkout；root 資料夾本身也要讓其他使用者能進入（o+x）。
- 測試一律用自己的 root，不會碰使用者的 `~/robots`：
  - `npm run e2e` 全過：root 唯讀掛載；即時匯入直接走掛載、沒有複製；改了 robot.yaml 按 Reload 會生效；名稱不符被拒；root 外的資料夾會複製，而且只提示一次；第二個 checkout 被拒；重啟後一個走掛載、一個走複製；reset；移除。
  - unit 12 個。
  - 真 VS Code 測試 14 個，dev 與 `--vsix` 都通過。
  - `tests/test_world.sh` 把 `examples/` 當 root 掛到 `/robots`。

## D10 第 1a 階段，世界端：`hardware:` 與 `robot_dir`（2026-11-27，使用者同意 D10）

- **robot.yaml 的 `hardware:`**（`protocol.check_hardware`，extension 的 `robot_yaml.checkHardware` 規則相同，所以選資料夾時就會報錯）：
  - 名稱 → `{value, unit, doc}`。值是數字、bool、字串，或數字的 list。
  - 數字（與整串 list）一定要有單位表裡的單位：m cm mm rad deg s ms kg m/s rad/s rpm N N*m A V Hz 1。bool 與字串不能有單位。`doc` 選填，而且必須是文字。
  - 多出別的鍵、空的 list、混了別的型別的 list，都是錯誤。YAML 的 `unit: 1` 會被解析成數字 1，所以視為 "1"。
- **資料夾名稱**：robot.yaml 在 `/robots/<資料夾>/` 下時，資料夾名稱必須等於 `name`。世界端也會檢查（`load_robot`），不只 extension。
- **/fw_sim/world**：
  - 加 `"proto_minor": 1`，沒有這個欄位表示 0。
  - 每個 instance 加 `hardware`：照 robot.yaml 原樣，數值照 YAML 解析，不換算；沒有 `doc` 時不帶；沒有這一段時欄位不存在。
  - 每個 instance 加 `robot_dir`：只有從 robots root 建的機器人才有，值是 `/robots/<name>`；複製進來的沒有。
- **examples/rover** 加了 `hardware:`：wheel_radius 60 mm、track 0.34 m、max_wheel 30 rad/s，和 URDF 相符，也和 D10 的例子相同。
- **測試**：
  - Python 37 個、extension 13 個；`check_world` 多了 D10 的檢查，在測試世界通過：r1 從 `/robots/rover` 建，有 robot_dir 與 hardware；r2 是複製進來的，兩者都沒有。
  - 真 VS Code 測試（`--vsix`）14 個通過。
  - fw 的 s5 與 s7 目前會失敗：box ctl 在 fw 端 segfault。把我的修改 stash 起來之後一樣會失敗，所以原因是 fw 尚未 commit 的 1a 工作；4717e3a 時 s5 是通過的。
- **gps**（下一步，已與 fw-00 約定）：
  - 原點是世界的設定 `fwSim.geoOrigin`，放在 /fw_sim/world 最上層的 `geo_origin`；robot.yaml 的 gps 項目沒有 origin。
  - NavSatFix 在 `/<ns>/<name>`，位置用 frame 的世界位置（含 offset），換算公式採 fw-00 提的那一個。
  - 雜訊依 (instance, sensor) 與 epoch 決定 seed，所以 lockstep 仍然 deterministic。

## gps 感測器（2026-11-27，使用者同意；與 fw-00 約定，D2 與協定）

- **robot.yaml**：`gps: { kind: gps, frame: gps_link, rate: 5, noise: { horizontal: 0.5, vertical: 1.0 } }`。
  - `rate` 必填；`noise` 是以 m 為單位的高斯 sigma，預設 0；`frame` 預設是 sensor 的名稱。
  - 沒有 `origin`：寫了會被拒絕，因為地點屬於世界，不屬於機器人。
- **世界**：
  - `--geo-origin LAT,LON,ALT`（extension 的設定 `fwSim.geoOrigin`，預設 47.3977, 8.5456, 488.0；lat 在 [-90, 90]、lon 在 [-180, 180]）。
  - /fw_sim/world 最上層加 `geo_origin: {lat, lon, alt}`，與 D10 同一個 proto_minor 1。
- **訊息**：
  - sensor_msgs/NavSatFix，topic 是 `/<ns>/<name>`，stamp 用 sim 時間，frame_id 是 `frame`。
  - status 是 STATUS_FIX、SERVICE_GPS；covariance 是 diag(h², h², v²)，type 為 DIAGONAL_KNOWN。
  - 位置是 frame 在世界中的位置（含相對 link 的 offset）加上雜訊，再用協定的公式換算（`kinematics.navsat`，R = 6378137，fw 可以精確反算）。
- **雜訊的 seed**：
  - 依 (instance, sensor) 決定，每次 reset 從頭開始，所以每個 epoch 在同一步得到的雜訊都相同。
  - 這和當初跟 fw-00 說的「seed 包含 epoch」不同：包含 epoch 的話，用 gps 的圖在兩個 epoch 會有不同的命令，s7 的逐步比對就會失敗。
  - 量測：兩個 epoch 在相同步的 12 個 fix 完全相同（差 0 mm）。
- **rover**：URDF 加了 `gps_link`（base_link 的 (-0.10, 0, 0.25)），robot.yaml 加了上面那一項 gps。
- **測試**：
  - check_world 檢查 gps（`--at-rest`）：5.0 Hz，平均 fix 在 truth 附近（antenna 的 offset），水平散佈 0.508 m（sigma 0.5），status 與 covariance 都正確。
  - Python 39 個、extension 14 個、`npm run e2e`、真 VS Code `--vsix` 14 個，全部通過。
- **fw 的 smoke**：`check_fw_sim.sh` 改用自己的 cache volume（`fw-sim-cache-fwsim`，可以用 `FW_SIM_SMOKE_CACHE` 改）。之前 s5、s7 的 segfault，是兩邊同時 build 進 fw 的 `fw-sim-cache` 造成的（fw-00 查出來的），不是程式的 bug。等 fw-00 說 fw 的 tree 穩定之後再重跑 s5、s7。

## D10 1a gate 通過（2026-11-27）

- fw-00 在測試世界跑完整個 1a gate，全部通過：
  - nav_live 用 sim target：hardware 從世界取得，並與 fw 端的 `/robots/rover` 比對；gps 綁到 r1 的 gps，EKF 收到 219 次 gps 更新。
  - s5、s6 是 realtime 世界；s7 是 lockstep 世界，兩個 epoch 的 truth 與命令完全相同。
- 我用自己的 cache（fw-sim-cache-fwsim），從 fw 的 5ce704c 重跑 s5、s6、s7，全部通過：
  - s5：0.981 m。
  - s6：reset 時輪子先收到 0，下一個 epoch 才收到新命令。
  - s7：6001 步逐步相同，6000 個命令相同。


## robots root 必填、拿掉 docker cp（2026-11-27，使用者 bug 與決定，經導師 fw-sim-57）

- **bug**（7620a8c）：使用者沒有 `~/robots`，所以 rover 走了 docker cp。cp 以 root 建立 `/tmp/fw_sim`，世界（uid 1234）就建不了 `/tmp/fw_sim/usd`，匯入時出現 `Errno 13`。
  - 修法：世界開機時就自己建立 `/tmp/fw_sim/usd`（`main.py`）。e2e 檢查 `/tmp/fw_sim` 與 `usd/` 都屬於世界的使用者。
  - 之前的測試沒抓到，因為第一個匯入的機器人都走掛載，usd 先被世界建好了。
- **使用者決定**：取代上面「root 以外的資料夾用 docker cp」那一段。
  - `fwSim.robotsRoot` 沒有預設值。沒設定或資料夾不存在時，Start 與 Import 都會被擋下（`RootProblem`），提示附 **Set robots root…**（選資料夾，存成設定，再重做剛才的動作）。
  - root 以外的資料夾一律拒絕，不再複製：訊息會說移進 root，或改 root。記住的機器人不在 root 裡時，Start 後也會用同樣的提示回報，不會複製。
  - 世界跑著時 root 改了（或世界是沒掛 root 時啟動的）：匯入被拒，提示附 **Restart the world**。設定 root 時世界在跑，也會先問要不要重啟。
  - 新命令 `fw sim: Set the robots root…`。`docker cp`、`/tmp/fw_sim/robots`、Robots view 的 *copied in* 都拿掉了；因為一律掛載，`robot_dir` 一定會有。
  - 測試一律明確指定 root：`tests/test_world.sh` 用 `FW_SIM_TEST_ROBOTS`（預設 `examples/`）；`check_fw_sim.sh` 明確設定，並把同一個 root 也掛到 fw 容器的 `/robots`；e2e 與 VS Code 測試用各自的暫存 root。
- **測試**：
  - `npm run e2e` 20 項全過：沒 root 時 Start 與匯入都被拒；root 不存在時被拒；不可讀的資料夾被拒；root 唯讀掛載；`/tmp/fw_sim` 屬於 1234；從 `/robots/rover` 匯入；Reload 會生效；名稱不符、root 外、第二個 checkout 被拒；r2；root 改了就要重啟；重啟後兩個都回來；記住的 root 外機器人會回報、不會複製；reset；移除。
  - unit 14 個。

## 接 fw 的 refactor：`robots:` 寫法，以及這邊的 refactor（2026-11-28，fw-0d 交接）

- **fw 那邊改了什麼**（fw `85fe765`、`9b39255`、`6ee1de9`，`feat/sim`，沒有 push）：圖的機器人只寫在 `robots:`，`sim:` 只剩 `mode` 與 `step_timeout`，舊的 `sim: { robot, instance }` 是錯誤。交接清單是 `docs/plans/2026-11-28-plan-fw-robots.md`，四處都改了：
  - `docs/quickstart.md`「在 fw 那邊連進來」與「lockstep」改成 `robots: rover: { kind: rover }`，另外說明 `instance` 寫在同一項、`sim:` 只放世界的設定。
  - 匯入第二台同種機器人時的確認訊息改成 `robots: <name>: { kind: rover, instance: r2 }`；真 VS Code 測試現在會檢查這句。
  - 本計畫 S2 的「重新連線要靠的名字」。
- **與 fw-0d 確認的交握**：
  - fw 從 `/fw_sim/world` 讀的欄位沒有變多：C++ 讀 proto、mode、instances 的 ns、robot、fw_robot、sensors、actuators；editor 讀選用的 `robot_dir`。`proto_minor`、`geo_origin`、`robot_yaml` fw 都不讀。
  - 協定文件的控制訊息表由 fw 的測試固定格式，要改會先通知。fw 的測試不讀 fw_sim 的檔案（fw 不依賴 fw_sim），所以比對放在這邊，而且只對照文件，不對照 mock 的內部名稱。
  - fw 第 5 階段（lockstep 的等待改成通知）只改框的內部，線上的訊息與順序不變。
- **這邊的 refactor**（照 fw 的 R4：規則只有一個出處，跨語言用測試比對）：
  - 協定 topic 與 QoS 集中在 `protocol.TOPICS`（形狀同 fw 的 mock），`ros_io.py` 從它建每個 `/fw_sim/*` 與 `/clock`。
  - instance 的 topic 名稱集中在 `protocol.sensor_topic` / `actuator_topic` / `truth_topic`；sensors、actuators、`/fw_sim/world` 都用它們。Robots view 不再自己拼 topic，改讀世界在 instance summary 裡給的 `topics`。
  - `msg_class` 只剩 `ros_io.py` 一份（原本 sensors 與 actuators 各一份）。
  - `tests/fixtures/contract.yaml`：robot.yaml 的 63 個案例與共用的常數，`protocol.py` 與 `robot_yaml.ts` 都跑，要得到相同的結論與相同的訊息。取代兩邊各自寫的案例。
  - `tests/check_contract.py <fw>`：用 fw 自己的 regex 讀 sim-protocol.md（中英），比對 proto、fw_robot、最新的 proto_minor、控制 topic 的 QoS、感測器與致動器的種類、型別與 topic、truth 的 topic、robots root、名稱規則、hardware 的名稱規則與單位、gps 的 R。故意改壞的 7 種都會失敗。
  - extension 的 `settings.ts`：設定的形狀、預設值與檢查從 `config.ts` 分出來（不 import vscode）；單元測試比對預設值與 `package.json`。`GEO_ORIGIN` 只剩這一份（`main.py` 的預設值改用 `protocol.GEO_ORIGIN`）。
  - 拿掉已經不成立的「複製」說法（docker cp 早就拿掉了）。
- **行為變更**（都只在出錯時看得到，或讓兩邊一致）：
  - 名稱違規的訊息改用 fw 的句子：robot.yaml 的 `name` 與實例名稱是「a robot's name uses only a-z, 0-9 and _」，感測器與致動器名稱是「a name uses only a-z, 0-9 and _」。
  - Python 與 TS 原本不一致、現在一致（也和 fw 的 robot.yaml 規則一致）的地方：`rate: true` 拒絕（Python 原本接受）；`joints` 必須是名稱的 list（Python 原本接受一個字串）；`sensors: []` 拒絕（Python 原本當成空的）；`kind` 是 list 時給錯誤訊息（Python 原本直接丟例外）；`truth` 必須是 list（原本 Python 會把字串拆成字母，TS 會丟例外），同一個 link 寫兩次是錯誤；custom 的 `type` 必須是 `pkg/msg/Name`；沒有 `fw_robot` 或 `name` 時說「is required」。
  - 世界的 `load_robot` 也檢查 model 在機器人的資料夾裡、而且存在（原本只有 extension 檢查資料夾；世界在放的時候才發現檔案不在）。
  - `RobotError` 改成 `ValueError`：控制通道把它當成有原因的拒絕回報，不再印 traceback。
  - 資料 topic 一律 reliable、keep_last 10（`protocol.DATA_DEPTH`、`ros_io.data_qos`），realtime 也一樣：**`fwSim.sensorQos` 與 `--sensor-qos` 拿掉了**。
    - 原因（fw-0d 查到）：fw 的框以 reliable、深度 10 訂閱世界的感測器 topic，而且圖改不了（sim target 會清掉被綁定 block 的 `ros:`）。DDS 的 reliable reader 不和 best_effort writer 配對，所以設成 best_effort 時 fw 收不到任何感測器資料。
    - 使用者決定協定在 realtime 也規定資料 topic 一律 reliable（fw `21ff02e`，sim-protocol.md 中英），以及 fw_sim 拿掉這個設定（不是只留 reliable 一個選項）。`check_contract.py` 也比對這條規則和深度。
    - 命令的訂閱原本也跟著這個設定，現在一樣是 reliable。
    - 以後世界和 fw 跨機器跑、遇到延遲時，再考慮讓 fw 在 realtime 改用 best_effort 訂閱。
- **驗證**：
  - 單元測試：Python 39 個、extension 16 個，typecheck 無誤；`check_contract.py ~/Desktop/code/fw/fw` 通過（fw `21ff02e` 之後的文件）。
  - 測試世界（真的 Isaac）：`check_world --at-rest`（每個 topic 的 rate、stamp、frame、D10、gps）、`check_actuators`、`check_reset` 都通過，log 沒有 traceback。
  - fw 的 smoke，fw `6ee1de9`（fw 的 refactor 之後第一次用真的 Isaac 跑），`check_fw_sim.sh`：
    - s5：通過。rover 停在 0.981 m，世界時間 3.5 秒時第一次進入目標範圍；最後一秒移動 0.0001 m。
    - s7：通過。兩個 epoch 都是 0.981 m；每個 truth 的 step 剛好一筆命令；停止值在 epoch 0 的最後一步到達；兩個 epoch 的 truth 逐步相同（6001 步），命令也相同（6000 筆）。
    - 這兩次跑的世界還有 `--sensor-qos`；拿掉它之後，資料 topic 的 QoS 值和之前完全相同（reliable、volatile、keep_last 10）。
  - `npm run e2e`（拿掉 `--sensor-qos` 之後）：20 項全過。
  - 真 VS Code 測試 `tests/test_vscode.sh --vsix`（0.1.2 的 vsix 裝好後測）：15 個通過，包括第二台 rover 的確認訊息寫 `robots: <name>: { kind: rover, instance: r2 }`。
- **待使用者決定**（fw-0d 提出）：
  - [x] `fwSim.sensorQos: best_effort` 會讓 fw 收不到感測器資料：已決定並完成，見上面「資料 topic 一律 reliable」。
  - [x] `robot_dir` 現在對 extension 放的機器人一定會有（root 必填）。要不要在協定裡改成必有：使用者 2026-11-28 決定**先不改**，維持選用；fw 目前不需要依賴它。
- **新的待查**：
  - [x] 2026-11-28 測試世界第一次啟動時，Isaac 在 Vulkan 初始化（`libcarb.graphics-vulkan`、`gpu_foundation`）時 segfault，log 說「GPU crash is detected」；那時 fw_world 的程式還沒開始跑。第二次啟動就正常。原因未知（driver 595.84）；再發生時看 `kit/logs` 裡的 `.nv-gpudmp`。
    - 2026-11-28 查清楚了（主機的 kernel log，`journalctl -k`）：那次啟動時，NVIDIA driver 配**主機記憶體**失敗（`NV_ERR_NO_MEMORY`，`NV01_MEMORY_SYSTEM`，`system_mem.c`），接著是 Xid 32，Isaac 的 Vulkan 初始化就當掉了。
      - 這種失敗今天只出現 3 次，都在下午第一批的 Isaac 啟動；之後幾十次啟動都沒有。
      - 主機開機 68 天，記憶體很零碎：Normal zone 一塊 2 MB、4 MB 的連續空間都沒有（`/proc/buddyinfo`），kernel 的 compaction 有 71% 失敗（`/proc/vmstat`：37134 次 stall、26379 次 fail）。所以一天的第一批啟動配不到大塊的連續記憶體；kernel 整理過之後就好了，第二次啟動都正常。
      - 這是主機的狀態，世界改不了。處理：extension 遇到 Isaac 在開機時、還沒回應之前就因 GPU 當掉（log 有 `GPU crash is detected` 或 crashreporter 的 `[crash]`），會自動再啟動一次，並在 log 說明原因（`docker.bootCrash`、`WorldController.start`）；`tests/test_world.sh start` 也一樣。e2e 用一個印出這行就結束的容器代替第一次啟動，確認會自動重來（2 次啟動，世界正常）。
      - 主機那邊能做、但要 sudo、這裡沒有做的：啟動前 `sudo sysctl -w vm.compact_memory=1` 先整理記憶體，或調高 `vm.compaction_proactiveness`（現在是 20）。
      - 另外 11-26、11-27 各有一次 Xid 31（MMU fault），11-28 14:51 那次是 `flush_changes()` 實驗造成的 CUDA error 700。
- [x] **全部在 CPU 上跑之後 GPU 在做什麼**（2026-11-28，使用者問）：只有 render。量的是 `nvidia-smi`，每秒取樣 10 秒：
  | | GPU 使用率 | VRAM | 功耗 |
  |---|---|---|---|
  | 沒有世界 | 0% | 38 MiB | 7 W |
  | 空的世界 | 0% | 1.8 GB | 30 W |
  | rover，相機 10 Hz | 5% | 2.6 GB | 45 W |
  - 一次 render 約 6 ms（RTX，64×48 也一樣，固定成本為主）；同一個 render 格上的相機共用一次。
  - GPU 還可以做的：lidar 改成在 GPU 上打光線，取代 CPU 上每圈 1.8 ms 的 Python raycast（2026-11-28 做了，warp：見「lidar 改在 GPU 上」）；相機與 depth 的雜訊在 GPU 上加（還沒做）；要 deformable、particle 時，physics 再改回 GPU（rigid 的機器人到 32 台 GPU 都沒有比較快，見下一項）。
  - 目前的瓶頸是 CPU 和 RAM，不是 GPU：VRAM 用了 2.6 / 16 GB。
- [x] **physics 能不能讓 CPU 與 GPU 自己分配**（2026-11-28，使用者問）：一個 PhysX 場景同時只能在一個 device 上，換 device 要停下 timeline 再 play（等於重新載入 physics），所以只能在 Start 或 reset 時依場景大小選。先量了交叉點：世界加了 `--physics-device cpu|gpu`（預設 cpu），`tests/bench_physics.sh` 放 N 台只有關節、base_twist 與 truth 的 rover（沒有相機、lidar），全部以 0.3 m/s 開，`--rtf 0`（能多快就多快），取 5 秒的 `status` 平均。
  | 台數 | CPU physics | GPU physics | 整步（CPU） | 送出指令 | 發訊息 | RTF |
  |---|---|---|---|---|---|---|
  | 1 | 0.35 ms | 1.79 ms | 1.37 ms | 0.08 ms | 0.33 ms | 1.46 |
  | 4 | 0.59 ms | 0.58 ms | 2.77 ms | 0.24 ms | 1.07 ms | 0.72 |
  | 16 | 1.62 ms | 1.59 ms | 8.76 ms | 0.89 ms | 4.24 ms | 0.23 |
  | 32 | 2.97 ms | 2.95 ms | 17.07 ms | 1.81 ms | 8.63 ms | 0.12 |
  - 結論：到 32 台 GPU 都沒有比 CPU 快（4 台以上一樣，1 台時 CPU 快 5 倍），所以不做自動選擇，預設留在 CPU；`--physics-device gpu` 留給以後的大場景或 deformable、particle 再量。兩種 device 的 RTF 一樣，因為瓶頸不在 physics。
  - 機器人多時真正的成本在 Python 這邊，每台每步約 0.5 ms：發訊息每台每步 0.27 ms（這個 rover 每步兩則：truth 與沒有設 rate 的 joint_state，也就是每台每秒 1000 則，每則約 0.13 ms，含讀 tensor view 與 rclpy 序列化），送出指令每台 0.06 ms，其他（`spin_once`、控制通道）每台約 0.1 ms。32 台時 physics 只佔一步的 17%。
  - status 多了 `apply_ms`、`publish_ms`（每步送出指令、發訊息的 wall ms），跟 `step_ms` 一起看。
  - [ ] 機器人多（十幾台以上）時要省的是這部分，不是換 device：所有機器人共用一個 articulation view、一次讀完 tensor（現在每台各讀一次）；truth 與 joint_state 給預設 rate（現在沒設就是每步）；再不夠就把發訊息搬到 C++（OmniGraph 的 ROS 2 publisher 或自己的 rclcpp）。
