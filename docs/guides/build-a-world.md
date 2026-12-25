[fw_sim 文件](../README.md) › 操作指南

# 建一個世界

世界是一個資料夾，根目錄有 `world.yaml`。用 VS Code 開那個資料夾（**File → Open Folder**），再執行 **fw sim: Create a world here (blank or from a template)…**。檔案的規則見[世界資料夾](../reference/world-folder.md)。

- **Create a world here** 可以選空白，或從範本開始：`room`（有家具的房間）、`street`（街道）、`warehouse`（倉庫）。範本會連同它用到的素材庫一起複製過來。
- **匯入模型**：在命令面板執行 **fw sim: Import 3D Asset File…**，選 `.glb`、`.gltf`、`.obj`、`.stl` 或 `.usd`。
  - 畫面上會出現模型的四個面，點選正面所在的那一格，再填上真實尺寸（例如高度 0.75 m）和擺放方式。
  - 匯入後會替每個 backend 各存一份模型：Isaac 用 USD，MuJoCo 和 Genesis 用 MJCF，其他用 glTF。
  - 每個素材都轉成正面朝 -Y、底部貼在 z = 0。
  - 第一次使用時會問你要不要安裝 authoring 環境（約 300 MB）。
- **一次匯入整套**：先下載 Kenney 的 zip，再執行 **Import an Asset Kit…**，挑對應的 preset，比例和分類會自動套用。
- **Poly Haven**：執行 **Get a Model from Poly Haven…**，用關鍵字搜尋，免費（CC0）模型會直接下載並匯入。
- **舊素材庫**：執行 **Upgrade Asset Library…**，把 v1 素材重做成 v2（每個 backend 一份模型，並補上尺寸、四面圖和擺放方式）。
- **world.yaml 的寫法**：
  - `position: [x, y]` 只寫兩個數字時，高度會自動算出來。
  - `parent: desk` 讓螢幕變成桌子的子物件：位置從桌子算，桌子移動，它就跟著走，見[誰跟著誰走](#誰跟著誰走)。
  - `static: false` 加上 `mass` 的物件可以被機器人推動；整個 `group` 寫 `static: false` 就當成一整塊移動。
  - 門、窗、抽屜用 `joint:`，見[做一扇門或一個抽屜](doors-and-drawers.md)。
  - `layout:` 用一行描述一整條路、一排樹、一個有門的房間或一片貨架，詳見 [spec/layout.md](../../spec/layout.md)。
- **檢查**：
  - 每次存檔都會在 Problems 面板列出問題：卡進別的東西裡、機器人出生點被擋住、浮在空中，或素材不存在。
  - **Draw World as a Picture…** 不必開模擬器就能畫出俯視圖或等角圖，有問題的物件會用紅框標出。
  - **Load-Test World…** 會把世界放進 MuJoCo 跑一秒，回報掉下去、飛走或爆開的物件。
- **給 AI 助手**：
  - 執行 **Set Up the fw-sim MCP Server**，會在資料夾裡寫出 `.mcp.json`。Claude Code 之類的工具讀到它，就能自己列素材、匯入、檢查和畫圖。
  - 不用 MCP 的話，可以在終端機用 `fw-sim` CLI：先跑 `pip install -e .[authoring]`，再用 `fw-sim guide` 查看步驟。

## 用 World Editor 編輯

編輯在俯視圖上做。**3D Preview** 只用來看：拖曳轉動視角，按右鍵拖曳平移，滾輪縮放。它需要 WebGL 2，VS Code 關掉硬體加速時只有俯視圖能用。

| 想做的 | 怎麼做 |
|---|---|
| 移動視角 | 在空的地方拖曳；或用右鍵、中鍵拖曳，按在哪裡都行 |
| 只看不動 | 按工具列的鎖（L）。這時拖曳永遠是移動視角，點一下仍然可以選取、看數值 |
| 選好幾個 | Shift+點一下多選一個或少選一個；Shift+拖曳框選完全在框裡的 |
| 移動、旋轉 | 拖東西本身；拖它旁邊的圓點旋轉，按著 Shift 每 15°。選了好幾個就一起動 |
| 改尺寸 | 拉方塊的邊或角，對面那一邊不動 |
| 靠邊 | 右側的 Back against the nearest side：背面貼到最近的東西 |
| 對齊、平均分布 | 選好幾個，再按右側的 Align X/Y、Space X/Y |
| 排成一排 | 選一個，右側的 Repeat in a row（寫成 `layout: along:`） |
| 放著別動 | 右側勾 Locked，寫成 `world.yaml` 的 `locked: true`，模擬器不會收到。之後按在它身上等於按在空的地方，它的子物件還是能搬。什麼都沒選時，右側會列出鎖住的，可以解開 |
| 複製、刪除、還原 | D、Delete、Ctrl+Z；放棄正在拖的，按 Escape |

- 素材正面那一側會畫一條粗線。
- 群組會照零件畫出來。選了群組之後再點一次，或在右側的 Parts 清單，可以選裡面的零件。
- 有 `joint` 的零件，右側有滑桿調它一開始的角度或位置，見[做一扇門或一個抽屜](doors-and-drawers.md#調整一開始的角度)。

## 誰跟著誰走

一個東西可以是另一個的**子物件**。它的位置從父物件算，所以父物件移動、旋轉，它就跟著走。這和有沒有碰到、是不是疊在上面都無關。物件、機器人、固定視角、`layout` 的一項都可以有父物件；門板這種零件也可以當父物件，例如把手。

| 想做的 | 怎麼做 |
|---|---|
| 讓 A 跟著 B 走 | 左側 Objects 清單裡把 A 拖到 B 上，或選 A，在右側的 Parent 選 B。A 留在原地 |
| 不再跟著 | 拖到清單的標題 Objects 上，或按 Detach。A 留在原地 |
| 只有這一次不要跟 | 拖 B 的時候按著 Ctrl（macOS 是 ⌘），或關掉工具列的 Children follow |
| 刪掉 B | 子物件留在原地 |

在俯視圖上拖動不會改變誰跟著誰：椅子推到桌子底下，不會變成桌子的子物件。

世界跑起來以後，父物件不會動的話，子物件就是固定在那裡。父物件會動的話（推車、門板），子物件跟它是一整塊，見[會動的東西](../concepts/moving-objects.md#掛在會動的東西上)。
