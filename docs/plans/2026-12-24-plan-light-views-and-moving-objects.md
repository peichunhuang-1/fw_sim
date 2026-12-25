# 計畫：輕量視角，以及會動的東西的後續

> 狀態（2026-12-24）：會動的東西**第一輪完成**（PR #11～#14，已合併到 `main`）。輕量視角**已評估、暫緩**，等使用者決定。第 3 節做了兩項，其餘有些移到[事件編輯](2026-12-25-plan-events.md)；第 5 節的都修了。

---

## 1. 已完成：物件移動與關節

四個後端都能推動單一物件、整組一起移動，以及用 `joint:` 做門、窗、抽屜。用法見[操作指南](../guides/doors-and-drawers.md)，設計見[概念](../concepts/moving-objects.md)。

| 決定 | 理由 |
|---|---|
| 關節用引擎原生的，模型用各引擎的匯入器 | 不重複造輪子，也不影響和現有套件的相容 |
| 四個後端從同一棵樹（`core/bodies.py`）建場景 | 同一份 `world.yaml` 的結構到處一樣 |
| 有關節的群組，零件互不碰撞 | 門貼著門框會卡住 |
| `SceneState` 帶每個零件的姿態和 `joints` | 混合後端的渲染器、強化學習的觀測都從這裡拿 |

加上關節之後，讀取 `SceneState` 曾經變慢（MuJoCo 2 倍、Mock 4 倍），已修好，並補了 benchmark：`bench_parts.py state` 和 `bench_backends.py doors`。

驗證：契約測試在四個後端和 MuJoCo＋Mock 上通過；範例 rover 在 Isaac、MuJoCo、Genesis 都能把 5 kg 和 15 kg 的門推開。

## 2. 輕量視角（暫緩，等使用者決定）

**目的**：視角只是讓人看機器人在做什麼，不必擬真。現在每張都由模擬器 render 再編碼成影片，佔 GPU，也拖慢模擬。

