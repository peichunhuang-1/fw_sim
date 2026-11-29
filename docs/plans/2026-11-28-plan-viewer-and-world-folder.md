# 計畫：觀眾相機（可視化）與世界資料夾

> 狀態：2026-11-29 W-1、V-0、V-1 做完（見「分期」）；V-2、W-2 還沒做。2026-11-28 使用者提出兩項功能。先做評估與「和現在實作的矛盾」分析，和使用者一項一項對過之後才開始做。W1–W11、V8–V10 已決定；V1–V7 使用者要先 survey（結果在「V1–V7 survey」）；mode 與 W9 的細節、survey 帶出的選擇在「還沒決定」。

使用者的需求（原話整理）：

1. **模擬的可視化**：觀眾相機。可以掛在機器人上方或下方多一個 view；可以跟隨（跟隨的規則可以編輯或選擇）；或固定視角；或在 webview 裡像一般 3D viewer 那樣即時控制視角。後者隔了一層模擬的 API 會有延遲，操作要用預測之類的算法補掉，參考遠端介面的做法。顯示在 webview，點相機就跳出來，關掉就不 render。
2. **世界綁定專案資料夾**：現在世界在 extension 編譯完之後就改不了。這是世界編輯 extension，應該依附在專案上：至少要開一個資料夾，裡面有描述世界的檔案；可以建立預設的，但不能沒有。先做到綁定資料夾（機器人是機器人，世界是世界），之後再做編輯、放物件。

## 順序

- [ ] 建議**先做 2 再做 1**：固定相機的位置與跟隨規則要存在世界檔裡。（使用者還沒回這一項。）

## 需求 2：世界資料夾

| # | 現在 | 決定（2026-11-28） |
|---|---|---|
| W1 | 場景寫死在 `main.py`（`GroundPlane`、`DomeLight`）；`add_box` 不存檔。 | 世界檔描述地面、光、物件；伺服器照它建。 |
| W2 | 匯入的機器人記在 `globalState`（整台機器共用），只有 host 資料夾與 ns，不記位置。 | 搬進世界檔：`robots: { r1: { robot: rover, pose: … } }`，以 robot.yaml 的 `name` 指 robots root 裡的資料夾。robots root 仍是機器設定。舊清單第一次開時提議寫進世界檔。 |
| W3 | 全部是 VS Code 設定。 | 會改變結果的放世界檔（`geoOrigin`、`physicsDt`、名字），怎麼跑的留設定（`rtf`、`renderDt`、`cpuThreads`、image、container、port、ROS）。**`mode` 兩種都能跑，由 fw 決定，世界被動接受**（細節見「mode 由 fw 決定」）。 |
| W4 | 沒開資料夾也能 Start。 | 沒有 workspace folder 或沒有世界檔時擋下，World view 給「Create a default world here」。多根工作區用有世界檔的那個，不只一個就問。 |
| W5、W6 | — | YAML（`world.yaml`，`fw_world: 1`，可以引用資料夾裡的 USD）。只有 TS 讀、驗證、寫；用控制通道送 JSON 給世界。 |
| W7 | 一台機器一個容器，任何視窗都會 attach。 | 容器加上世界資料夾的 label；資料夾不同時給「停掉它、開這個」。 |
| W8 | `/fw_sim/world` 是程式碼的掛載點。 | 世界資料夾在容器裡唯讀掛在 `/scene`；extension 在外面改檔。 |
| W9 | 世界跑著時匯入、移除、Reload 都會即時生效。 | **一律不即時套用修改：只有世界暫停或停止時才能改**（細節見下面）。 |
| W10 | reset 回到放的位置。 | 放的位置就是世界檔的 pose。 |
| W11 | 伺服器與測試都不帶世界。 | 預設模板只放一份，Create 複製它；伺服器一定要拿到世界；測試全部帶 fixture 世界。 |

### W9 的細節（建議，待確認）

