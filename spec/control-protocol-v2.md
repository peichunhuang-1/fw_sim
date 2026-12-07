# fw_sim Control Protocol v2

The control channel is a newline-delimited JSON (JSONL) stream over TCP between the VS Code extension (`WorldClient`) and any `fw_world` server (`ControlServer`), regardless of physics/render backend.

## Request / Reply Framing

- Request: `{"id": <int>, "cmd": "<name>", ...fields}\n`
- Success reply: `{"id": <int>, "ok": true, ...fields}\n`
- Error reply: `{"id": <int>, "ok": false, "error": "<reason>"}\n`
- Server-pushed event: `{"event": "<type>", ...fields}\n`

## Capability Negotiation (`capabilities` & `status`)

Every v2 server supports `cmd: "capabilities"` and also embeds `capabilities` + `backend` in `cmd: "status"`:

```json
{
  "protocol_version": 2,
  "backend": "isaac",
  "physics_backend": "isaac",
  "render_backend": "isaac",
  "capabilities": {
    "lockstep": true,
    "hot_edit_pose": true,
    "hot_edit_topology": "in_place",
    "views_stream": ["rtsp_h264"],
    "model_formats": [".urdf", ".usd", ".usda", ".usdc"],
    "sensors": ["imu", "camera", "depth", "lidar", "joint_state", "odometry", "gps"],
    "particles": false
  }
}
```

### `hot_edit_topology` modes

- `"in_place"`: backend supports incremental `add_instance`, `remove_instance`, `upsert_object`, `remove_object` while paused (e.g. Isaac Sim, Mock).
- `"rebuild_on_pause"`: backend requires rebuilding its physics scene graph on topology edits (e.g. Genesis after `scene.build()`, MuJoCo `MjSpec.compile()`). The extension sends `reload_world` with the full `WorldIR`, and the backend rebuilds in-process without dropping the control channel or ROS node.
- `"restart_required"`: minimal backend fallback requiring a full process restart on topology edits.

## Generalized Scene Commands (v2, backwards-compatible with v1)

| Command | Fields | Notes |
|---|---|---|
| `capabilities` | `{}` | Returns backend identity and `BackendCapabilities`. |
| `status` | `{}` | Includes `backend`, `capabilities`, `instances`, `objects`, `views`, `open_views`, `launches`, `refused`. |
| `upsert_object` | `{name, spec}` | Adds or updates a scene object (replaces/extends `add_box`). |
| `update_object_pose` | `{name, position, yaw?, rotation?}` | Fast pose-only update while paused (no rebuild required). |
| `remove_object` | `{name}` | Removes an object by name (alias of `remove_box`). |
| `reload_world` | `{world}` | Replaces scene objects/robots from a full `WorldIR` while paused (used by `"rebuild_on_pause"` backends). |
| `open_view` | `{name, width?, height?}` | Returns `{url, transport, width, height, kind}` where `transport` is `"rtsp_h264"` (default if omitted) or `"mjpeg_http"`. |
| `close_view` | `{name}` | Closes the view stream and stops rendering it. |
| `set_views` | `{views}` | Updates spectator view specs (takes effect immediately, running or paused). |
