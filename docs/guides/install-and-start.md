[fw_sim 文件](../README.md) › 操作指南

# 安裝、選後端、啟動

## 需要什麼

- Linux 和 docker。Isaac Sim 還要 NVIDIA GPU 與 NVIDIA Container Toolkit；MuJoCo 和 Genesis 沒有 GPU 也能跑，有的話由它畫畫面，快很多。
- 第一次使用 Isaac Sim 要下載映像，約 10 GB。

## 安裝

在要跑世界的那台機器的終端機執行一行（以 Remote SSH 工作時，用 SSH 視窗的終端機）。世界端的 Python 已經包在 `.vsix` 裡，不需要這個 checkout。版本號換成 [Releases](https://github.com/peichunhuang-1/fw_sim/releases) 上要裝的那一版：

```bash
V=0.2.0-rc.4; curl -fLO https://github.com/peichunhuang-1/fw_sim/releases/download/v$V/fw-sim-$V.vsix && code --install-extension fw-sim-$V.vsix --force
```

裝好後執行 **Developer: Reload Window**（或重開 VS Code）。

由原始碼打包：`scripts/package.sh fw-sim-dev.vsix`，再 `code --install-extension fw-sim-dev.vsix --force`。

開發時也可以不安裝：`code fw_sim/extension`，按 F5 開一個載入 fw sim 的新視窗。

裝好後，活動列的地球圖示（fw sim）打開側邊欄：World、Objects、Asset Libraries、Robots、Views、Shared robots & worlds、fw launches。

## 選後端

在命令面板執行 **fw sim: Select simulator backend…**。世界正在跑的話，會問要不要停掉並重啟。四個後端的差別見[後端](../concepts/backends.md)；拿不定主意時：

- 沒有 NVIDIA GPU，或只想要啟動快、佔用少：`mujoco`。
- 要擬真的相機影像：`isaac`。
- 不裝 Docker，只想試介面：`mock`（沒有物理，也沒有 ROS）。

## 啟動與停止

1. 如果 World 顯示 *no image*，先按 **Pull the image**。後端是 MuJoCo 或 Genesis（`fwSim.backend`）時，image 是在本機 build 的（裡面有 ROS 2 Humble，主機不用裝 ROS），第一次要幾分鐘；目前只支援 Ubuntu。
2. 按 World 標題列的 ▶ **Start**。看到 *running*、狀態列顯示 `sim 1.00×` 就好了，約 30 秒。**第一次打開視角時要編譯 shader，需要好幾分鐘**：這段時間世界停著、不回應任何要求，World、狀態列和視角的 panel 都會寫 *compiling shaders*，按下的 Pause 或 Reset 等編完才生效。中途按 Stop 的話，下次啟動會接著編。
3. 標題列還有 ⏸ 暫停、↺ Reset（機器人和門回到起點，時間從 0 開始）、⟳ 重啟、■ 停止，以及顯示 log。

## 關掉視窗以後

由 World 裡的 **Keep running without a window** 決定（就是設定 `fwSim.keepRunning`），世界跑著時也能切換，立刻生效：

| | 不勾（預設） | 勾選 |
|---|---|---|
| 關掉視窗，或在同一個視窗換開別的資料夾 | 30 秒後世界自己結束 | 繼續跑 |
| Reload Window | 繼續跑 | 繼續跑 |
| 遠端連線中斷 | 繼續跑。VS Code 等不到你回來才算視窗關了（預設 3 小時），再過 30 秒世界結束 | 繼續跑 |

- 斷線期間才在自己的電腦上關掉 VS Code，遠端無從得知，所以算斷線。
- `mock` 跑在擴充功能自己的行程底下，視窗一關或 Reload 就結束，沒有這個選項；`remote` 的世界不歸擴充功能管。

一台機器同時只跑一個世界。別的資料夾的世界還在跑時，World 會多出兩列：**Stop the running world** 停掉它，**Stop it and start this window's world** 停掉它並啟動這個視窗的世界。兩者都會先問。

設定改了要重啟世界才生效，會跳出提示。每一項見[設定](../reference/settings.md)。
