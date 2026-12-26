[fw_sim 文件](../README.md) › 操作指南

# 看世界：視角

**Views** 列出可以看的畫面，點一下就在旁邊開一個 panel。清單有兩種：`world.yaml` 的 `views:`（觀眾的相機），和機器人的 camera、depth（例如 `r1/front`）。

## 加一個視角

按 Views 標題列的 **+**（Add a view…），照著填。它會寫進 `world.yaml`，每一項都寫出來，方便直接改；存檔就生效，不用暫停。每個鍵見[世界資料夾](../reference/world-folder.md#views)。

要裝在會動的東西上，例如推車或門板，就在固定的視角加 `parent: cart`。`position` 和 `look_at` 從那個東西算，視角跟著它走、跟著它轉。

## 用滑鼠移動

視角要寫 `free: true`。跑著或暫停都可以：

| 動作 | 效果 |
|---|---|
| 拖曳 | 繞著 `look_at` 轉 |
| 右鍵或 Shift 拖曳 | 平移 |
| 滾輪 | 拉近拉遠 |
| 雙擊 | 回到 `world.yaml` 的位置 |

## 看機器人的相機

看到的就是 ROS 發出去的那一張，不會多 render。只有暫停中，或 lockstep 還沒有 fw 連進來時，打開它會 render 一張，讓你看到現在的畫面。小的影像會放大整數倍；depth 用假色，近的藍、遠的紅。

## 畫面不順時

- 縮小 panel：會改用較小的解析度（640×360、960×540、1280×720）。
- Isaac 的 lockstep，機器人又有相機：打開 `fwSim.smoothViews`，重啟世界。視角會到每秒約 40 次，模擬會慢一點。
- 點 panel 右下角的數字看詳細資訊。`fps` 是每秒真實時間收到幾張，`Hz sim` 是每秒模擬時間有幾張。

為什麼會這樣，見[畫面與視角](../concepts/rendering.md)。
