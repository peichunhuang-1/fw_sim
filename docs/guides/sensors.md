[fw_sim 文件](../README.md) › 操作指南

# 設定 LiDAR 和深度相機

在機器人的 `robot.yaml` 加感測器，存檔後暫停世界，在 Robots 對那台機器人按 ⟳ **Reload**。每個鍵、型號和預設值見[感測器](../reference/sensors.md)。

## 一份可以直接改的 `robot.yaml`

以下是一台同時掛載 **Livox Mid-360**、**地形 Height Scanner** 與 **RealSense D455 深度相機** 的機器人設定，可直接改寫成自己的 `robot.yaml`：

```yaml
fw_robot: 1
name: my_quadruped
model: urdf/robot.urdf

sensors:
  # 1) Livox Mid-360 非重複滾動掃描（10 Hz，降採樣 2x -> 每幀 10,000 點，開啟自身遮擋與雜訊）
  lidar:
    kind: lidar
    frame: lidar_link
    rate: 10
    pattern: mid360
    downsample: 2
    self_occlusion: true
    noise:
      range: 0.01          # 固定測距標準差 1 cm
      range_scale: 0.002   # 隨距離線性增加（10 m 時額外 +2 cm）
      angle: 0.05          # 射線角度擾動標準差 0.05°
      dropout: 0.01        # 1% 隨機掉點

  # 2) 地形高程掃描（車身周圍 2.0 m x 1.6 m，解析度 10 cm，只跟航向轉動不受俯仰傾斜影響）
  terrain:
    kind: lidar
    frame: base_link
    rate: 20
    pattern: height_scanner
    size: [2.0, 1.6]
    resolution: 0.1
    offset: [0.2, 0.0]
    height: 1.5
    align: yaw

  # 3) RealSense D455 深度相機預設（480x270、fov 87°、0.2–15 m），外加確定性深度雜訊
  front_depth:
    kind: depth
    frame: cam_link
    rate: 15
    preset: d455
    range_max: 6.0         # 覆寫預設最大測距（15 m -> 6 m）
    noise:
      range: 0.005
      range_scale: 0.004
      dropout: 0.02

actuators:
  base: { kind: base_twist }

truth: [base_link]
```

> 不認得的 `kind`（例如為較新版 fw_sim 寫的機器人）只會略過那個感測器或致動器：匯入時顯示警告，世界的 log 也會列出，其餘照常建立。`fw_robot` 可以是 `1` 或 `2`；用到舊版（0.2.0 之前）不認得的種類時請寫 `2`，舊版才會說明版本不符。
>
> 所有新增欄位都是選填的：原本只寫 `kind: lidar` 或 `kind: depth` 的既有 `robot.yaml` 完全相容，行為不變。
>
> `frame` 省略時，感測器在和它同名的連桿上；模型裡沒有這個連桿時，在機器人的底座上。

## 模擬一台真的相機

把標定出來的內參寫進 `intrinsics`（和 `fov` 二選一），fw 那邊的 SLAM 從 `camera_info` 讀，不要另外寫死一份：

```yaml
front:
  kind: camera
  frame: cam_link
  rate: 20
  width: 752
  height: 480
  intrinsics: { fx: 458.6, fy: 457.3, cx: 367.2, cy: 248.4 }
```

## 減少點數

點雲太大或機器人很多時，用 `downsample: 2` 讓每幀點數減半，或用 `samples` 直接指定。

## 先下載 Livox 掃描表（離線使用）

Livox 7 款掃描表合計約 43 MB，**不會**放進 git 或 `.vsix`，而是以本機單一共用快取存放：

- **主機預設路徑**：`~/.local/share/fw_sim/packages/omniperception/scan_mode/*.npy`
- **環境變數覆寫**：`FW_SIM_OMNIPERCEPTION_DIR=/custom/cache/path`
- **容器內掛載路徑**：啟動 Isaac / Genesis / MuJoCo 容器時自動唯讀掛載至 `/opt/omniperception`
- **完整性驗證**：每次下載皆鎖定上游 commit `a1059ae3ffb91ebea2854f8633a28027a0477d1c` 並進行 SHA-256 校驗與原子寫入。

三種取得方式：

1. **自動按需下載（推薦）**：在 VS Code 啟動世界、匯入／重新載入機器人，或在暫停時套用 `world.yaml` 變更，擴充套件會自動偵測機器人所需的 Livox 型號，只下載缺少的檔案並顯示進度條（可取消）。
2. **VS Code 命令面板手動預載**：按 `Ctrl+Shift+P` 執行 **fw sim: Download LiDAR Scan Patterns…**，勾選想先下載的型號（預設已勾選尚未快取的項目）。
3. **命令列工具（無 VS Code / CI / Docker 預熱）**：
   ```bash
   # 查看所有 Livox 型號快取狀態與路徑
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor list

   # 下載單一或多個型號
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor fetch mid360
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor fetch mid360 avia

   # 一次預先下載全部 7 款（適合離線部署前準備）
   PYTHONPATH=world python3 -m fw_world.authoring.cli sensor fetch all
   ```
   > 若工作站完全離線，只要將另一台有網路機器上的 `~/.local/share/fw_sim/packages/omniperception` 整個目錄複製過來（或用 `FW_SIM_OMNIPERCEPTION_DIR` 指向共用 NFS／資料夾），即可直接使用。

## 讓舊環境有 Warp

`world/requirements/genesis.txt` 與 `world/requirements/mujoco.txt` 已加入 `warp-lang>=1.4`。若你使用的是舊版已建好的環境，重新執行 **fw sim: Prepare / Pull simulator environment**（或在對應 venv 執行 `pip install "warp-lang>=1.4"`）即可。沒有 `warp-lang` 時，MuJoCo 用自己的 CPU 光線（`mj_multiRay`），Genesis 沒有 LiDAR 資料，log 會說明原因。