- 世界在跑時，匯入、移除、Reload 都會被擋下，提示裡附 **Pause**。這取代現在「跑著也能匯入」的做法（使用指南與測試要跟著改）。
- 暫停時加機器人：現在的程式碼在不推進時會 timeline stop/play 重新載入 physics，其他機器人會跳回放的位置。要改成延到繼續後的第一步再 bind（沿用現有的「下一步再 bind」），其他機器人才會留在原地。
- 世界跑著時存了 `world.yaml`：不套用，World view 顯示「有修改，暫停後套用」。暫停時存檔，就立刻套用。
- `physicsDt`、`geoOrigin` 暫停時也不套用，下次 Start 才生效（跳 Restart 提示）。地面、光、物件、機器人在暫停時套用。
- 測試裡在跑的世界中加機器人的地方（`test_world.sh rover`、`check_add_robot`、`check_render_latency`），改成先暫停，或直接寫在 fixture 世界裡。

### mode 由 fw 決定（使用者 2026-11-28 的方向；建議細節，待確認，要和 fw 協調）

- **矛盾**：fw 在送 hello **之前**就檢查世界的 mode，不同就啟動失敗（`fw/src/ros/sim_world.cpp:106-108`：「the world runs X and the graph's sim: mode is Y」）。所以世界要被動接受 mode，**fw 也要改**，協定要加一條（proto_minor 2）。
- 建議的協定修訂：
  1. `/fw_sim/world` 多一個 `"mode_follows": true`，表示世界會照 fw 的 mode 切換。fw 看到它時，mode 不同也不失敗，照樣送 hello（帶自己的 mode），然後在 `connect_timeout` 內等 `/fw_sim/world` 的 `mode` 變成自己的。沒有這個欄位的舊世界，維持現在的檢查。
  2. 沒有任何 launch 參與時，世界收到另一種 mode 的 hello，就開一個新 epoch 切過去：場景回到放的位置、時間從 0 開始；lockstep 時發第 0 步，再重發 `/fw_sim/world`。沒有別的框要等，所以不需要 ready。
  3. 已經有 launch 參與時，另一種 mode 的 hello 照現在的規則拒絕，原因寫在兩邊的介面上。
  4. 所有 launch 都離開後，世界留在原來的 mode，不自動切回。lockstep 就停在那一步，看起來像暫停，觀眾相機照樣看得到。剛開機時是 realtime。
- extension 拿掉 `fwSim.mode`；World view 顯示目前的 mode，以及是哪個 launch 決定的。`--mode` 留作開機時的 mode，給測試用。
- 要 fw 那邊做的：`sim_world.cpp` 的檢查、等待 mode 變過來、協定文件（中英）、mock、smoke 測試。使用者確認上面的細節之後，再交給 fw 的 session。

## 需求 1：觀眾相機

| # | 決定 |
|---|---|
| V5 | 觀眾相機定義在世界檔的 `views:`，掛在某台機器人的某個 link 上加 offset。不寫進 robot.yaml，不出現在 `/fw_sim/world`，不發 ROS topic。 |
| V8 | 跟隨在世界裡算：每次 render 讀 truth pose，在模擬時間裡平滑。三種：`full`（剛性掛在 link 上）、`yaw`（只跟航向，水平保持）、`world`（只跟位置）；另有 `offset`、`look_at`、`smooth`。 |
| V9 | 一個 view 列出觀眾相機與機器人的感測器相機。感測器相機直接顯示已發布的那張，不多 render。 |
| V10 | 畫面串流在 e2e 測；預測、重投影的數學做單元測試；webview 只測開得起來、收得到畫面。無頭 VS Code 沒有 WebGL2（實測 `webgl2: false`）。 |

### V1–V7 survey（2026-11-28，實測）

量測用的 probe 放在 scratchpad（`view_probe/`、`webview_codecs/`），不在 repo。場景是世界的 Kit app（`fw_sim.kit`、CPU physics、1 條 Kit 執行緒），在自己的容器裡跑，沒有碰使用者的世界。

**V1：render 的成本**

| | 一次 render（主執行緒） |
|---|---|
| 只有一台 64×48 的感測器相機 | 5.3–5.8 ms |
| 加一個 640×360 的觀眾 render product | 8.3 ms |
| 加一個 1280×720 的觀眾 render product | 11.4–13.7 ms；GPU 另外約 12 ms |

