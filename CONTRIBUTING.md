# Changes and checks

Where a text belongs: `docs/` follows [Diátaxis](https://diataxis.fr/) and is written in Chinese. A lesson goes into
`tutorials/`, the steps to one goal into `guides/`, what is looked up into `reference/` or, as part of the formats and
protocols, `spec/` (English), and the why into `concepts/`. What is decided or still to do goes into `docs/plans/`. A new
file is listed in `docs/README.md`.

## What CI runs

`.github/workflows/ci.yml`, on every pull request and on each push to `main`:

| Job | What it checks |
|---|---|
| checks | `scripts/check.sh`: the extension's typecheck, eslint, prettier and unit tests (the mock world end to end among them), its pages in a browser (`npm run test:ui`), the Python unit tests, ruff (lint and format), pyright. With `CI` set, a missing ruff, pyright or browser fails it instead of being skipped. Then `tests/check_imports.py`: every module of `world/fw_world` imports, and `scripts/package.sh`: the `.vsix` a release would have |
| explore | not on pull requests: `npm run test:explore`, the World Editor used at random for three minutes ([below](#at-random-and-as-a-model)) |
| model | not on pull requests: `tests/check_model.sh`, every order in which fw launches can come to a world and go ([below](#at-random-and-as-a-model)) |
| bench | not on pull requests: how fast, against the commit before, in the run's summary ([below](#how-fast)). It fails when a benchmark does not run, not when one is slower: a shared runner is no measure for that |
| Python 3.9 | `requires-python` is `>=3.9`: `pip install -e .`, every module imports, the unit tests (those that need an extra are skipped) |
| contract | `tests/check_contract.py` against fw's `sim-protocol.md` (zh and en): the world's protocol constants, and the extension's robots root and host assets folder (`extension/src/shared/constants.ts`) |
| MuJoCo end to end | `npm run test:mujoco-e2e`, MuJoCo on the CPU (`MUJOCO_GL=osmesa`) |
| peers | `tests/check_peers.sh`: fw's sim-protocol.md says that where multicast does not pass, each side names the other as a Cyclone DDS peer. The mock world and `check_world.py` in two containers with multicast off: not found without the peers, found with them |
| fw robots | `tests/check_fw_robots.sh`: a robot imported by the extension's own code is what the dev container of a released fw has at `/robots`: `fw robots list` shows it valid with its commit, read-only, and `fw check` reads it. The fw image is named in the script (`FW_IMAGE`) |

fw's version of the contract is `FW_REF` in the workflow: `main`, except while a change here needs a change of fw's that
is not merged yet. Then it names that branch, and goes back to `main` once fw has merged it.

The tools are pinned in `pyproject.toml` (`.[dev]`): a newer ruff or pyright judges the same code differently.

The runners have no GPU, and some code takes another way there: `CUDA_VISIBLE_DEVICES=-1 scripts/check.sh` takes it too.

## What only a machine with a GPU runs

GitHub's runners have no GPU, and the Genesis image (18 GB) is bigger than their disk. Run these before a pull request
that touches what they cover:

| Script | What | When |
|---|---|---|
| `tests/check_genesis.sh` | the Genesis backend, in the image the extension builds: what every backend does alike (`tests/backend_contract.py`; the unit tests run it for MuJoCo and the mock), and a world end to end (the same test as MuJoCo's) | a change to `world/fw_world/backends/genesis/` or `backends/base.py`, the views, `docker/Dockerfile.genesis` |
| `tests/check_isaac.sh` | the same contract on Isaac Sim's physics (under a minute) | a change to `world/fw_world/backends/isaac/` or `backends/base.py` |
| `tests/check_fw_sim.sh <fw checkout> s1…s7` | Isaac Sim with fw's own stage checks (connection, clock, the closed loop, reset, lockstep); `quiet`: fw reads and commands the same whether or not it is told of the steps without anything for it | a change to the Isaac world, the protocol, the sensors or the actuators |
| `tests/test_vscode.sh` (`--vsix`: the packaged extension) | the extension in a real VS Code against an Isaac world of its own (fw's `fw-dev-editor` image). On a runner without Isaac, those of its 19 tests that need a world fail (`no-image`) | a change to the extension |
| `tests/test_world.sh start` and the `tests/check_*.py` | an Isaac test world and the ROS checks against it (world, actuators, reset, lockstep, add_robot, views, render latency), and `check_session.py`, which uses it at random ([below](#at-random-and-as-a-model)) | the same |

Not tested anywhere: macOS (Metal), for want of a Mac.

## At random, and as a model

Two checks look for what nobody thought of. Each found faults that the tests written by hand had missed; those are
unit tests now.

| | the World Editor used at random | the launches as a model |
|---|---|---|
| with | [Bombadil](https://github.com/antithesishq/bombadil): `npm run test:explore [seconds]` in `extension/` | [TLA+](https://github.com/tlaplus/tlaplus) and its checker TLC: `tests/check_model.sh`, with Java or Docker |
| looks at | the page itself in a browser, clicked, typed in and dragged some 30 times a second. What must hold whatever is done: `test/ui/editor.properties.ts` for the page, `test/ui/explore.ts` for world.yaml, and for the mock world that runs along every other time (with `FW_SIM_TEST_PYTHON`, a Python that has numpy and PyYAML): in the end it has what world.yaml says | `tests/model/Launches.tla`, not the code: `core/server.py`, `participants.py` and fw's client as rules, and every order their messages can take (4 million states) |
| found | undo that took a robot added meanwhile with it; refused edits that were undo steps; an edit of an object just deleted; Resume in the middle of an edit, half of which the world then refused | a box that waits forever: it started as the launch before ended, or during a reset, or was refused for the mode of a launch that had been killed; a launch that began in the middle of an epoch |
| costs | 50 MB of `node_modules`, and care: half of what it reported at first were faults of the properties | a model to keep in step with the code. It has no time in it: what a timeout does is not looked at |
| when | the page can do something new: say in the properties what must hold then | first of all, when a rule changes about who takes part, the mode, resets or epochs. The script also leaves each rule out once and expects TLC to find what it is for, so a rule that nothing needs shows |

`tests/test_launches.py` is the model's other half: random histories of launches against the code itself.
`tests/test_sessions.py` does the same with what a person does in the extension while the world runs: views, edits, pause,
reset. `FW_SIM_EXAMPLES=2500` tries more of them than the unit tests do. `tests/check_session.py` asks it of a world that
runs, for what an engine does with edits in any order: on Isaac Sim it found within a minute that an object that is not
static could not be placed while the world was paused.

## How fast

| Script | What it measures |
|---|---|
| `tests/bench_backends.py [scenario ...]` | whole worlds on MuJoCo (`--backend genesis`, `mock`), each in a process of its own for a few seconds: start, memory, processor, the time of a step, and how late the steps start in realtime (a controller hears that as jitter). A minute; `tests/bench_backends.sh` does it in the extension's image, with ROS 2, a subscriber and a lockstep box |
| `tests/bench_parts.py [words ...]` | what runs at every step or for every sample, each on its own: physics, what a renderer is told, messages, rays, noise, encoders. Half a minute |
| `npm run bench` in `extension/` | a world.yaml of 300 objects read, edited and linted, the asset libraries listed, the control channel read |
| `tests/bench_world.py` | a world that runs already, Isaac's too: memory, processor, speed |
| `tests/bench_physics.sh`, `bench_lidar.sh`, `bench_cameras.sh` | Isaac Sim by the number of robots, of rays and of cameras |

The Python ones write what [pyperf](https://pyperf.readthedocs.io) reads. Compare on one machine, the versions one after
the other:

```bash
git worktree add /tmp/before main
python tests/bench_backends.py -o /tmp/before.json --tree /tmp/before
python tests/bench_backends.py -o /tmp/now.json
python -m pyperf compare_to /tmp/before.json /tmp/now.json --table
```

## A release

fw_sim has a version of its own (`version` in `extension/package.json`), not fw's. Raise it in a pull request; after
the merge, once `ci` has passed on `main`, tag the merge commit `vX.Y.Z-rc.N`, and `vX.Y.Z` when that one is good:

```bash
git tag -a v0.2.0-rc.1 -m "fw_sim 0.2.0-rc.1" && git push origin v0.2.0-rc.1
```

`.github/workflows/release.yml` checks the tag, packages the extension and publishes `fw-sim-<version>.vsix` with its
install command. Actions > release > *Run workflow* is a dry run.
