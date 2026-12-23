# Changes and checks

## What CI runs

`.github/workflows/ci.yml`, on every pull request and on each push to `main`:

| Job | What it checks |
|---|---|
| checks | `scripts/check.sh`: the extension's typecheck, eslint, prettier and unit tests (the mock world end to end among them), its pages in a browser (`npm run test:ui`), the Python unit tests, ruff (lint and format), pyright. With `CI` set, a missing ruff, pyright or browser fails it instead of being skipped. Then `tests/check_imports.py`: every module of `world/fw_world` imports, and `scripts/package.sh`: the `.vsix` a release would have |
| explore | not on pull requests: `npm run test:explore`, the World Editor used at random for three minutes |
| Python 3.9 | `requires-python` is `>=3.9`: `pip install -e .`, every module imports, the unit tests (those that need an extra are skipped) |
| contract | `tests/check_contract.py` against fw's `sim-protocol.md` (zh and en): the world's protocol constants, and the extension's robots root and host assets folder (`extension/src/shared/constants.ts`) |
| MuJoCo end to end | `npm run test:mujoco-e2e`, MuJoCo on the CPU (`MUJOCO_GL=osmesa`) |
| peers | `tests/check_peers.sh`: fw's sim-protocol.md says that where multicast does not pass, each side names the other as a Cyclone DDS peer. The mock world and `check_world.py` in two containers with multicast off: not found without the peers, found with them |
| fw robots | `tests/check_fw_robots.sh`: a robot imported by the extension's own code is what the dev container of a released fw has at `/robots`: `fw robots list` shows it valid with its commit, read-only, and `fw check` reads it. The fw image is named in the script (`FW_IMAGE`) |

fw's version of the contract is `FW_REF` in the workflow: `main`, except while a change here needs a change of fw's that
is not merged yet. Then it names that branch, and goes back to `main` once fw has merged it.

The tools are pinned in `pyproject.toml` (`.[dev]`): a newer ruff or pyright judges the same code differently.

## What only a machine with a GPU runs

GitHub's runners have no GPU, and the Genesis image (18 GB) is bigger than their disk. Run these before a pull request
that touches what they cover:

| Script | What | When |
|---|---|---|
| `tests/check_genesis.sh` | the Genesis backend, in the image the extension builds: what every backend does alike (`tests/backend_contract.py`; the unit tests run it for MuJoCo and the mock), and a world end to end (the same test as MuJoCo's) | a change to `world/fw_world/backends/genesis/` or `backends/base.py`, the views, `docker/Dockerfile.genesis` |
| `tests/check_isaac.sh` | the same contract on Isaac Sim's physics (under a minute) | a change to `world/fw_world/backends/isaac/` or `backends/base.py` |
| `tests/check_fw_sim.sh <fw checkout> s1…s7` | Isaac Sim with fw's own stage checks (connection, clock, the closed loop, reset, lockstep) | a change to the Isaac world, the protocol, the sensors or the actuators |
| `tests/test_vscode.sh` (`--vsix`: the packaged extension) | the extension in a real VS Code against an Isaac world of its own (fw's `fw-dev-editor` image). On a runner without Isaac, 7 of its 18 tests pass and the world's 11 fail (`no-image`) | a change to the extension |
| `tests/test_world.sh start` and the `tests/check_*.py` | an Isaac test world and the ROS checks against it (world, actuators, reset, lockstep, add_robot, views, render latency) | the same |

Not tested anywhere: macOS (Metal), for want of a Mac.

## A release

fw_sim has a version of its own (`version` in `extension/package.json`), not fw's. Raise it in a pull request; after
the merge, once `ci` has passed on `main`, tag the merge commit `vX.Y.Z-rc.N`, and `vX.Y.Z` when that one is good:

```bash
git tag -a v0.2.0-rc.1 -m "fw_sim 0.2.0-rc.1" && git push origin v0.2.0-rc.1
```

`.github/workflows/release.yml` checks the tag, packages the extension and publishes `fw-sim-<version>.vsix` with its
install command. Actions > release > *Run workflow* is a dry run.