- 觀眾的 render product 存在時，**每一次** render（包括感測器自己的）都會變貴。
- 估算：一台 rover（相機 10 Hz，現在 RTF 0.96）加上 640×360、15 fps 的觀眾，每秒約多 150 ms，RTF 約 0.82；1280×720、30 fps 時 RTF 約 0.5。
- 建議：觀眾讓路。realtime 時 RTF 低於目標就自動降 fps（5–30 fps），解析度預設 640×360，最大到 1280×720，照 panel 大小調。lockstep 沒有 RTF 目標，用固定的 fps。

**V2：觀眾的 render 會不會影響感測器影像**（用 physics 推動的箱子量，和機器人一樣經過 Fabric）

- 會，量到了。觀眾在兩次相機 render 之間 render 一次，相機下一張讀到的就是觀眾那次 render 的場景。
- 另外發現**現在就有的潛在 bug**：annotator 拿到的不一定是「上一次 render」的畫面。
  - 兩次 render 隔 20 步時，拿到的是上一次的。
  - 只隔 1 步時，拿到的是上上次的。
  - 這和 GPU 快慢無關（`/app/hydraEngine/waitIdle` 開或關都一樣），只看 render 在模擬時間上的順序。所以同樣的 render 順序，結果一定相同。
  - 世界現在用 `image_t_ns = last_render_ns`，在 render 靠得很近時，stamp 會錯一張。
- 解法：`ReferenceTime` annotator 會回報畫面實際的模擬時間，每一筆都和深度內容一致。
  - 影像改用它當 stamp：不管 render 怎麼交錯，stamp 都正確。
  - 同一張畫面不發兩次。
- 決定性：
  - 「render 兩次再讀」沒用：沒有 step 的 render 不會產生新的畫面。
  - 「下一步再讀」也沒用：只隔 1 步時，拿到的是上上次的。
  - 剩下的辦法：
    - lockstep 進行中，觀眾的 render 排在模擬時間的格子上，和感測器相機同一個 render 格。這樣同一個設定每次的結果都相同，但開與不開觀眾仍然不同。
    - realtime 本來就不是決定性的，觀眾照 wall time render，影像的 stamp 照樣正確。
    - 沒有感測器相機時，觀眾不影響任何資料（lidar 用 warp，不經過 render）。

**V3：開關觀眾**

- 跑到一半建立 render product 可以正常更新，和感測器一樣：
  - 建立加 attach 約 26 ms。
  - 第一次 render 卡 130–270 ms（realtime 時 `/clock` 停一下，只有一次）。
  - 刪除 22–39 ms。
  - 刪除後感測器不受影響，render 回到 5.4–6.4 ms。
- `set_updates_enabled(False)` 可以把成本降回 6.2 ms，但**關了再開之後，所有 annotator 都不再更新**（感測器也停在關的那一張），和之前 RTX lidar 的發現一樣。不能用。
- 結論：開 panel 時建立，關掉時刪除。

**V4：畫面怎麼送到 webview**

- annotator 讀資料很便宜：rgb 留在 GPU 上 0.3–0.5 ms；1280×720 的深度轉成 numpy 0.4–0.6 ms。
- VS Code 1.148 的 webview（實測）：
  - 解得了 H.264：WebRTC、WebCodecs（`avc1.42E01E`、`avc1.640028`）、MSE 都支援。HEVC、AV1 的 WebCodecs 解不了。
  - 沒有硬體解碼。
- extension 送 webview 的二進位：
  - 在真的 extension 裡，`Uint8Array` 會原樣送到，約 12 ms 一個 MB。
  - 測試 runner 的 API 會把它變成一般物件，要用真的 extension 測。
- 送原始 RGBA（640×360、15 fps，約 14 MB/s）光 postMessage 就太貴，所以要先編碼（見 V7）。

**V6：暫停或 lockstep 等待時 render**

- 不推進時 render 30 次，物理完全不動，之後照常前進。
- 觀眾的畫面在暫停時也會更新：從第二次 render 起就是目前的場景。

**V7：原生串流**

