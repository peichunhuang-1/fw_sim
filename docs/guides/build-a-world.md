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
  - `on: desk` 讓物件放在桌面上。
  - `static: false` 加上 `mass` 的物件可以被機器人推動；整個 `group` 寫 `static: false` 就當成一整塊移動。
  - 門、窗、抽屜用 `joint:`，見[做一扇門或一個抽屜](doors-and-drawers.md)。
  - `layout:` 用一行描述一整條路、一排樹、一個有門的房間或一片貨架，詳見 [spec/layout.md](../../spec/layout.md)。
- **檢查**：
  - 每次存檔都會在 Problems 面板列出問題：物件重疊、卡進牆裡、機器人出生點被擋住、浮在空中，或素材不存在。
  - **Draw World as a Picture…** 不必開模擬器就能畫出俯視圖或等角圖，有問題的物件會用紅框標出。
  - **Load-Test World…** 會把世界放進 MuJoCo 跑一秒，回報掉下去、飛走或爆開的物件。
- **World Editor**：
  - 編輯在 2D 俯視圖上做；**3D Preview** 只用來看：拖曳轉動視角，按右鍵拖曳平移，滾輪縮放。它需要 WebGL 2，VS Code 關掉硬體加速時只有 2D 能用。
  - 素材正面那一側會畫一條粗線。
  - 選一個物件後，可以用 Snap to wall 讓它背貼最近的牆。
  - Shift+點選多個物件，可以對齊或平均分布。
  - 群組會照零件畫出來。選了群組之後再點一次，或在右側的 Parts 清單，可以選裡面的零件。
  - 有 `joint` 的零件，右側有滑桿調它一開始的角度或位置，見[做一扇門或一個抽屜](doors-and-drawers.md#調整一開始的角度)。
  - Repeat in a row 會把一個物件變成一整排，並寫成 `layout: along:`。
- **給 AI 助手**：
  - 執行 **Set Up the fw-sim MCP Server**，會在資料夾裡寫出 `.mcp.json`。Claude Code 之類的工具讀到它，就能自己列素材、匯入、檢查和畫圖。
  - 不用 MCP 的話，可以在終端機用 `fw-sim` CLI：先跑 `pip install -e .[authoring]`，再用 `fw-sim guide` 查看步驟。
