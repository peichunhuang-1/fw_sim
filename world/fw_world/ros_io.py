"""The world's own ROS node (rclpy): /clock and the /fw_sim/* control topics.

Sensors built from OmniGraph publish through Isaac's ROS 2 bridge; what must follow the
protocol exactly (time, control messages, QoS) goes through this node.
"""

from . import protocol

CALLS = [0]  # ROS callbacks run so far (every subscription of the world's node bumps it): spin_once drains by it


class RosIO:
    def __init__(self, node_name="fw_sim_world"):
        import rclpy
        from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy
        from rosgraph_msgs.msg import Clock
        from std_msgs.msg import String

        self.rclpy = rclpy
        if not rclpy.ok():
            rclpy.init()
        self.node = rclpy.create_node(node_name)
        self.String, self.Clock = String, Clock

        def qos(depth, latched=False):
            return QoSProfile(depth=depth, reliability=ReliabilityPolicy.RELIABLE,
                              durability=DurabilityPolicy.TRANSIENT_LOCAL if latched else DurabilityPolicy.VOLATILE)

        n = self.node
        self.world_pub = n.create_publisher(String, "/fw_sim/world", qos(1, True))
        self.control_pub = n.create_publisher(String, "/fw_sim/control", qos(10))
        self.clock_pub = n.create_publisher(Clock, "/clock", qos(1))
        self.step_pub = n.create_publisher(String, "/fw_sim/step", qos(1, True))
        self.on_hello = self.on_status = self.on_done = None
        n.create_subscription(String, "/fw_sim/done", self._done, qos(100))
        n.create_subscription(String, "/fw_sim/hello", self._hello, qos(100, True))
        n.create_subscription(String, "/fw_sim/status", self._status, qos(100))

    def _hello(self, msg):
        CALLS[0] += 1
        if self.on_hello:
            self.on_hello(msg.data)

    def _status(self, msg):
        CALLS[0] += 1
        if self.on_status:
            self.on_status(msg.data)

    def _done(self, msg):
        CALLS[0] += 1
        if self.on_done:
            self.on_done(msg.data)

    def publish_step(self, msg):
        self.step_pub.publish(self.String(data=protocol.encode(msg)))

    def spin(self, timeout):
        """Wait up to `timeout` seconds for ROS callbacks (lockstep: for the boxes' done)."""
        self.rclpy.spin_once(self.node, timeout_sec=timeout)

    def publish_control(self, msg):
        self.control_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_world(self, msg):
        self.world_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_clock(self, t_ns):
        from builtin_interfaces.msg import Time

        self.clock_pub.publish(self.Clock(clock=Time(sec=t_ns // 1_000_000_000, nanosec=t_ns % 1_000_000_000)))

    def spin_once(self, most=64):
        """Run the callbacks waiting now (rclpy's spin_once runs at most one): until a call runs none."""
        for _ in range(most):
            before = CALLS[0]
            self.rclpy.spin_once(self.node, timeout_sec=0)
            if CALLS[0] == before:
                break

    def node_names(self):
        """Full names of the nodes now in the ROS graph."""
        return {(ns.rstrip("/") + "/" + n) for n, ns in self.node.get_node_names_and_namespaces()}

    def close(self):
        self.node.destroy_node()
        self.rclpy.try_shutdown()
