[fw_sim 文件](../README.md) › 操作指南

# 做一扇門或一個抽屜

四個後端都支援。每個鍵的意思和預設值見 [spec/conventions.md 的 What moves](../../spec/conventions.md#what-moves)；為什麼這樣設計見[會動的東西](../concepts/moving-objects.md)。

## 門

門框和門板放在同一個 `group`，門板加 `joint`：

```yaml
objects:
  door:
    position: [2, 0, 0]
    group:
      frame: { box: [0.1, 0.1, 2.1], position: [-0.05, 0, 1.05] }
      leaf:
        box: [0.9, 0.04, 2.0]
        position: [0.45, 0, 1.02]
        mass: 15
        joint: { type: hinge, at: [-0.45, 0, 0], range: [0, 110] }
```

- `at` 是門軸的位置，從門板自己的原點量。方塊的原點在中心，所以是門寬的一半。
- `range: [0, 110]` 只往一邊開；兩邊都能推就寫 `[-110, 110]`。
- 一開始就要開著，加 `start: 60`。
- 太容易甩開就加大 `damping`（預設 1）。
- 推到哪裡就停在哪裡：加 `friction`，例如 `friction: 1`。推力小於它時，門不會動。
- 會自己關上：加彈簧，例如 `stiffness: 10, damping: 5`。它把門拉回 0；要拉到別的地方就寫 `rest`。`rest` 可以超出 `range`，門會頂著門框，例如 `rest: -20`。

窗戶一樣做。往上掀的窗把 `axis` 換成水平的，例如 `[1, 0, 0]`。

## 抽屜和拉門

`type: slide`，用公尺。`axis` 是拉出來的方向：

```yaml
objects:
  desk:
    position: [0, 3, 0]
    group:
      body: { box: [1.2, 0.6, 0.7], position: [0, 0, 0.35] }
      drawer:
        position: [0, -0.31, 0.55]
        joint: { type: slide, axis: [0, -1, 0], range: [0, 0.4] }
        group:
          front: { box: [0.5, 0.02, 0.15] }
          knob: { sphere: 0.015, position: [0, -0.025, 0] }
```

抽屜本身是一個 `group`，面板和把手會一起動。

## 機器人推得動的東西

- 單一物件：`static: false` 加 `mass`。
- 整組一起動（例如一張有輪子的桌子）：在 `group` 寫 `static: false`，`mass` 是全部的總重。裡面的抽屜照樣能開。

## 用現成的模型

有關節的 URDF、USD、MJCF 用 `file:` 放進來，關節會保留。底座要固定就寫 `static: true`。

| 後端 | 會動的格式 |
|---|---|
| Isaac Sim | URDF、USD |
| MuJoCo、Genesis | URDF、MJCF |

這種模型也可以放進會動的群組，例如放在推車上的箱子：底座固定在群組上，蓋子照樣能開。物件的 `mass` 是底座的重量，不含掛在關節上的零件。

## 調整一開始的角度

1. 開 World Editor，點門所在的群組。右側每個關節有一個滑桿和一個數字框：鉸鏈是度，滑軌是公尺。
2. 拖滑桿，畫布上的門跟著轉。世界開著而且暫停時，模擬器裡的門也跟著轉。
3. 放開後，角度寫進 `world.yaml` 的 `start`。一次 Undo 就能還原。

Reset 之後，門回到這個角度。模型檔自帶的關節在 `world.yaml` 裡沒有位置可寫，不能這樣調。

## 只在現在打開，不改 world.yaml

在這個 repo 裡送指令給世界（要先暫停）：

```bash
python3 tests/world_ctl.py --port 47811 pause
python3 tests/world_ctl.py --port 47811 object_joints                               # 有哪些、現在在哪裡
python3 tests/world_ctl.py --port 47811 set_object_joint name=door/leaf position=90 # 度；抽屜是公尺
python3 tests/world_ctl.py --port 47811 resume
```

Reset 之後，所有門和抽屜回到 `start`。

不如預期時，見[排除問題](troubleshooting.md#門和抽屜)。
