# 計畫：跟上 fw 的新寫法（機器人寫在 `robots:`）

> 狀態：2026-11-28 由 fw 那邊寫成；同日 fw_sim（fw-sim-30）改完四處，並和 fw-0d 確認過交握，結果寫在 `2026-11-26-plan-fw-sim.md` 的「接 fw 的 refactor」。對應的 fw 變更是 `feat/sim` 的 `85fe765`（fw 的 refactor 計畫第 1 階段，還沒 push）。要改的只有下面四處文字。fw_sim 的程式、`/fw_sim/*` 協定、robot.yaml 的格式都不用改。

## fw 改了什麼

- 圖裡的機器人只寫在最外層的 `robots:`。`sim:` 只剩世界的設定：`mode` 與 `step_timeout`。
- 舊寫法 `sim: { robot: … }` 與 `sim: { instance: … }` 現在是 `fw check` 的錯誤，不只是過時。照 fw_sim 現在的使用指南寫的圖，`fw check` 與 `fw launch` 都會失敗。
- 錯誤訊息會寫出 `robots:` 該怎麼寫。例如 `sim: { robot: rover }` 得到：

  ```
  sim robot is no longer read: the graph names its robot in robots: (robots: rover: { kind: rover }), and sim: holds the world's mode and step_timeout
  ```

- 原因：兩種寫法同時寫時，`robots:` 裡的 `instance` 與 `path` 會被丟掉，也沒有提示。世界裡有兩台 rover 時，會開到另一台。使用者決定移除舊寫法，不保留相容。
- 機器人的名稱在 fw 這邊一律是 `[a-z0-9_]+`，包括 `robots:` 的鍵、`kind`、`instance` 與 robot.yaml 的 `name:`。fw_sim 的 `extension/src/robot_yaml.ts` 與 `world/fw_world/protocol.py` 本來就用這條規則，不用改。

新寫法（見 fw 的 `fw/fw/docs/concepts/sim.md`「機器人與世界」）：

```yaml
robots:
  rover: { kind: rover }                 # kind：robot.yaml 的 name；鍵 rover 是圖自己給它的名字
# rover: { kind: rover, instance: r1 }   # 世界裡有好幾台同種機器人時
sim: { mode: lockstep }                  # 只寫世界的設定；不寫 mode 時是 realtime
```

圖有 `sim:`，或有 block 綁定到世界時，才有 sim target。block 的綁定寫法（例如 `imu: { driver: …, sim: { imu: imu } }`）沒有變。

## 要改的四處

位置是 2026-11-28 在 `d17b3a3` 上找到的。

- [x] `docs/quickstart.md:93`，「在 fw 那邊連進來」的程式碼區塊：
  - 現在：`sim: { robot: rover }    # rover 是 robot.yaml 的 name`
  - 改成：

    ```yaml
    robots:
      rover: { kind: rover }    # kind 是 robot.yaml 的 name
    ```

  - 下一段（第 96 行）的「有好幾台時，要再加上 `instance: r1`」，改成寫在同一項裡：`rover: { kind: rover, instance: r1 }`，或用 `fw launch --instance r1`。同一段的綁定例子 `sim: { imu: imu }` 是 block 的綁定，不用改。
- [x] `docs/quickstart.md:109`，「lockstep」：`sim: { robot: rover, mode: lockstep }` 改成上面的 `robots:`，再加上 `sim: { mode: lockstep }`。
- [x] `extension/src/extension.ts:137`，匯入第二台同種機器人時的確認訊息：`with sim: { instance: ${ns} }` 改成 `with robots: <name>: { kind: ${robot.name}, instance: ${ns} }`。後半的 `or fw launch --instance ${ns}` 不變。
- [x] `docs/plans/2026-11-26-plan-fw-sim.md:194`，「重新連線要靠的名字」：比對的方式不變，換的只是 fw 的寫法：
  - `robots:` 那一項的 `kind` 比對 `/fw_sim/world` 的 `instances[].robot`，也就是 robot.yaml 的 `name`。
  - `instance` 比對 ns。
  - 註明 2026-11-28 fw 的寫法改了，並指向本檔。

## 不用改的

- `/fw_sim/*` 協定、`proto` 版本、robot.yaml 的格式。
- 名稱檢查（見上）。
- `docs/quickstart.md:41` 的 `sim: { mode: lockstep }`，本來就是新寫法。
- `docs/quickstart.md:3` 連到 fw 的 `docs/sim-quickstart.md`。那份在 2026-11-28 改成指令速查，路徑沒變，所以連結照舊可用。
- `tests/check_fw_sim.sh`：它跑的是 fw checkout 裡的 `isaac_smoke.sh` 與 fw 自己的圖，那些圖在 `85fe765` 已經改用 `robots:`。

## 改完怎麼確認

- `grep -rn "sim: { robot\|sim: { instance" docs extension/src` 只剩計畫裡註明舊寫法的那句。
- 照改好的使用指南寫一張圖：`fw check` 沒有錯誤；世界開著時，`fw sim world` 通過。
- extension：`npm run typecheck` 與 `npm test`。這則確認訊息沒有測試涵蓋。
- 真的世界：fw 這邊只用假世界（`isaac_smoke.sh --mock`）跑過 `85fe765` 的 s3、s5、s6、s7，真的 Isaac 還沒跑過。`tests/check_fw_sim.sh ~/Desktop/code/fw/fw s5`（以及 `s7`）可以順便確認。

fw 的 `docs/plans/2026-11-28-plan-refactor.md` §6 有同一份清單。改完請告訴 fw 那邊，由 fw 那邊在那裡打勾。
