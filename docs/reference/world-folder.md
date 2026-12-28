[fw_sim 文件](../README.md) › 參考

# 世界資料夾與 `world.yaml`

世界是一個資料夾，根目錄有 `world.yaml`，描述 fw sim 在模擬器裡建的東西：名字、physics 的步長、世界在地球上的位置、地面、光、物件與機器人。

- 用 VS Code 開這個資料夾（**File → Open Folder**），世界就屬於這個視窗。
- 沒有 `world.yaml` 的話，執行 **fw sim: Create a world here…** 建一份，每一項都寫上預設值和說明。
- 機器人是機器人、世界是世界：機器人的 repo 放在 robots 資料夾（見[放機器人](../guides/add-a-robot.md)），`world.yaml` 只用 robot.yaml 的 `name` 指它們，所以專案換一台機器也能用。
- 世界資料夾以唯讀方式掛在容器的 `/scene`。容器裡的世界只讀它；要改，就在 VS Code 裡改這份檔案。
- 世界只在**暫停或停止時**改變。
  - 世界跑著時存檔，修改不會套用，World view 會顯示「applies at the next pause」，暫停時就套用。
  - `name`、`physics_dt`、`geo_origin`、`ground`、`light` 要等下次 Start 才生效（會跳 Restart 提示）。
- 一台機器同時只跑一個世界。另一個視窗開了別的世界資料夾時，它會顯示「another folder's world is running」，要先停掉那個世界（World 裡有一列可以按，見[關掉視窗以後](../guides/install-and-start.md#關掉視窗以後)）。

```yaml
fw_world: 1
name: yard
physics_dt: 0.002           # s，必須不大於 fw 圖裡最短的週期
geo_origin: { lat: 47.3977, lon: 8.5456, alt: 488.0 }   # 世界的 (0, 0, 0) 在地球上的位置（x 朝東、y 朝北、z 朝上），gps 用它換算
ground: true
light: 1000
objects:                    # 會碰撞的東西：box 是尺寸（m），position 是中心
  wall: { box: [0.2, 4, 2], position: [3, 0, 1] }
robots:                     # 實例名稱（ROS namespace）：robot 是 robot.yaml 的 name
  r1: { robot: rover, position: [0, 0, 0], yaw: 0 }
views:                      # 觀眾視角：不是模擬的一部分，存檔就生效
  overview: { position: [-4, -4, 3], look_at: [0, 0, 0.5] }
  chase:    { follow: r1, mode: yaw, offset: [-3, 0, 1.5], smooth: 0.3 }
```

其他的鍵：

| 要查什麼 | 在哪裡 |
|---|---|
| 軸向、單位、朝向、位置、父子關係（`parent`）、素材的零件（`parts`）、顏色、碰撞、會動的東西（`static`、`mass`、`joint`） | [spec/conventions.md](../../spec/conventions.md) |
| `layout:`：路、一排、房間、貨架 | [spec/layout.md](../../spec/layout.md) |
| 每個鍵的型別 | [spec/world.schema.json](../../spec/world.schema.json) |
| 素材庫與 `asset.yaml` | [spec/asset-library.md](../../spec/asset-library.md) |

## `views:`

觀眾自己的相機，不是機器人的感測器：不發 ROS topic，fw 也看不到。

- 固定的：`{ position: [x, y, z], look_at: [x, y, z] }`，座標是世界的。加 `parent: desk` 就從那張桌子算；父物件會動的話（推車、門板），視角跟著走、跟著轉。
- 自由的：固定的再加 `free: true`，可以在 panel 上用滑鼠移動。按了 panel 上的 **Save view**，移動後的位置才會寫回 `world.yaml`。
- 跟著機器人的：`{ follow: r1, mode: yaw, offset: [-3, 0, 1.5], look_at: [0, 0, 0], smooth: 0.3 }`。
  - `offset` 與 `look_at` 在被跟隨的座標裡，預設是機器人的根 link，`link: cam_link` 可以換成別的 link。
  - `mode: yaw` 只跟位置和航向，畫面保持水平；`full` 整個跟著 link 轉；`world` 只跟位置。
  - `smooth` 是平滑的時間常數（模擬時間的秒）。
- 每一種都可以加：
  - `fov`：水平視角，單位是度，預設 70。
  - `up`：畫面的上方是哪個方向，例如從正上方往下看時寫 `up: [0, 1, 0]`，畫面上方就是 +y。沒寫就是 z；往正上方或正下方看時是 x。
  - `locked: true`：World Editor 不會動它。
