# fw_sim 文件

fw_sim 是一個 VS Code 擴充功能：它在 Docker 裡跑 Isaac Sim、MuJoCo 或 Genesis，你把機器人放進世界，[fw](https://github.com/peichunhuang-1/fw) 再用 `--target sim` 連進來。

文件照 [Diátaxis](https://diataxis.fr/) 分成四類，依你現在要做的事選：

| 你想要 | 看 |
|---|---|
| 第一次用，跟著做一遍 | [教學](#教學) |
| 完成一件特定的事 | [操作指南](#操作指南) |
| 查一個鍵、設定或數字 | [參考](#參考) |
| 弄懂它為什麼這樣運作 | [概念](#概念) |

## 教學

- [第一個世界：開車推開一扇門](tutorials/first-world.md)

## 操作指南

- [安裝、選後端、啟動](guides/install-and-start.md)
- [建一個世界](guides/build-a-world.md)
- [做一扇門或一個抽屜](guides/doors-and-drawers.md)
- [放機器人](guides/add-a-robot.md)（包括共用的機器人與世界）
- [設定 LiDAR 和深度相機](guides/sensors.md)
- [看世界：視角](guides/views.md)
- [從 fw 連進來](guides/use-with-fw.md)
- [排除問題](guides/troubleshooting.md)

## 參考

- [設定](reference/settings.md)
- [世界資料夾與 `world.yaml`](reference/world-folder.md)
- [感測器](reference/sensors.md)
- [範例 rover](reference/rover.md)

規格是英文的，和程式放在一起，`fw-sim spec` 也讀得到其中幾份：

- [座標、單位、位置、會動的東西](../spec/conventions.md)
- [`layout:`](../spec/layout.md)
- [素材庫](../spec/asset-library.md)
- [編輯與匯入素材指南](../spec/authoring-guide.md)
- [各後端讀哪一份模型](../spec/backends.md)
- [控制通道的協定](../spec/control-protocol-v2.md)

## 概念

- [時間與模式：realtime、lockstep、Reset](concepts/time-and-modes.md)
- [畫面與視角](concepts/rendering.md)
- [後端](concepts/backends.md)
- [會動的東西](concepts/moving-objects.md)

## 開發 fw_sim

- [CONTRIBUTING.md](../CONTRIBUTING.md)（英文）：測試、benchmark、發行
- [計畫](plans/README.md)：做過的決定和還沒做的事