**建議**：用 [viser](https://github.com/nerfstudio-project/viser)（MIT，現成的機器人 3D 檢視器）嵌進 VS Code 的 webview。模型傳一次，之後只傳位置，在使用者的電腦上畫。機器人自己的相機仍然顯示模擬器的影像。

用 `room_world` 加一台機器人在一般的內嵌頁面試過（viser 1.1.1，還沒放進真的 VS Code）：

| | 結果 |
|---|---|
| 送出整個房間 | 約 0.4 MB，一次 |
| 之後的流量 | 18 KB/s（現在的影片約 1 MB/s） |
| 每秒更新 60 次 | 一顆核心的 3 %，不用 GPU |
| fps | 只在沒有顯示卡的環境量過，13；一般電腦上還沒量 |

比過的其他選項：Rerun 的網頁元件約 77 MB，太重；MeshCat 最後一版是 2021 年；three.js 和 Babylon.js 要自己寫操作和場景管理。

**做法**（先做 Isaac）：

1. viser 在自己的行程裡跑。它要 `websockets` 13.1 以上，Isaac 內建 12.0，裝在一起可能弄壞 Isaac；分開也不會干擾 `/clock`。
2. 每個會動的零件是一個節點，不只機器人，門和抽屜也是。位置從 `SceneState` 拿。
3. 面板可以在「輕量 3D」和「擬真」之間切換，`world.yaml` 的固定、跟隨、可移動視角對應到 viser 的相機。

**要先決定的**：

- [ ] 要不要做。
- [ ] 預設用哪一種。建議輕量 3D，擬真當選項。

**要確認的**：控制面板能不能完全藏起來；Remote-SSH 要多轉送一個 port；安裝約 160 MB，放在哪個環境。

## 3. 會動的東西：還沒做的

| # | 做什麼 | 為什麼 | 大小 |
|---|---|---|---|
| 1 | ~~VS Code 裡開關門~~ | 完成：World Editor 有滑桿，改的是 `start`，暫停的世界會跟著動 | |
| 2 | World Editor 編輯 `joint` 的其他部分：軸、門軸位置、範圍 | 移到[事件編輯](2026-12-25-plan-events.md) | 中 |
| 3 | 真 VS Code 測試加一扇門 | 那 19 項裡沒有 | 小 |
| 4 | 用 fw 的控制器推門（lockstep 與 realtime 各一次） | 目前只試過直接給輪速和車速 | 小 |
| 5 | 跑著時開關門：在指定的步套用 | 移到[事件編輯](2026-12-25-plan-events.md) | 中 |
| 6 | ~~Isaac：自帶關節的模型可以放進會動的群組~~ | 完成：模型擺在群組旁邊，用固定關節連起來 | |
| 7 | 素材庫裡門片、抽屜分開的家具 | 現有家具都是單一模型，加了關節也打不開 | 中 |

## 4. 和其他計畫的關係

- **混合後端**（[架構計畫](2026-12-06-plan-sim-architecture-and-world-editor.md) Step 2.4）：物件和關節的姿態已經在 `SceneState` 裡，但只有 Mock 的渲染器會套用。Isaac 或 Genesis 要當渲染器，得先讓 `apply_state` 真的移動場景裡的東西；還要讓物理和渲染各拿到自己格式的模型檔。
- **強化學習的批次世界**（[效能計畫](2026-12-24-plan-performance.md)第 5 節第 1 項）：關節的位置可以當觀測。每個環境用不同的門角度起跑，需要在 reset 時指定關節位置；和「每個環境各自重置」的介面一起定。
- **gamepad、LLM**：開關門的指令走控制通道。要給它們用，先做[事件編輯](2026-12-25-plan-events.md)的第 1 步。

## 5. 零碎的已知問題

- [ ] Isaac：有 `friction` 的關節如果被自己的重量拉著（掀窗、蓋子），每秒會滑約 1 度，和摩擦力大小無關。試過更大的阻尼、第二個鉸鏈、每次迭代都加外力、更多迭代，都沒有消失；睡眠可以停住它，但讀取剛體的 tensor API 會把睡眠關掉。MuJoCo 每秒不到 0.05 度。
- [x] MuJoCo：沒有 OpenGL 的電腦上，有相機的世界在第一張圖就結束。現在 log 說一次原因，世界照常跑，相機不發布，視角帶著原因被拒絕。Genesis 在開機時就說明原因並結束。
- [x] 收到 SIGTERM 時，世界以狀態 1 結束並印出 rclpy 的 traceback。現在和 `quit` 一樣結束。Isaac 的容器例外：映像的 `python.sh` 不轉送訊號，`docker stop` 要等到時限。
- [x] 帶著不存在的 `ns` 的 hello，如果 mode 也和世界不同，會讓整個世界重設。現在先檢查，任何 mode 下都會被拒絕的 hello 不改變世界（`Launches.tla` 的規則 `refuse first`）。
- [x] 用資料夾連結安裝的素材庫，`library.yaml` 的名字和宣告的不同時，仍被當成沒安裝。現在以資料夾的名字（也就是宣告的名字）為準，`library.yaml` 的名字也認得。
- [x] 視窗關著時 `world.yaml` 被別的程式改過，重開視窗後會以為已經套用。現在重開時和執行中的世界比對，不同就在下次暫停時套用。
- [x] World Editor 右側的標籤沒有和輸入框相連（點標籤不會選到，螢幕閱讀器讀不出來）。
- [x] log 裡的 `MaxListenersExceededWarning`，無害。

- [x] NVIDIA 驅動每次提交工作就漏一點記憶體：用 `__GL_4718a5=0` 關掉（見下）。
- [x] Isaac 的物理每步漏 48 bytes：`omni.physx` 預設把每一步的計時記下來，一直不清。用 `enable_profile(False)` 關掉（見下）。升級 Isaac 時再量一次。
- [x] Isaac：世界暫停時放東西或拿掉東西，畫面裡動過的東西會跳回放置的位置，直到下一步。
- [x] Isaac：`physics_dt` 不是整數分之一秒時，每一步走得比它長（0.016667 秒走成 0.016949 秒），模擬比 `/clock` 快 1.7 %。
- [x] Isaac 用 GPU 算物理（`--physics-device gpu`）時，加一台機器人，從下一步起所有機器人的位置都是亂數。PhysX 在 GPU 上只有載入時能收機器人，所以改成重新載入，所有東西回到放置的位置。契約測試可以用 GPU 跑了：`FW_SIM_PHYSICS_DEVICE=gpu tests/check_isaac.sh`。
- [x] 本機每分鐘有上千條短連線時，開視角偶爾回答 `no free port`：系統把視角的 port 配給了那些連線，要等 60 秒。現在 8 個 port 都被佔用時，改用任何一個空的。

沒測過：macOS、Remote-SSH。

### 三小時長測（2026-12-24）

Isaac、MuJoCo、Mock 各一個世界跑 180 分鐘，輪流穩定行駛（訂閱所有感測器、開著視角）和隨機編輯。沒有崩潰，約 13.9 萬個指令，只有上面的 `no free port` 兩次。

- **MuJoCo、Mock**：穩定行駛時每分鐘不到 0.1 MiB；隨機編輯時上下浮動，沒有持續上升。
- **Isaac**：每分鐘約 4 MiB，來源有兩個（2026-12-25 逐筆記錄 `malloc` 查出）：
  - **NVIDIA 驅動 620.73.04**：`vkQueueSubmit` 每次多記一筆 GPU 忙碌時間，從不清掉。不含 Isaac 的 Vulkan 程式也能重現，每次提交約 20 bytes；純 Isaac 每張圖約 0.4 KiB。設 `__GL_4718a5=0` 後為 0。這個變數沒有官方文件，出自[論壇 371770](https://forums.developer.nvidia.com/t/371770)。
  - **`omni.physx` 110.3.2**：預設把每一步的計時記進一份清單，沒有人清，每步 48 bytes，每秒 500 步就是每分鐘 1.4 MiB。用 `get_physx_benchmarks_interface().enable_profile(False)` 關掉；模擬不需要這份紀錄，Isaac Sim 的維護者對它造成的當機也建議這樣關（[IsaacSim#954](https://github.com/isaac-sim/IsaacSim/issues/954)）。
  - 有視角、訂閱所有感測器的世界：原本每分鐘 3.7 MiB，關掉驅動的紀錄後 2.4 MiB。兩個都關，開好 5 分鐘之後的 48 分鐘總共多 2 MiB。
  - 顯示記憶體不漏：第一輪隨機編輯時從 2.8 GB 升到 3.3 GB，之後一個多小時在 3.2～3.5 GB 之間。
