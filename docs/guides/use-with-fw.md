[fw_sim 文件](../README.md) › 操作指南

# 從 fw 連進來

在 fw 那邊寫圖、檢查和執行的完整步驟，見 fw 的「在測試世界裡執行圖」（fw 的 `docs/guides/sim-world.md`）。這裡是世界這一端要知道的。

## 連進來

在 fw 的視窗，圖的最外層寫：

```yaml
robots:
  rover: { kind: rover }    # kind 是 robot.yaml 的 name
```

然後用 Sim 執行（`fw launch --target sim`）。fw 會在世界裡找 `rover` 這種機器人；只有一台時就直接用它。有好幾台時，在同一項寫出實例：`rover: { kind: rover, instance: r1 }`，或用 `fw launch --instance r1`。綁定的名稱就是上表的名稱（例如 block 的 `sim: { imu: imu }`）。

機器人只寫在 `robots:`。圖的 `sim:` 只放世界的設定（`mode`、`step_timeout`）；舊寫法 `sim: { robot: rover }` 與 `sim: { instance: r1 }` 在 fw 是錯誤，訊息會寫出 `robots:` 該怎麼寫。圖有 `sim:`，或有 block 綁定到世界時，才有 sim target。

舊的圖也能重新連上：實例名稱和機器人名稱在世界重啟後都不會變，因為 `world.yaml` 的機器人每次 Start 都用同一個名字放回去。

兩邊的 `ROS_DOMAIN_ID` 和 RMW 要相同（`fwSim.rosDomainId`、`fwSim.rmw`）。

## 重來一次（Reset）

按 World 標題列的 ↺ **Reset**。機器人回到放的位置，門和抽屜回到起點，時間從 0 開始；fw 的框會自己重新 activate，不用重新 launch。

## 用 lockstep 跑

在 fw 的圖寫 `sim: { mode: lockstep }`，launch 連上時世界就切過去，從第 0 步開始。結果和電腦快慢無關；原理見[時間與模式](../concepts/time-and-modes.md)。

- 想跑得更快：在 robot.yaml 給每個感測器寫 `rate`。狀態列的 `sim` 提示和世界的 log 會說是哪個感測器讓每一步都得等。
- 想從目前的狀態接著跑：不要停掉 launch，用 Pause 和 Resume。每次 launch 都從第 0 步開始。
- 想停在最後的畫面：launch 結束前按 Pause。

## 測整條閉環

一個指令跑完 fw 讀 truth、驅動輪子往前 1 m。它開自己的測試世界，不會碰你的：

```bash
tests/check_fw_sim.sh <fw 的 checkout> s5
```
