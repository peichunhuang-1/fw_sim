[fw_sim 文件](../README.md) › 概念

# 後端：四個模擬器，一份世界

同一份 `world.yaml` 和 `robot.yaml` 可以在四個後端上跑。fw 和擴充功能看到的介面都一樣，差別在物理、畫質和成本。

| | Isaac Sim | MuJoCo | Genesis | Mock |
|---|---|---|---|---|
| 物理 | PhysX | MuJoCo | Genesis（預設用 CPU 算） | 沒有：叫它去哪就去哪 |
| 畫面 | RTX 光線追蹤 | OpenGL | OpenGL | 俯視的示意圖 |
| NVIDIA GPU | 必要 | 不用 | 不用 | 不用 |
| 記憶體，一台 rover | 約 5.7 GiB | 約 200 MiB | 約 1.3 GiB | 沒量過 |
| 適合 | 擬真的相機影像 | 日常開發、跑得快 | 之後的軟體、粒子、批次訓練 | 試介面、自動測試 |

記憶體量測的條件見[效能計畫](../plans/2026-12-24-plan-performance.md)；每個後端讀素材的哪一份模型、保留什麼，見 [spec/backends.md](../../spec/backends.md)。

## 哪些一樣、哪些不一樣

- **一樣**：topic、時間戳、座標、感測器的語意、門和抽屜的寫法、Reset 後的起點。同一套[契約測試](../../tests/backend_contract.py)在四個後端上都要過。
- **不一樣**：接觸和摩擦的細節。同一扇門被同一台車推開，三個引擎的角度會差幾度。要比較結果，就固定用同一個後端。

## 物理和畫面是分開的

程式裡一個後端由兩部分組成：物理（`PhysicsEngine`）和畫面（`RenderEngine`）。中間只交換一份狀態（`SceneState`）：機器人、物件、關節現在在哪裡，並替粒子和軟體留了位置。

這是為了之後能混用，例如 MuJoCo 算物理、Isaac 只負責畫。現在有一個 MuJoCo 加 Mock 的組合通過同一套契約測試；真正可以選用的組合還沒做，見[架構計畫](../plans/2026-12-06-plan-sim-architecture-and-world-editor.md)。
