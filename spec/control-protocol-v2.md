# fw_sim Control Protocol v2

The channel between the VS Code extension (`extension/src/world_client.ts`) and the world server (`world/fw_world/control.py`, `core/server.py`): JSON lines over TCP, the same for every backend. fw itself talks to the world over ROS 2, not over this channel.

## Framing

- Request: `{"id": <int>, "cmd": "<name>", ...fields}\n`
- Success reply: `{"id": <int>, "ok": true, ...fields}\n`
- Error reply: `{"id": <int>, "ok": false, "error": "<reason>"}\n`
- Event, pushed by the server to every client: `{"event": "<type>", ...fields}\n`

A client that leaves more than 16 MiB unread is dropped.

## Commands

The commands that change the scene are refused unless the world is paused ("paused" below).

| Command | Fields | Paused | Reply |
|---|---|---|---|
| `capabilities` | | | `protocol_version`, `backend`, `physics_backend`, `render_backend`, `capabilities` (below) |
| `status` | | | what `capabilities` gives, and the state of the world (below) |
| `pause`, `resume` | | | as `status` |
| `reset` | | | as `status`, with `resetting: true` until the fw boxes are ready |
| `quit` | | | |
| `set_alone_limit` | `seconds` | | `alone_limit`. The world ends once nobody has been connected to this channel for so long; 0: never. A world starts with `--alone-limit` (default 0) |
| `add_instance` | `robot_yaml`, `ns?`, `position?`, `yaw?` | yes | `instance`: its summary |
| `remove_instance` | `ns` | yes | |
| `upsert_object` | `name`, `spec` | yes | `object`: the object as the world has it. One of that name is replaced |
| `update_object_pose` | `name`, `position`, `yaw?` or `rotation?` | yes | `object`. Moves it in place, with all that it holds; no backend rebuilds its scene for this. Not for an object that is held (below) |
| `remove_object` | `name` | yes | Not while it holds another |
| `object_joints` | | | `joints`: each joint of the objects by name, `{type, range, position}` in degrees or m. The name is that of the object on it (`door/leaf`), or `<object>/<joint>` for a joint of a model file |
| `set_object_joint` | `name`, `position` | yes | `name`, `joint`: as above. Opens a door: the joint is there at once, at rest; a reset puts it back to its start |
| `reload_world` | `world` (a WorldIR) | yes | as `status`. The whole scene anew, for a backend whose `hot_edit_topology` is `rebuild_on_pause` |
| `pose` | `ns`, `link?` | | `position` of a robot's link (without `link`: its base) in the world. Isaac also takes a prim's `path`, and adds its rotation |
| `inspect` | `ns` | | Isaac only: the masses and collision shapes PhysX has for a robot |
| `open_view` | `name`, `width?`, `height?` | | `name`, `kind` (`view`, `camera`, `depth`), `url`, `port`, `transport` (`rtsp_h264`, `h264_http`, `mjpeg_http`), `width`, `height`, `codec?`, and for a view of world.yaml `camera`: `{free, position, look_at, up, fov, moved}` now, in the frame it is given in. `name` is that of a view in world.yaml, or `<instance>/<camera>` |
| `close_view` | `name` | | |
| `move_view` | `name`, `position`, `look_at`; or `name`, `reset: true` | | `name` and its camera now, `moved`: whether it is where the mouse put it. Moves a view that is `free` in world.yaml, until the world stops or world.yaml changes that view |
| `set_views` | `views` | | `views`, `cameras`, `open_views`, `view_fps`. world.yaml's views changed: at once, running or paused. A fixed view with a `parent`, an object or a part of one (`door/leaf`), goes and turns with that. Its numbers are in that one's frame, or in the world's; or in a `frame`, `{position, yaw or rotation}`, there |

A view that nobody has been connected to for 20 s is closed.

An object whose `spec` names a `parent`, another object or a part of one (`door/leaf`), has its `position`, `yaw` and
`rotation` in that one's frame, and is held by it: where that moves, it is one piece with it, or hangs on it by its own
`joint`. Every other object is in the world. The extension sends a `parent` only where that moves; what world.yaml has in
the frame of something that stands still, or that is free itself, it sends in the world, as it does robots. A view's
numbers it sends as they are, with their `frame`: the mouse moves the view in that, and they can go back to world.yaml.
Refused are a `parent` that is not there, a ring, `parent` with `static: false`, and an edit that would take from a held
object what holds it: an object goes after all that it holds, and comes before it. To be elsewhere on its parent, a held
object is sent again (`upsert_object`).

## Capabilities

`BackendCapabilities` in `world/fw_world/core/scene.py`. What the extension acts on:

- `hot_edit_topology`: `in_place`, objects and robots are added and removed one by one (Isaac Sim, Mock); `rebuild_on_pause`, the extension sends `reload_world` with the whole world, and the server rebuilds its scene without dropping the control channel or its ROS node (MuJoCo, Genesis).
- `views_stream`: the transports its views come in.
- `model_formats`: the model files it loads.

## Status

| Field | |
|---|---|
| `mode`, `name`, `paused`, `k`, `t_ns`, `epoch`, `resetting` | the mode it runs in now; the step, simulated time and epoch it is at |
| `waiting` | what lockstep stands still for, in words; empty while it runs |
| `unrated` | the sensors without a `rate` (`r1/encoders`) for whose data alone lockstep waited for fw at a third of the last second's steps or more; empty when fw had something else to do at them |
| `physics_dt`, `render_dt`, `rtf_target`, `rtf` | s; Isaac's `--render-dt` (0: on demand); the speed asked for and reached, relative to wall time |
| `alone_limit` | s without a client after which the world ends; 0: never |
| `geo_origin`, `ground`, `light` | world.yaml's, as the world was built with them |
| `late_ms` | realtime: how long after its time the latest step of the last second began, which a controller hears as jitter |
| `step_ms`, `apply_ms`, `publish_ms`, `lidar_ms`, `render_ms`, `renders_per_s` | mean wall time over the last second: per physics step, per lidar scan, per render. On MuJoCo the scans and renders of a realtime world run on a thread of their own, beside the steps |
| `instances` | the robots: `ns`, `robot`, `path`, `prim`, `position`, `yaw`, `built`, `declared`, `cameras`, `topics` |
| `objects` | world.yaml's objects, by name |
| `views`, `cameras`, `open_views`, `view_fps` | world.yaml's views; where the free ones look from now; the open ones with their stream; the rate the views render at |
| `launches`, `refused` | the fw launches that take part and the hellos that were refused, with the reasons |

## Events

| Event | Fields | When |
|---|---|---|
| `log` | `level`, `text` | the world logs a line |
| `world` | `world` (as on `/fw_sim/world`), `instances` | it opens, or a robot or an object changes |
| `participants` | `launches`, `refused` | a fw box comes, goes or is refused |
| `mode` | `mode` | it takes the mode of a launch, or goes back to its own |
| `reset`, `start` | `epoch` | a reset begins; the new epoch starts |
| `tick` | `k`, `t_ns`, `rtf`, `paused`, `waiting`, `unrated`, `late_ms`, `step_ms`, `render_ms`, `views` | once a second. `views`: for each open view `fps`, `sim_hz`, `render_ms`, `encode_ms`, `kib`, `dropped` |
| `view` | `name`, `open: false`, `why` | a view closed |
