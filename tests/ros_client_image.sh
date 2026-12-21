#!/usr/bin/env bash
# Prints the image the tests' ROS clients run in: ros:humble-ros-base with Cyclone DDS, the test world's RMW by default
# (fw's default; FW_SIM_TEST_RMW, test_world.sh). Built once, then Docker's cache.
set -euo pipefail
TAG=fw-sim-ros-client:humble
docker image inspect "$TAG" >/dev/null 2>&1 || docker build -q -t "$TAG" - >/dev/null <<'DOCKERFILE'
FROM ros:humble-ros-base
RUN apt-get update && apt-get install -y --no-install-recommends ros-humble-rmw-cyclonedds-cpp && rm -rf /var/lib/apt/lists/*
DOCKERFILE
echo "$TAG"
