[fw_sim 文件](../README.md) › 參考

# 設定

在 VS Code 的 Settings 搜尋 `fw sim`。改了要重啟世界才生效，會跳出提示；只有 `fwSim.keepRunning` 立刻生效。

世界本身的東西（名字、步長、`geo_origin`、地面、光、物件、機器人）不在這裡，在 [`world.yaml`](world-folder.md)。

## 模擬器

| 設定 | 預設 | 說明 |
|---|---|---|
| `fwSim.backend` | `isaac` | `isaac`、`genesis`、`mujoco`（都在 Docker 裡，只支援 Ubuntu）、`mock`（本機的 Python，沒有 ROS）、`remote`（連到別處的 fw_world） |
| `fwSim.image` | `nvcr.io/nvidia/isaac-sim:6.1.0` | Isaac Sim 的映像 |
| `fwSim.pythonPath` | 空 | `mock` 用的 Python。空：自動找 `.venv` 或 `python3` |
| `fwSim.remoteHost` | `127.0.0.1` | `remote` 要連的主機 |
| `fwSim.startPaused` | 關 | 世界開好後先暫停 |
| `fwSim.keepRunning` | 關 | 沒有視窗也繼續跑，直到你停掉它。關：最後一個視窗關閉 30 秒後，世界自己結束。只對 Docker 裡的後端有效，見[關掉視窗以後](../guides/install-and-start.md#關掉視窗以後) |
| `fwSim.rtf` | `1` | 相對於真實時間的速度；0 是盡可能快 |
| `fwSim.renderDt` | `0` | 兩次 render 之間的秒數，湊成整數個物理步。0：有相機或雷射需要時才 render |
| `fwSim.smoothViews` | 關 | Isaac 的 lockstep 下，機器人有相機時讓視角每秒更新約 40 次，見[畫面與視角](../concepts/rendering.md) |
| `fwSim.cpuThreads` | `1` | Isaac 的 worker 執行緒。閒著也會空轉，每條約佔 0.6 顆核心，而世界不需要。shader 還沒編完以前，啟動時自動用 8 條 |

## ROS 2

| 設定 | 預設 | 說明 |
|---|---|---|
| `fwSim.rosDomainId` | 空 | **必須和 fw 端相同**。空：沿用這台電腦的 `ROS_DOMAIN_ID`，沒有的話是 0 |
| `fwSim.rmw` | `rmw_cyclonedds_cpp` | 要和 fw 端相同。另一個選項是 `rmw_fastrtps_cpp`（Humble 的 Fast DDS 在多個行程同時結束時可能崩潰） |
| `fwSim.discoveryServer` | 空 | `ROS_DISCOVERY_SERVER`，fw 在另一個網段時用。只對 Fast DDS 有效 |

## 容器、port、資料夾

| 設定 | 預設 | 說明 |
|---|---|---|
| `fwSim.containerName` | `fw_sim_world` | 世界的容器名稱 |
| `fwSim.controlPort` | `47811` | 控制通道的 port |
| `fwSim.viewPort` | `47820` | 視角串流的第一個 port，連同後面 7 個，一個打開的 panel 用一個；都被別的程式佔用時，改用任何一個空的 |
| `fwSim.assetsRoot` | 空 | 全域素材庫的資料夾。空：`~/.local/share/fw_sim/libraries`。專案裡 `libraries/` 的同名素材庫優先 |
| `fwSim.env` | `{}` | 給世界容器的其他環境變數 |
| `fwSim.extraDockerArgs` | `[]` | 加在 `docker run` 映像名稱之前的參數 |

## 環境變數

| 變數 | 說明 |
|---|---|
| `FW_ASSETS_DIR` | 換掉 `~/.local/share/fw/assets`（機器人與共用的世界）。fw 也認它 |
| `FW_SIM_OMNIPERCEPTION_DIR` | 換掉 Livox 掃描表的快取資料夾 |
