[fw_sim 文件](../README.md) › 操作指南

# 排除問題

## 世界、連線、視角

| 現象 | 原因與處理 |
|---|---|
| fw 說找不到 `/fw_sim/world` | `ROS_DOMAIN_ID` 或 RMW 兩邊不同；或世界還沒到 *running*；或世界跑在沒有 `rclpy` 的本機 Python（log 有 `rclpy not found`），沒有上 ROS。 |
| fw 說實例不存在，或資源沒建 | 看 Robots 裡的實例名稱，以及資源是否已建好。 |
| fw launches 出現 *refused* | 展開它就能看到原因，例如 mode、ns 或 ros_distro 不符。 |
| 第一次打開視角很久沒畫面、CPU 滿載、顯示 *compiling shaders* | 正在編譯 shader，要好幾分鐘，每個 Isaac image 只會發生一次。等它編完就好。 |
| log 說 Isaac 在 GPU 上當掉，接著自己又啟動一次 | 主機記憶體零碎時，NVIDIA driver 偶爾在 Isaac 開機時配不到記憶體（多半是一天的第一次）。extension 會自動再啟動一次，通常就好了。常發生的話，啟動前先 `sudo sysctl -w vm.compact_memory=1`。 |
| 機器人匯入失敗 | 看 log。常見原因：robot.yaml 格式錯、`model` 指的檔案不在資料夾內。 |
| 跨電腦連不上 | 要在同一個網段；跨網段請設 `fwSim.discoveryServer`（要用 Fast DDS：`fwSim.rmw` 是 `rmw_fastrtps_cpp`），fw 端也要設同一個。 |
| docker 沒有 nvidia runtime | 安裝 NVIDIA Container Toolkit。 |
| 世界幾乎不動、視角約 1 fps、顯示 *waiting for …*（lockstep） | 世界每一步都等 launch 的每個框。*it has ended*：那個框連上後又結束了（多半是啟動失敗），原因在 fw 的輸出；修好再重新 launch。*no hello yet*：框還沒連上。 |
| fw 說世界沒有換成圖的 mode | 另一種 mode 的 launch 還連在世界上：fw launches 會顯示這個框被 *refused* 與原因。先停掉那個 launch。 |
| 視角的 panel 一直顯示 connecting、或說 no free port | 47820 起的 8 個 port 被別的程式佔了（或另一個世界用了同一組）：改 `fwSim.viewPort`。 |
| realtime 時，控制迴圈覺得 `/clock` 忽快忽慢 | 滑鼠停在狀態列的 `sim` 上，會看到上一秒最慢的一步晚了多少（`… began 0.2 ms late`）。MuJoCo 通常不到 0.5 ms；Isaac 渲染時物理要等，所以大約就是一次 render 的時間，3–7 ms，相機越多越久。電腦的電源模式是「平衡」時，CPU 一閒下來就降頻，這個數字會大一些，可以換成「效能」再比較。要結果完全不受快慢影響，就用 lockstep。 |
| Isaac 的世界記憶體慢慢變大 | 開著視角時每小時約多 150 MiB。主要是 Isaac Sim 6.1 的物理每走一步留下 48 bytes，暫停時不會。要連續跑好幾天，偶爾重開世界。NVIDIA 驅動也會漏（每次把工作交給 GPU 就多記一筆），extension 已用 `__GL_4718a5=0` 關掉；[回報](https://forums.developer.nvidia.com/t/371770)。MuJoCo 沒有這個問題。 |
| 視角的 fps 很低 | 世界跑不到 `fwSim.rtf`，視角讓路給模擬。panel 右下角顯示兩個量到的數字：`fps` 是每一秒牆上時間 panel 收到幾張；`Hz sim` 是每一秒模擬時間有幾張，用每張畫面的 stamp 算的。20 Hz 的相機在 realtime 時，`fps` 會在 19–21 之間跳（一秒牆上時間剛好落進幾張），`Hz sim` 是 20.0；模擬跑得比真實時間快或慢時，兩個數字就會不一樣。縮小 panel 會用較小的解析度。Isaac 上相機多時視角會降 fps，見[畫面與視角](../concepts/rendering.md)。 |

## 感測器

| 問題現象 | 原因與處理方式 |
|---|---|
| `Livox scan table 'mid360.npy' not found` | 本機尚未快取該掃描表，或容器未掛載 `/opt/omniperception`。請執行 **fw sim: Download LiDAR Scan Patterns…** 或 `fw-sim sensor fetch mid360`；離線環境請設 `FW_SIM_OMNIPERCEPTION_DIR`。 |
| `scan: true requires pattern: grid and channels: 1` | `sensor_msgs/LaserScan` 只支援單層均勻角度格線；Livox／多線型號／`height_scanner` 請維持預設（發布 `PointCloud2`）。 |
| `self_occlusion: true` 時下方出現一片空洞（全 `inf`） | 射線打到車身且距離小於 `range_min`（盲區）。若希望看到車身遮擋點，請調小 `range_min`（例如 `0.02`）；若要避開車身遮擋，將 `self_occlusion` 改為 `false` 或墊高 `lidar_link`。 |
| `height_scanner` 爬坡時高度歪斜 | 確認 `align` 是否被改成 `full`；需要水平投影請使用預設 `align: yaw`。 |
| 編輯 `robot.yaml` 改了感測器參數但世界沒變 | 先暫停世界，在 Robots 清單對該機器人按 ⟳ **Reload**（或重啟世界）。 |
| Genesis log 出現 `uses pattern 'mid360', which requires warp-lang` | 該 Genesis 環境尚未安裝 `warp-lang`。請重建 Genesis 環境或執行 `pip install "warp-lang>=1.4"`。 |

## 門和抽屜

| 現象 | 原因與處理 |
|---|---|
| 門轉一點就被彈回來 | 門擦到群組外的牆。留一道比門厚一半還寬的縫，或把牆也放進門的群組。 |
| `static is not for an object with a joint` | 有 `joint` 的物件本來就會動，把 `static` 拿掉。 |
| Isaac：`… has bodies of its own` | 自帶關節的模型不能放進會動的群組：把它移出來，或拿掉群組的 `static: false`。 |

## 從外部檢查世界

看各感測器的頻率、stamp、frame。世界用 Cyclone DDS（fw 的預設），檢查的容器也要用它；`ros_client_image.sh` 印出裝了 Cyclone 的映像名稱，第一次會建置。在這個 repo 裡：

```bash
docker run --rm --network host -e ROS_DOMAIN_ID=<id> -e RMW_IMPLEMENTATION=rmw_cyclonedds_cpp \
  -v $PWD:/s:ro "$(tests/ros_client_image.sh)" \
  bash -c 'source /opt/ros/humble/setup.bash; python3 /s/tests/check_world.py --show'
```