- 官方 WebRTC livestream（`omni.kit.livestream.app`、`.webrtc`）：
  - 串流的是整個 Kit 視窗，要 viewport、UI，加上一直跑的 `app.update`，和我們只在需要時 render 的迴圈衝突。
  - 瀏覽器端要 NVIDIA 的 `@nvidia/omniverse-webrtc-streaming-library`（5.18.2，NVIDIA 的 Artifactory，不用帳號就能下載）。它的 LICENSE.txt：「Any use, reproduction, disclosure or distribution … without an express license agreement from NVIDIA … is strictly prohibited」。所以不能包進 vsix。官方範例 web-viewer-sample 在 2026-10 已經封存。
- **比較好的原生做法**：不用 Kit 的視窗，直接用同一套底層 `omni.kit.livestream.core` 的 `Server("rtsp")`，把我們自己的觀眾 render product 以 CUDA buffer 送進去。
  - 它的 pipeline：
    ```
    appsrc (BGRA) ! nvh264enc preset=low-latency-hq rc-mode=cbr bitrate=8000 bframes=0 zerolatency=true ! rtph264pay
    ```
    也就是 GPU 上的 NVENC。
  - 實測 1280×720、30 fps：
    - 227 張全部依序到達，H.264 Main（`4d401f`），每 30 張一張 IDR，8.3 Mbit/s。
    - 從送出到客戶端收到整張，**中位數 1.5 ms**（用 `stream_video_cuda_buffer_timed`，±0.4 ms）。
    - extension 只加約 30 MiB RAM。
  - 客戶端是開放的 RTSP/RTP：一個約 120 行的 Python 原型（只用標準函式庫）就收得到。extension 這邊用 Node 寫同樣的東西，再把每張轉給 webview。
  - 錄下來的 227 張在**真的 VS Code webview** 裡用 WebCodecs 全部解成功：每張中位數 14.7 ms（p90 16 ms，軟體解碼），畫到 canvas 6 ms（無頭、沒有 GPU）。
  - 注意事項：
    - `stream_port` 才是 RTSP 的 port（`signal_port` 不是）。
    - 它聽在 0.0.0.0，加上 host network，觀眾開著的時候，區網裡的人也連得到；API 沒有可以指定位址的選項。
    - 不帶時間的 `stream_video_cuda_buffer` 一開始會先囤一段才送。
    - BGRA 轉換之後的 `wp.synchronize()` 會等 GPU 把 render 做完（720p 約 11 ms），要改成雙緩衝或 CUDA event。
- 自由視角的延遲估計：等下一個 render 空檔、render 8–14 ms、畫面晚一次 render 才出來（30 fps 時 33 ms）、NVENC 加 RTSP 1.5 ms、轉送、解碼約 15 ms，合計約 50–80 ms。
  - 補償：視角的狀態放在 webview，送出往前預測一個延遲量的 pose。
  - 先做只補旋轉的 timewarp：用 CSS `matrix3d` 轉 canvas，由 GPU 合成，很便宜。
  - 依深度的重投影要 WebGL2 和深度的另一條通道，之後真的需要再做。

## 決定（2026-11-28 第二輪）

- [x] 順序：先做 2 再做 1。
- [x] mode：上面四點的版本使用者覺得太麻煩。使用者決定：fw 報 mode，世界照做；fw 不難改，就直接改。2026-11-28 做完，見主計畫的協定變更紀錄「世界照 fw 的 mode 跑」。下面「最簡版」就是做完的版本（fw 多了一個等待：hello 之後等 `/fw_sim/world` 換成自己的 mode）。
- [x] W9 的細節：使用者接受。使用者問「加機器人會跳回原位不是修好了嗎」：
  - 之前修好的是世界**自己在跑時**加入（等下一步再 bind，並重新 attach Fabric）。
  - 暫停、lockstep 停著、reset 中等不到下一步，照舊 stop/play 重新載入，其他機器人會跳回。
  - W9 之後暫停是唯一能加的時候，所以要補兩件事：
    - 暫停時加入的機器人，延到繼續後的第一步再 bind。
    - Start 時世界檔裡的機器人在 play 之前全部放好，PhysX 一次讀進，不用重新載入。
