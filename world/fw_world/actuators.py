"""S3: what an instance takes from fw: joint_position / joint_velocity / joint_effort and base_twist.

A command arriving between steps applies at the next physics step and holds until the next one
(sim-protocol.md: the world does no timeout of its own; fw's WATCHDOG / SAFE_STOP stop the robot).
Joints go through PhysX's joint drives on the instance's articulation view (sensors.py binds it):

  joint_velocity  drive with stiffness 0 and damping `damping` (default 1000): the joint follows the
                  speed as hard as the joint's max force (the URDF's effort limit) allows
  joint_position  drive with stiffness `stiffness` (default 1000) and damping `damping` (default 100)
  joint_effort    no drive (stiffness and damping 0); the effort is applied at every step

`stiffness` and `damping` are robot.yaml keys of the world's own (fw ignores keys it does not know).
base_twist is kinematic (decision 4 in the plan): at every step the root body is given the
commanded twist, in its own frame, whatever the wheels do. A zero twist stops the body once and
then lets go, so the wheels (joint_velocity) can drive it again: holding zero would pin the base.

Names of joints not in the entry's `joints` are ignored with one warning each (the protocol's rule).
"""

import numpy as np

from . import kinematics as km
from . import protocol

DEFAULT_GAINS = {"joint_velocity": (0.0, 1000.0), "joint_position": (1000.0, 100.0), "joint_effort": (0.0, 0.0)}
FIELD = {"joint_position": "position", "joint_velocity": "velocity", "joint_effort": "effort"}
ONE = np.zeros(1, dtype=np.uint32)  # the view holds one articulation: index 0


class InstanceActuators:
    def __init__(self, inst, node, qos, log):
        self.inst, self.node, self.log = inst, node, log
        self.subs = {}  # actuator name -> subscription
        self.pending = {}  # actuator name -> the latest message since the last step
        self.held = {}  # joint kind -> {dof index: value}; base_twist -> (v, w): what is applied now
        self.received = {}  # topic -> commands received this epoch (lockstep's `cmds` check)
        self.warned = set()
        self.view = None
        self.dofs = {}  # actuator name -> {joint name: dof index}
        for n, e in inst.robot["actuators"].items():
            if e["kind"] == "custom":
                continue
            topic = f"/{inst.ns}/{n}/cmd"
            cls = _msg_class(protocol.actuator_type(e))
            self.subs[n] = node.create_subscription(cls, topic, lambda m, n=n, t=topic: self.on_cmd(n, t, m), qos)

    def warn_once(self, key, text):
        if key not in self.warned:
            self.warned.add(key)
            self.log(text, "warn")

    def on_cmd(self, name, topic, m):
        from .ros_io import CALLS

        CALLS[0] += 1
        self.received[topic] = self.received.get(topic, 0) + 1
        self.pending[name] = m

    def bind(self, view, dof_names):
        """After sensors.bind: the same articulation view. Sets the drives and re-applies what was held
        (a physics reload puts the drives back to USD's)."""
        self.view, built = None, []
        if view is None:
            self.inst.actuators = []
            return
        ns = self.inst.ns
        stiff = np.asarray(view.get_dof_stiffnesses(), dtype=np.float32).copy()
        damp = np.asarray(view.get_dof_dampings(), dtype=np.float32).copy()
        for n, e in self.inst.robot["actuators"].items():
            kind = e["kind"]
            if kind == "custom":
                self.warn_once(("custom", n), f"{ns}/{n}: custom actuators are not built yet")
                continue
            if kind != "base_twist":
                missing = [j for j in e["joints"] if j not in dof_names]
                if missing:
                    self.warn_once(("bad", n), f"{ns}/{n}: not built: joints {missing} are not in the model (it has {dof_names})")
                    continue
                self.dofs[n] = {j: dof_names.index(j) for j in e["joints"]}
                ks, kd = DEFAULT_GAINS[kind]
                for i in self.dofs[n].values():
                    stiff[0, i] = float(e.get("stiffness", ks))
                    damp[0, i] = float(e.get("damping", kd))
            built.append(n)
        view.set_dof_stiffnesses(stiff, ONE)
        view.set_dof_dampings(damp, ONE)
        self.view = view
        self.inst.actuators = built
        self.reapply()

    def reapply(self):
        for kind in ("joint_position", "joint_velocity"):
            if self.held.get(kind):
                self.write_targets(kind)

    def write_targets(self, kind):
        get, put = {"joint_position": (self.view.get_dof_position_targets, self.view.set_dof_position_targets),
                    "joint_velocity": (self.view.get_dof_velocity_targets, self.view.set_dof_velocity_targets)}[kind]
        data = np.asarray(get(), dtype=np.float32).copy()
        for i, x in self.held[kind].items():
            data[0, i] = x
        put(data, ONE)

    def apply(self, dt):
        """Before a physics step: take the commands that arrived, then hold what must be re-applied."""
        if self.view is None:
            self.pending.clear()
            return
        changed = set()
        for n, m in self.pending.items():
            e = self.inst.robot["actuators"][n]
            kind = e["kind"]
            if n not in self.inst.actuators:
                continue
            if kind == "base_twist":
                self.held["base_twist"] = ((m.linear.x, m.linear.y, m.linear.z), (m.angular.x, m.angular.y, m.angular.z))
                continue
            values = getattr(m, FIELD[kind])
            held = self.held.setdefault(kind, {})
            for i, j in enumerate(m.name):
                if j not in self.dofs[n]:
                    self.warn_once((n, j), f"{self.inst.ns}/{n}: joint '{j}' is not one of {e['joints']}; ignored")
                    continue
                if i < len(values):
                    held[self.dofs[n][j]] = float(values[i])
            changed.add(kind)
        self.pending.clear()
        for kind in changed & {"joint_position", "joint_velocity"}:
            self.write_targets(kind)
        if self.held.get("joint_effort"):
            f = np.zeros((1, self.view.max_dofs), dtype=np.float32)
            for i, x in self.held["joint_effort"].items():
                f[0, i] = x
            self.view.set_dof_actuation_forces(f, ONE)
        if "base_twist" in self.held:
            v, w = self.held["base_twist"]
            if not any(v) and not any(w):
                del self.held["base_twist"]  # stopped now, released from the next step
            q = np.asarray(self.view.get_root_transforms())[0][3:7]
            vel = np.concatenate([km.rotate(q, v), km.rotate(q, w)]).astype(np.float32)[None, :]
            self.view.set_root_velocities(vel, ONE)

    def reset(self):
        """A new epoch: nothing held, nothing pending, counts from 0 (the drives come back at bind)."""
        self.held.clear()
        self.pending.clear()
        self.received.clear()

    def close(self):
        for sub in self.subs.values():
            self.node.destroy_subscription(sub)
        self.subs, self.view = {}, None


def _msg_class(type_name):
    pkg, _, name = type_name.split("/")
    return getattr(__import__(f"{pkg}.msg", fromlist=[name]), name)
