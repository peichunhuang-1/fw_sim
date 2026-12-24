[fw_sim 文件](../README.md) › 參考

# 範例 rover

[examples/rover](../../examples/rover)，一台四輪小車。放進世界的步驟見[放機器人](../guides/add-a-robot.md)。

| 名稱 | 種類 | topic | 說明 |
|---|---|---|---|
| `imu` | imu | `/r1/imu` | 200 Hz，理想 IMU（沒有雜訊），靜止時加速度讀 (0, 0, 9.81) |
| `joints` | joint_state | `/r1/joints` | 每個 physics step 一次（500 Hz），四個輪子 fl、fr、rl、rr |
| `odom` | odometry | `/r1/odom` | 50 Hz，`odom` 的原點是機器人第一次出現的位置 |
| `gps` | gps | `/r1/gps` | 5 Hz，NavSatFix，`gps_link` 在世界中的位置加上高斯雜訊（水平 0.5 m、垂直 1 m），用 `world.yaml` 的 `geo_origin` 換算成經緯度 |
| `front` | camera | `/r1/front`、`/r1/front/camera_info` | 10 Hz，64×48 rgb8，水平視角 90°。stamp 是畫面那一刻的模擬時間 |
| `lidar` | lidar | `/r1/lidar` | 10 Hz，一圈 360 點的 PointCloud2（只有打到東西的點，在 `lidar_link` 的座標裡）。預設 `pattern: grid`；另支援 Livox 非重複滾動掃描、旋轉式型號、Height Scanner、雜訊與自遮擋（見[感測器](sensors.md)） |
| `wheels` | joint_velocity | `/r1/wheels/cmd` | 輪速（rad/s），下一步生效，維持到下一筆命令 |
| `base` | base_twist | `/r1/base/cmd` | 直接給車身速度（運動學）；送全 0 會停下並放開，輪子才推得動 |
| `base_link` | truth | `/r1/truth/base_link` | 每步一次，真值 pose 與速度（`world` → `base_link`） |

## `hardware:`

範例 rover 的 robot.yaml 也有 `hardware:`（輪半徑 60 mm、輪距 0.34 m、輪子最高 30 rad/s）。這一段是機器人的硬體參數，由機器人的作者命名，每項有 `value`、`unit`、`doc`：
- 數字一定要有單位，單位只能是 m cm mm rad deg s ms kg m/s rad/s rpm N N*m A V Hz，或 1（無單位）；數字的 list 整串共用一個單位。
- bool 與字串不能有單位。
- 匯入時會檢查；世界原樣轉給 fw（`/fw_sim/world` 的 `instances[].hardware`），fw 再自己換算單位。