- [x] V1：觀眾讓路（RTF 優先，fps 5–30、解析度 640×360 到 1280×720 自動調）。
- [x] V2：影像改用 `ReferenceTime` 當 stamp（同時修掉現在的潛在 bug，先做，V-0）。lockstep 進行中，觀眾排在模擬時間的格子上。
- [x] V7：用 `omni.kit.livestream.core` 的 RTSP（NVENC），不用 Kit 的 WebRTC。
  - 使用者問會不會廣播、塞網路：不會。RTSP 是 unicast、由客戶端拉：
    - 伺服器只是聽一個 TCP port。沒有客戶端連上並 PLAY 時什麼都不送（probe 裡沒有客戶端時 `stream_video_cuda_buffer` 回 False）。
    - 我們的客戶端用 TCP interleaved，資料只走那一條連線；在同一台機器上是 loopback，不經過網路卡。
    - 客戶端可以要求 UDP unicast（只送給那個客戶端）。multicast 要在伺服器上設定位址池，我們沒有設，所以不會有。
  - 只是 port 聽在 0.0.0.0，區網的人知道 port 就能看（只能看，不能控制）。使用者說這樣沒差。
  - 每個世界用自己的 port（設定），和測試世界分開；只在有觀眾 panel 開著時啟動。

### mode 的最簡版（已做）

- 不能完全不改 fw：fw 在 hello 之前就比對 mode，世界在那之前不可能知道圖的 mode。
- fw 要改的只有：
  - 刪掉 `sim_world.cpp:106-108` 那個比對。
  - 協定文件加一句：「世界照連進來的 launch 的 mode 跑」。
  - mock 跟著做。
  - 世界沒有跟過來時，fw 現有的檢查就會報錯：realtime 是 5 秒內 `/clock` 沒前進，lockstep 是 5 秒內沒有 step（訊息本來就寫「世界沒有以 lockstep 執行」）。
- 世界這邊：
  - 收到不同 mode 的 hello、而且沒有別的 launch 在跑時，就切換。
    - 切到 lockstep 等於按一次 Reset：robot 回到放的位置、時間從 0 開始。lockstep 的計數要從新的 epoch 開始，不需要等任何框。
    - 切到 realtime 直接切。
  - 已經有別種 mode 的 launch 在跑時，拒絕（照現在的規則）。
  - 只有 hello 會讓世界切換。沒有設定，也不會自己切回。

## 分期（決定後再定）

- [x] W-1：世界資料夾與世界檔（W1–W11、W9 的細節）；mode 跟著 fw（要 fw 一起改）。（2026-11-28 做完）
  - `world.yaml`（`fw_world: 1`）：
    - 欄位：`name`（預設資料夾名）、`physics_dt`、`geo_origin`、`ground`、`light`、`objects`（`box`、`position`）、`robots`（`robot`、`position`、`yaw`）。
    - 只有 extension 讀、驗證、寫（`world_file.ts`；編輯保留註解，寫入前先檢查，不會寫出自己會拒絕的檔案）。
  - 世界端：
    - 從環境變數 `FW_SIM_WORLD` 拿 JSON（`protocol.world_spec` 只檢查形狀、補預設值）。
    - 地面、光、方塊、機器人都在 play 之前放進 USD，PhysX 一次讀進。
    - `--name`、`--dt`、`--geo-origin` 拿掉了。
    - 為什麼不用命令列參數：Isaac 的 `python.sh` 預載 libcarb，它自己讀命令列，碰到 JSON 參數就 segfault，連 log 都沒有。
  - 只在暫停時改變：
    - `add_instance`、`remove_instance`、`add_box`、`remove_box` 在世界沒暫停時被拒絕。
    - extension 的匯入、移除、Reload 在世界跑著時丟 `PauseProblem`，提示附 Pause the world。
    - 世界跑著時存的 `world.yaml` 會記下，暫停時再套用（`Robots.apply`：機器人與方塊）。
    - 暫停時改了 `name`、`physics_dt`、`geo_origin`、`ground`、`light`，跳 Restart 提示。
  - 暫停時加入的機器人，在繼續後的第一步才 bind（`will_step`），其他機器人留在原地。lockstep 仍然重新載入 physics，因為 step 要等 fw，fw 又要等感測器。
  - extension：
    - 視窗的資料夾裡沒有 `world.yaml` 就擋下 Start（`WorldProblem`），提示附 Create a default world here、Open a folder…；有好幾個就讓使用者挑。
    - 世界資料夾唯讀掛在 `/scene`；容器的 label `fw_sim.world` 記著世界資料夾，資料夾不同的視窗顯示 `elsewhere`，不會 attach。
    - 設定拿掉 `fwSim.worldName`、`fwSim.physicsDt`、`fwSim.geoOrigin`；`GEO_ORIGIN` 移到 `world_file.ts`。
    - 0.1.6 以前存在 globalState 的機器人清單，第一次開世界時問要不要寫進 `world.yaml`。
  - 測試：
    - `test_world.sh` 用 `FW_SIM_TEST_WORLD`（預設 `tests/fixtures/world.json`）；`rover` 會先暫停、加入、再繼續。
    - `check_add_robot` 在暫停時改（也確認跑著時會被拒絕）。
    - `check_render_latency` 和兩個 bench 把機器人寫在開機的世界裡。
    - 真 VS Code 測試的工作區放在 host 上（世界的 docker run 要掛它）；錯誤訊息改由 `ui.error` 顯示，測試會記下來，不會卡住。
  - 驗證：
    - unit：Python 55 個、extension 23 個（新的 `world_file.test.ts`）。
    - `npm run e2e` 32 項；真 VS Code 16 個。
    - check_world、check_add_robot（暫停時加 r9，r1 0.0000 m）、check_reset、check_render_latency（兩種）、fw 的 s5、s7 都通過。
  - 還沒做：`world.yaml` 引用資料夾裡的 USD 場景（`/scene` 已經掛上）。
