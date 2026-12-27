[fw_sim 文件](../README.md) › 操作指南

# 做一扇門或一個抽屜

四個後端都支援。每個鍵的意思和預設值見 [spec/conventions.md 的 What moves](../../spec/conventions.md#what-moves)；為什麼這樣設計見[會動的東西](../concepts/moving-objects.md)。

## 牆上的門和窗

牆是一個方塊，門和窗是它的開口（`openings`）。門板以開口為父物件，用關節掛在那裡：

```yaml
objects:
  wall:
    box: [4, 0.1, 2.7]
    position: [0, 2]
    openings:
      door: { at: [1, -0.3], size: [1, 2.1] }
      window: { at: [-1, 0.2], size: [1.2, 1] }
  leaf:
    parent: wall/door
    box: [0.98, 0.04, 2.08]
    position: [0, 0]
    mass: 15
    joint: { type: hinge, at: [-0.49, 0, 0], range: [0, 110] }
```

- `at` 是開口的中心，從方塊的中心量：[沿著牆, 往上]。門要開到地面，第二個數字就是「開口高度的一半 − 牆高的一半」，這裡是 1.05 − 1.35 = −0.3。
- 門板的 `position: [0, 0]` 是開口的正中間，站在下緣上。移動牆或開口，門板跟著走。
- 門板和牆不會互相碰撞，擋住它的只有 `range`。
- `layout: room` 的門也是這種父物件：`parent: studio/door_s_1` 是南牆從座標小的那一端數來的第一個。
- 任何方塊都能有開口：樓板上的樓梯口、桌面上的線孔。開口穿過最薄的方向，要穿過別的方向就寫 `through: x`（或 y、z）。

在 World Editor 裡：選牆，按右側的 **Add an opening**，再拉它的把手。

## 自成一組的門

不靠牆的門，把門框和門板放在同一個 `group`，門板加 `joint`：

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

## 同一扇門放好幾個

把做好的門[存成素材](build-a-world.md#存成素材)，再放進來。每一個都有自己的關節。哪一個要不一樣，就寫在它的 `parts`：

```yaml
objects:
  front: { asset: local_assets/doorway, position: [0, 4] }
  back: { asset: local_assets/doorway, position: [0, -4], parts: { leaf: { joint: { start: 60 } } } } # 開著
  side: { asset: local_assets/doorway, position: [5, 0], yaw: 90, parts: { leaf: { joint: null } } } # 打不開
```

- `parts` 的鍵是零件的路徑，例如 `leaf` 或 `door/handle`。寫錯了，檢查會列出有哪些零件。
- 只寫不同的地方，其他的照素材。`null` 是不要：`leaf: null` 就沒有門板。
- 在 World Editor 裡選那個零件，改它的欄位或拉滑桿，寫的就是這些。

## 機器人推得動的東西

- 單一物件：`static: false` 加 `mass`。
- 整組一起動（例如一張有輪子的桌子）：在 `group` 寫 `static: false`，`mass` 是全部的總重。裡面的抽屜照樣能開。

## 裝在門上、放在推車上的東西

寫 `parent`，指到會動的那一個。它就跟著門開、跟著推車走：

```yaml
objects:
  door:
    group:
      leaf: { box: [0.9, 0.04, 2.0], position: [0.45, 0, 1.02], joint: { type: hinge, at: [-0.45, 0, 0] } }
  sign: { box: [0.3, 0.01, 0.2], position: [0, -0.025, 0.4], parent: door/leaf }
  cart: { box: [0.8, 0.5, 0.3], position: [3, 0], static: false, mass: 20 }
  lamp: { cylinder: [0.05, 0.4], position: [0.2, 0], parent: cart, mass: 1 }
```

- 位置從父物件的原點算。只寫 `[x, y]` 就是放在它上面。
- 它和父物件是一整塊，重量加在一起，不會被撞掉。要能掉下來，加 `static: false`：這樣它只是從那裡出發。
- 有自己的 `joint` 也可以：關節接在父物件上，例如推車上的蓋子。
- 固定的視角也可以掛上去：跟著走、跟著轉。

## 匯入會動的模型

USD、URDF、MJCF（`.xml`）裡有關節的櫃子、門、機台，執行 **fw sim: Import 3D Asset File…** 匯入。視窗的 **Keep its joints** 那一行列出哪些東西會動；不要它動就取消勾選。

匯入後它是一個有零件的素材，在 Isaac、MuJoCo、Genesis 裡都會動。每個零件都能在 World Editor 裡選，用滑桿調起始角度，改法和[同一扇門放好幾個](#同一扇門放好幾個)一樣。

- 零件的名字、關節的軸和範圍、彈簧、阻尼、摩擦力、重量，都用檔案裡的。檔案裡畫成開著的，一開始就是開著的。
- 檔案沒寫阻尼也沒寫摩擦力的關節，會照它搬動的重量給一點阻尼，放手後一秒左右就慢下來。太鬆或太緊，在檢視器改 **Damping**。
- 用固定關節連在一起的，合成一個零件，例如門和門把。
- 東西放得進抽屜和櫃子：碰撞用的是檔案自己的形狀；檔案沒有的話，每一塊板子各算一塊。整個用一塊網格做成的盒子（沒有分成板子）裡面會被填滿，這時 Collision 改選 `coacd`。
- 保留不了的會警告：
  - 球關節、繞成一圈的機構：固定不動。
  - 帶著幾個關節一起動的（URDF 的 `mimic`、MJCF 的 tendon）：拿掉，每個關節各動各的。
  - 馬達：拿掉，沒有東西驅動它。
- USD 只匯入檔案說的模型（default prim）。放在旁邊的地板、燈不會進來，警告裡會列出來。
- URDF 的 `package://` 從檔案的資料夾一層一層往上找，再找 ROS 的路徑（`ROS_PACKAGE_PATH`、`AMENT_PREFIX_PATH`）。找不到的網格會警告，其他的照樣匯入。xacro 要先用 `xacro` 轉成 URDF。
- 以前匯入的不會自己變成會動的。在側欄的素材庫上按右鍵，選 **Upgrade Asset Library…**。

## 直接用模型檔

有關節的 URDF、USD、MJCF 也可以不匯入，用 `file:` 直接放進來，關節會保留。底座要固定就寫 `static: true`。但不是每個後端都讀得了，World Editor 也看不到它的關節：

| 後端 | 會動的格式 |
|---|---|
| Isaac Sim | URDF、USD |
| MuJoCo、Genesis | URDF、MJCF |

這種模型也可以放進會動的群組，例如放在推車上的箱子：底座固定在群組上，蓋子照樣能開。物件的 `mass` 是底座的重量，不含掛在關節上的零件。

## 調整一開始的角度

1. 開 World Editor，點門。右側每個關節有一個滑桿和一個數字框：鉸鏈是度，滑軌是公尺。平面圖上也有圓圈可以拉：起始角度，和 `range` 的兩端。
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
