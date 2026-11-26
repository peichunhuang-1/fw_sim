# fw_sim 使用指南（世界端）

fw_sim 是一個 VS Code extension：它在 docker 裡跑 Isaac Sim headless，你把機器人放進去，fw 再用 `--target sim` 連進來。fw 端的用法請看 [fw 的 sim-quickstart](../../fw/docs/sim-quickstart.md)。

## 需要什麼

- Linux、NVIDIA GPU、docker，以及 NVIDIA Container Toolkit。
- 第一次使用要下載 Isaac Sim 映像，約 10 GB。

## 安裝

目前還沒有打包成 .vsix，請用開發模式執行：

```bash
cd fw_sim/extension && npm install && npm run build
code fw_sim/extension      # 開啟後按 F5，會開一個載入 fw sim 的新視窗
```

在新視窗的活動列點地球圖示（fw sim），會看到 World、Robots、fw launches 三個 view。

## 啟動與停止

1. 如果 World 顯示 *no image*，先按 **Pull the image**。
2. 按 World 標題列的 ▶ **Start**。**第一次啟動要編譯 shader，需要好幾分鐘**，之後約 30 秒。看到 *running*、狀態列顯示 `sim 1.00×` 就好了。
3. 標題列還有 ⏸ 暫停、⟳ 重啟、■ 停止，以及顯示 log。

## 設定（Settings → fw sim）

| 設定 | 說明 |
|---|---|
| `fwSim.rosDomainId` | **必須和 fw 端相同**。留空時沿用本機的 `ROS_DOMAIN_ID`，沒有的話是 0。 |
| `fwSim.rmw` | 預設 `rmw_fastrtps_cpp`，也要和 fw 端相同。 |
| `fwSim.physicsDt` | 預設 0.002 秒。必須不大於 fw 圖裡最短的週期。 |
| `fwSim.rtf` | 1 是即時；0 是盡可能快。 |
| `fwSim.cpuThreads` | 預設 4。第一次啟動嫌慢可以調高。 |

改了設定要重啟世界才會生效（會跳出提示）。

## 放機器人

機器人是一個資料夾，根目錄有 `robot.yaml`（範例：`fw_sim/examples/rover`）。

1. 在 **Robots** 按 **+**，選那個資料夾。
2. 輸入實例名稱，預設是 `r1`。它就是 ROS namespace：topic 是 `/r1/<sensor>` 和 `/r1/<actuator>/cmd`。
3. 匯入過的機器人會記住，下次 Start 會自動放回去。改了機器人的檔案之後按 ⟳ **Reload**；按 🗑 從世界移除。

每個資源旁邊會標示「已建好」或「not built yet」。fw 只能綁定已建好的資源：目前（S1）還沒有建任何感測器或致動器，之後會分階段補上。

## Reset

**還沒做**（協定已經定義，排在後面的階段）。目前要從頭開始，就重啟世界。

## 常見錯誤

| 現象 | 原因與處理 |
|---|---|
| fw 說找不到 `/fw_sim/world` | `ROS_DOMAIN_ID` 或 RMW 兩邊不同；或世界還沒到 *running*。 |
| fw 說實例不存在，或資源沒建 | 看 Robots 裡的實例名稱，以及資源是否已建好。 |
| fw launches 出現 *refused* | 展開它就能看到原因，例如 mode、ns 或 ros_distro 不符。 |
| 第一次 Start 很久、CPU 滿載 | 正在編譯 shader，只會發生一次。 |
| 機器人匯入失敗 | 看 log。常見原因：robot.yaml 格式錯、`model` 指的檔案不在資料夾內。 |
| 跨電腦連不上 | 要在同一個網段；跨網段請設 `fwSim.discoveryServer`，fw 端也要設同一個。 |
| docker 沒有 nvidia runtime | 安裝 NVIDIA Container Toolkit。 |

除錯時可以從外部檢查世界：

```bash
docker run --rm --network host -e ROS_DOMAIN_ID=<id> -v $PWD/fw_sim:/s:ro ros:humble-ros-base \
  bash -c 'source /opt/ros/humble/setup.bash; python3 /s/tests/check_world.py --show'
```
