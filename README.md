# fw_sim

A VS Code extension that runs a simulated world for robots built with [fw](https://github.com/peichunhuang-1/fw):
Isaac Sim, Genesis or MuJoCo in Docker, or a mock world without a GPU. fw connects to it with `--target sim`.

Install, in a terminal of the machine that will run the world (over Remote SSH, the SSH window's), with a version from
[Releases](https://github.com/peichunhuang-1/fw_sim/releases):

```bash
V=0.2.0-rc.4; curl -fLO https://github.com/peichunhuang-1/fw_sim/releases/download/v$V/fw-sim-$V.vsix && code --install-extension fw-sim-$V.vsix --force
```

Then run **Developer: Reload Window**. How to use it: [docs](docs/README.md) (Chinese), from a first world
to every setting. Changing it: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

GPL-3.0-only ([LICENSE](LICENSE)). The furniture and city models in the world templates are Kenney's, CC0; their
licenses are beside them. The simulators are not included: their images are pulled or built on first use, under their
own licenses.
