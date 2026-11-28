"""The world's own ROS node (rclpy): /clock and the /fw_sim/* control topics.

Every protocol topic is made from protocol.TOPICS (name, QoS); the sensors, truth and commands of
the instances use the same node (sensors.py, actuators.py).
"""

from . import protocol

CALLS = [0]  # ROS callbacks run so far (every subscription of the world's node bumps it): spin_once drains by it


def msg_class(type_name):
    """The rclpy message class of a type name such as sensor_msgs/msg/Imu."""
    import importlib

    pkg, _, name = type_name.split("/")
    return getattr(importlib.import_module(f"{pkg}.msg"), name)


def topic_qos(topic):
    """The QoS of a protocol topic, as protocol.TOPICS has it: reliable; transient_local when latched."""
    from rclpy.qos import DurabilityPolicy, QoSProfile, ReliabilityPolicy

    latched, depth = protocol.TOPICS[topic]
    return QoSProfile(depth=depth, reliability=ReliabilityPolicy.RELIABLE,
                      durability=DurabilityPolicy.TRANSIENT_LOCAL if latched else DurabilityPolicy.VOLATILE)


def data_qos():
    """The QoS of every sensor, truth and command topic (protocol.DATA_DEPTH): reliable, volatile, keep_last."""
    from rclpy.qos import DurabilityPolicy, HistoryPolicy, QoSProfile, ReliabilityPolicy

    return QoSProfile(depth=protocol.DATA_DEPTH, history=HistoryPolicy.KEEP_LAST,
                      reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.VOLATILE)


class RosIO:
    def __init__(self, node_name="fw_sim_world"):
        import rclpy
        from rosgraph_msgs.msg import Clock
        from std_msgs.msg import String

        self.rclpy = rclpy
        if not rclpy.ok():
            rclpy.init()
        self.node = rclpy.create_node(node_name)
        self.String, self.Clock = String, Clock
        n = self.node

        def pub(msg, topic):
            return n.create_publisher(msg, topic, topic_qos(topic))

        def sub(topic, handler):
            return n.create_subscription(String, topic, handler, topic_qos(topic))

        self.world_pub = pub(String, "/fw_sim/world")
        self.control_pub = pub(String, "/fw_sim/control")
        self.step_pub = pub(String, "/fw_sim/step")
        self.clock_pub = pub(Clock, "/clock")
        self.on_hello = self.on_status = self.on_done = None  # text -> None, set by the world
        sub("/fw_sim/hello", lambda m: self._call(self.on_hello, m))
        sub("/fw_sim/status", lambda m: self._call(self.on_status, m))
        sub("/fw_sim/done", lambda m: self._call(self.on_done, m))

    @staticmethod
    def _call(handler, m):
        CALLS[0] += 1
        if handler:
            handler(m.data)

    def publish_world(self, msg):
        self.world_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_control(self, msg):
        self.control_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_step(self, msg):
        self.step_pub.publish(self.String(data=protocol.encode(msg)))

    def publish_clock(self, t_ns):
        from builtin_interfaces.msg import Time

        self.clock_pub.publish(self.Clock(clock=Time(sec=t_ns // 1_000_000_000, nanosec=t_ns % 1_000_000_000)))

    def spin(self, timeout):
        """Wait up to `timeout` seconds for ROS callbacks (lockstep: for the boxes' done)."""
        self.rclpy.spin_once(self.node, timeout_sec=timeout)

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