- [x] V-0：影像用 `ReferenceTime` 當 stamp，加上 `check_render_latency` 檢查 render 靠得很近的情況。（2026-11-28 做完）
  - 修之前：`check_render_latency.sh --render-dt 0.002`（每一步都 render）時，depth 的 stamp 晚了 +2.00 ms，也就是一步，FAIL。
  - 做法：
    - 每台相機的 render product 多接一個 `ReferenceTime` annotator（`Camera.frame_time`）。
    - 世界記下每次 render 的模擬時間和它的 t_ns（`WorldServer.renders`、`stamp_of`，每個 epoch 清空）。
    - 影像用自己畫面那次 render 的 t_ns 當 stamp；不是這個 epoch 的 render，或已經發過的畫面，就不發。
  - 修之後：兩種 render 方式 depth 都是 ±0.00 ms。
  - `check_render_latency.sh` 不帶參數時兩種都跑。
  - check_world（front 10.0 Hz）、check_add_robot（0.0000 m）、check_reset、fw 的 s5、s7 都通過。
- [x] V-1：webview。感測器相機，以及世界檔裡的固定與跟隨相機；RTSP 串流加上 Node 的 RTSP 客戶端、WebCodecs；fps 自動讓路。（2026-11-29 做完）
  - 開始前再量了一次（scratchpad `v1_probe/`，自己的容器）：
    - 一個 process 可以同時開好幾個 `Server("rtsp")`，各用自己的 port。
    - 伺服器會把小於 256 px 的邊拉到 256，之後尺寸不同的畫面一律丟掉。所以 64×48 的相機放大整數倍到 384×288（`stream_scale`）。
    - 時間戳要用 wall time：管線是 live 的，照時間戳排程。用模擬時間的話，它一跑到 wall time 前面，串流就停了，客戶端斷線。
    - 用 wall time 時，每張的呼叫約 1.2 ms。它是 ctypes，會放掉 GIL，所以放在每個視角自己的執行緒，主執行緒只花約 0.06 ms。
    - 客戶端的 DESCRIBE 要等伺服器拿到第一張才回，所以視角一打開就先送一張暗的，之後沒有新畫面時每秒重送最後一張（暫停、lockstep 等待、1 Hz 的相機）。
    - RTP 時間戳跟著我們給的時間（從 0 起算）。只對 raw CUDA 畫面的話，metadata（SEI）會被忽略，所以畫面上不寫模擬時間。
  - `world.yaml` 的 `views:`（`world_file.ts` 檢查；世界的 `protocol.view_spec` 只檢查形狀、補預設值）：
    - 固定：`position`、`look_at`。
    - 跟隨：`follow`、`link`、`mode`（full、yaw、world）、`offset`、`look_at`、`smooth`。
    - 兩種都有 `fov`。預設世界放一個 `overview`。
  - **我做的決定**：`views:` 不是模擬，存檔就生效，世界跑著也一樣（`set_views`）。`worldKey` 不含 views，所以只改 views 不會標成「暫停時套用」。
  - 世界端 `views.py`：
    - 每個打開的視角是一個 RTSP 伺服器，在 `--view-port`（設定 `fwSim.viewPort`，預設 47820）起的第一個空 port，共 8 個，mount `/fw_sim`。
    - 觀眾相機在打開時建立 render product，關掉時刪除。
    - 跟隨：每次 render 前讀被跟隨 frame 的 pose（`InstanceSensors.frame_pose`），在模擬時間裡平滑。
    - 機器人的相機：用它發布的那一張（`Camera.last`、`.shot`），在 GPU 上放大，depth 轉成假色（turbo）。
    - 什麼時候 render：
      - realtime：照 wall time，fps 讓路（`Pacer`：RTF 低於目標的 95% 就降三成，跟上了就每秒加 2，範圍 5–30）。相機的 render 也算。
      - lockstep 進行中：只在模擬時間的格子上。有 5 Hz 以上的相機時只跟著相機的 render。
      - 暫停、或 lockstep 沒有 launch：打開或修改時 render 兩次。
    - 沒人看 20 秒的視角會自己關掉（VS Code 被關掉時）。
  - extension：
    - `rtsp.ts`：RTSP 客戶端，RTP 走 RTSP 那條 TCP 連線；H.264 的 STAP-A、FU-A 組回 access unit，掉了封包的那張丟掉。
    - `viewer.ts`、`viewer_page.ts`：一個視角一個 webview panel，用 WebCodecs 解碼畫到 canvas。panel 看不到（關掉、被蓋住）就關掉世界裡的視角；看到時重開。解析度跟著 panel 寬度，在 640×360、960×540、1280×720 之間選。
    - Views tree（`views_view.ts`），以及 **Add a view…**（寫進 `world.yaml`，每一項都寫出來）。
  - 測試：
    - `tests/test_views.py`（14 個：跟隨的數學、平滑、放大倍數、lockstep 格子、Pacer、view_spec）。
    - `test/rtsp.test.ts`（6 個：depacketizer、SDP、對一個假的 RTSP 伺服器跑完整 session）。`world_file.test.ts` 加了 views。
    - `tests/check_views.sh`：
      - 自己的測試世界，視角 port 47830 起。
      - 兩個觀眾視角同時開，加上 r1/front。
      - 改尺寸重開、暫停時的畫面、從 `world.yaml` 拿掉的視角會關、關掉的 port 真的關了。
      - 兩個視角開著時 RTF 1.00。
    - `check_render_latency.sh` 不帶參數時多跑一次「開著一個視角」：視角在相機的 render 之間 render，depth 與 lidar 仍然 ±0.00 ms。
    - `npm run e2e` 加了視角（e2e 的 port 47840 起）；真 VS Code 加了一個測試：panel 真的解出畫面、關掉 panel 世界就不再 render（VS Code 測試的 port 47850 起）。
    - `check_views` 也測：視角開著時 reset（physics 在它底下重新載入），世界和視角都照常。每個視角的錯誤只會關掉那個視角，不會讓世界停下（`Views.guarded`）。
    - `FW_SIM_VIEW=1 tests/check_fw_sim.sh <fw> s7`：整段 lockstep 都開著一個跟隨視角，兩個 epoch 的 truth 和命令仍然逐步相同（6001 步）。
    - 用 GStreamer 把五個視角各解一張 PNG 來看（scratchpad `snap/`）：顏色（BGRA）、跟隨的方向、從正上方看、相機放大、depth 的假色都對。
    - 回歸：unit（Python 69、extension 30）、check_world、check_add_robot、check_reset、check_render_latency 三種、fw s5 與 s7 都通過；真 VS Code 17 個（dev 與裝好的 0.1.8 vsix）。
- V-2：自由視角：視角在本地，pose 預測，只補旋轉的 timewarp。
- W-2：編輯：放物件、移動物件；從畫面點選物件，可以用 instance segmentation 找出 prim。
