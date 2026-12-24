[fw_sim 文件](../README.md) › 操作指南

# 放機器人

機器人是一個資料夾，根目錄有 `robot.yaml`（範例：[examples/rover](../../examples/rover)，有什麼見[範例 rover](../reference/rover.md)）。

1. 世界跑著也可以放：機器人和物件只在暫停時改變，所以會先自動暫停（右下角會說），放好後按 Resume 繼續。
2. 在 **Robots** 按 **+**，選那個資料夾。
3. 輸入實例名稱，預設是 `r1`。它就是 ROS namespace：topic 是 `/r1/<sensor>` 和 `/r1/<actuator>/cmd`。
4. 機器人寫進 `world.yaml` 的 `robots:`，放在 y 軸上第一個空位（1 m 一格），之後每次 Start 都照它放。位置、朝向可以直接改 `world.yaml`。按 🗑 從世界和 `world.yaml` 移除。
5. 暫停時加入的機器人，在繼續後的第一步建好它的感測器；其他機器人留在原地。

機器人的 repo 一定要放在固定的 robots 資料夾 `~/.local/share/fw/assets/robots` 底下，不用設定（命令 **fw sim: Open the robots folder** 會在檔案管理員打開它，不存在時先建立）。例如放 `~/.local/share/fw/assets/robots/franka`、`~/.local/share/fw/assets/robots/amr`：
- 世界啟動時，會把這個資料夾以唯讀方式掛載到 `/robots`，所以機器人在世界裡的路徑是 `/robots/<name>`。fw 的開發容器也掛同一個資料夾到同一個路徑，兩邊不用設定。
- 系統碟空間不夠時，把 `~/.local/share/fw/assets` 換成指向大硬碟的 symlink。環境變數 `FW_ASSETS_DIR` 可以改用別的資料夾（測試用；fw 也認它）。
- **資料夾名稱必須和 robot.yaml 的 `name` 相同**（`franka/robot.yaml` 裡要寫 `name: franka`），不同的話匯入會被拒絕。
- 在 repo 裡改了 robot.yaml 或 URDF 之後，暫停世界、按 ⟳ **Reload** 就會用新的內容，不用重啟。
- **不在 robots 資料夾裡的機器人不能匯入**（也不會複製進世界）：請把它複製或移到 robots 資料夾。`world.yaml` 裡的機器人在 robots 資料夾找不到時，Start 會被擋下並說是哪一台。
- 一個世界裡，同一個 robot 名稱只能來自一個資料夾。同一個資料夾放好幾個實例（r1、r2）沒有問題。
- 世界在容器裡是用另一個使用者執行的，所以 robots 資料夾和機器人的檔案要讓其他使用者讀得到（robots 資料夾本身 fw sim 會自動開放；機器人的資料夾一般的 repo 預設就可以，不行的話 `chmod -R o+rX <資料夾>`）。

每個資源旁邊會標示「已建好」或「not built yet」。fw 只能綁定已建好的資源。

## 共用的機器人與世界（Shared robots & worlds）

`~/.local/share/fw/assets` 底下的 `robots/` 和 `worlds/`，每個機器人、每個世界都是自己的 git repo，大檔（mesh、貼圖、USD）用 Git LFS。側邊欄的 **Shared robots & worlds** 管理它們，不用開世界資料夾，沒有 GPU 的電腦也能用。需要 `git` 和 `git-lfs`（Ubuntu：`sudo apt install git git-lfs`），缺少時這一區會提示。

- **取得**：在 Robots 或 Worlds 那一行按按鈕：
  - **Clone from Git…**：輸入 URL，可指定 branch、tag 或 commit。LFS 不用先設定，clone 下來的就是真正的檔案。
  - **Import from a folder…**：選 Copy（原資料夾不動）或 Move。沒有 git 的資料夾會變成 repo（`main` 分支、預設的 `.gitattributes`、第一個 commit）；本來就是 repo 的會連歷史一起帶進來；submodule 或 worktree 會 clone 成獨立的 repo，沒 commit 的修改留在原處。
  - **Create a shared world…**：直接在 `worlds/<名字>` 建一個世界。
- **資料夾名稱必須等於 `robot.yaml`／`world.yaml` 的 `name`**，不符合的會標成 not valid。
- **每一行**顯示 branch（或 detached 的 commit）、未 commit 的檔案數、↑ 要推的、↓ 要拉的 commit 數，沒有 remote 時顯示 local only。
- 點**世界**會在新視窗打開它並啟動；點**機器人**打開它的 `robot.yaml`，按 **+** 加進目前的世界。
- 右鍵選單：Fetch、Pull（只做 fast-forward：有未 commit 的修改或兩邊歷史分岔時會拒絕，請用 git 自己 merge）、Push、Set the remote URL…、Commit changes…、Discard changes…（問兩次）、Switch branch, tag or commit…、History…、Tag…、Delete…。標題列的按鈕可以一次 Fetch 全部。
- **Delete**：每一行右邊的垃圾桶按鈕（右鍵選單也有），只刪這台電腦上的資料夾，不動 remote。按下先確認一次，接著向 remote 查詢現況（最多等 20 秒）；remote 已有全部內容就直接刪除，否則列出會失去的東西，再確認一次：未 commit 的修改、remote 沒有的 commit（所有本地 branch）、stash、沒有 remote 或不是 git repo（這是唯一的一份）、remote 連不上而無法比對、目前的世界正在用它。
- GitHub Free 的 LFS 每月 10 GiB 儲存加 10 GiB 下載，用完時 Push 或 Clone 的錯誤會直接說明。

## 設定感測器

見[設定 LiDAR 和深度相機](sensors.md)；每個鍵的意思見[感測器](../reference/sensors.md)。
