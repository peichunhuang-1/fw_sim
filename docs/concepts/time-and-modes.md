[fw_sim 文件](../README.md) › 概念

# 時間與模式：realtime、lockstep、Reset

## 誰決定模式

世界沒有 mode 的設定：它照連進來的 fw 圖的 mode 跑。在 fw 的圖寫上 `sim: { mode: lockstep }`，launch 連上時世界就切到 lockstep，從第 0 步重新開始（如同 Reset：機器人回到放的位置，時間從 0 開始）。之後世界每一步都等 fw 的每個框處理完才前進，所以結果和電腦快慢無關。

## lockstep 為什麼不必每一步都等

- **沒事的步不用等**：這一步沒有感測資料，也沒有哪個框到了該做事的時間（`PERIOD`、watchdog 等），世界就直接往下走，到有事的那一步才通知 fw（最久隔 0.1 秒模擬時間）。結果和每一步都等一樣，只是快：物理 500 Hz、感測和控制都是 50 Hz 時，來回只剩五分之一。沒寫 `rate` 的感測每個物理步都要發，就每一步都得等；`truth` 有人訂閱時才算。有三分之一以上的步只是為了這種感測在等時，世界的 log 會說一次是哪個感測、最多能省幾成，滑鼠停在狀態列的 `sim` 上也看得到：不需要每一步都有的話，在 robot.yaml 給它 `rate`。
## 切換與結束

- 沒寫 mode 的圖是 realtime。realtime 的圖連上 lockstep 的世界時，世界從目前的狀態切回 realtime。
- 已經有一個 launch 連在世界上時，另一種 mode 的 launch 會被拒絕（fw launches 顯示 *refused* 與原因），它的框不會啟動。
- lockstep 的 launch 結束時（它的框都停了），世界馬上從目前的狀態回到 realtime，不會停在那裡；要停在最後的畫面就按 Pause。框是被強制結束的（沒有通知世界），約 3 到 5 秒後才回到 realtime。
- **每一次 lockstep 的 launch 都從第 0 步開始**，不管隔多久再 launch。想從目前的狀態接著跑，就不要停掉 launch，用 Pause 和 Resume。
- 世界在等 fw 的時候（框還沒連上、已經結束，或一步處理超過 1 秒），World、狀態列和視角的 panel 會寫 *waiting for …* 和它在等誰。
- 世界開機時是 realtime。World view 的 Mode 一行顯示目前的 mode。

## Reset 做了什麼

- 世界會先通知 fw 的每個框停下，等它們回覆 ready（最多 10 秒）。
- 接著把所有機器人放回原本的位置並靜止，清掉維持中的命令，時間從 0 重新開始。
- 最後通知 fw 重新開始。fw 的框會自己重新 activate，不用重新 launch。
- 門和抽屜也回到 `start`，被推走的東西回到原位。

## 為什麼只有暫停時才改變世界

跑著的時候放進一個物件，它會出現在哪一步、碰到什麼，要看存檔的時機，同一次實驗就重跑不出來。所以跑著時存的 `world.yaml` 先記著，暫停時再套用；從介面放東西則會自動暫停。

`views:` 是例外：它不是模擬的一部分，改了不影響結果，所以存檔就生效。
