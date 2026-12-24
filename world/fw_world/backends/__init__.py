"""The simulators. Each is a package with `CAPABILITIES` (core.scene.BackendCapabilities), `add_arguments(parser)`, which
adds the flags only it has, and `run(world, config, args)`, which runs a checked world (world_schema.world_spec) until it
ends. Importing one does not need its simulator installed."""

BACKENDS = ("isaac", "mujoco", "genesis", "mock")
