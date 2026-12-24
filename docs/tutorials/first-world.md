[fw_sim 文件](../README.md) › 教學

# 第一個世界：開車推開一扇門

做完這一篇，你會有一個自己的世界：一台小車、一扇門，車子開過去把門推開。全程用 MuJoCo，不需要 NVIDIA GPU。

開始前要有：Ubuntu、Docker、VS Code，並且[裝好 fw sim](../guides/install-and-start.md#安裝)。門要用支援 `joint` 的版本，`v0.2.0-rc.4` 還沒有。

## 1. 準備一台機器人

把範例 rover 放進 robots 資料夾：

```bash
git clone --depth 1 https://github.com/peichunhuang-1/fw_sim /tmp/fw_sim
mkdir -p ~/.local/share/fw/assets/robots
cp -r /tmp/fw_sim/examples/rover ~/.local/share/fw/assets/robots/
```

## 2. 建一個世界

1. 建一個空資料夾，例如 `my_world`，用 VS Code 的 **File → Open Folder** 打開。
2. 按 `Ctrl+Shift+P`，執行 **fw sim: Create a world here (blank or from a template)…**，選 **Blank**。

`world.yaml` 會在編輯器裡打開。

## 3. 啟動

1. 執行 **fw sim: Select simulator backend…**，選 `mujoco`。
2. 點活動列的地球圖示，打開 fw sim 的側邊欄。
3. World 顯示環境還沒準備好的話，先按它的按鈕準備。第一次要在這台電腦建映像，需要幾分鐘。
4. 按 World 標題列的 ▶ **Start**，等到狀態列顯示 `sim 1.00×`。
5. 在 **Views** 點 `overview`，旁邊會開一個 panel，看到一片空地。

## 4. 放進小車

在 **Robots** 按 **+**，選 `~/.local/share/fw/assets/robots/rover`，名稱用預設的 `r1`。世界會自動暫停；小車出現在畫面中央後，按 **Resume**。

## 5. 裝一扇門

把 `world.yaml` 的 `objects:` 那一行換成下面這段，然後存檔：

```yaml
objects:
  door:
    position: [1.5, -0.45, 0]
    group:
      frame: { box: [0.1, 0.1, 2.1], position: [0, -0.05, 1.05] }
      leaf:
        box: [0.04, 0.9, 2.0]
        position: [0, 0.45, 1.02]
        mass: 5
        joint: { type: hinge, at: [0, -0.45, 0], range: [-110, 110] }
```

世界跑著時存檔不會馬上套用：按 ⏸ 暫停，門就出現在小車前方 1.5 m；再按 **Resume**。

`frame` 是門框，固定不動；`leaf` 是門板，`joint` 讓它繞著門框那一側轉。

## 6. 開車過去

在終端機叫小車以 0.5 m/s 往前開：

```bash
docker exec fw_sim_world bash -c 'source /opt/ros/humble/setup.bash;
  ros2 topic pub --once /r1/base/cmd geometry_msgs/msg/Twist "{linear: {x: 0.5}}"'
```

在 `overview` 看小車撞上門板、把門推開、穿過去。停車：

```bash
docker exec fw_sim_world bash -c 'source /opt/ros/humble/setup.bash;
  ros2 topic pub --once /r1/base/cmd geometry_msgs/msg/Twist "{}"'
```

## 7. 再來一次

按 World 標題列的 ↺ **Reset**：小車回到原點，門也關上了。

## 接下來

- 做抽屜、窗，或改門的重量和範圍：[做一扇門或一個抽屜](../guides/doors-and-drawers.md)
- 從有家具的房間或街道開始：[建一個世界](../guides/build-a-world.md)
- 用 fw 的控制器開車：[從 fw 連進來](../guides/use-with-fw.md)
