// Shared TCP connection helpers with TCP self-connect protection and post-connect error safety.

import * as net from "node:net";

/** True when a loopback connect to an unbound ephemeral port landed on its own local socket. */
export function isSelfConnect(s: net.Socket): boolean {
  return s.localPort === s.remotePort && s.localAddress === s.remoteAddress;
}

export interface ConnectTcpOptions {
  host: string;
  port: number;
  timeoutMs: number;
  encoding?: BufferEncoding;
  timeoutMessage?: string;
  selfConnectMessage?: string;
}

/** Connects over TCP, rejecting on timeout or loopback self-connect, and attaches a safe post-connect error handler. */
export function connectTcp(opts: ConnectTcpOptions): Promise<net.Socket> {
  const { host, port, timeoutMs, encoding, timeoutMessage, selfConnectMessage } = opts;
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      s.destroy();
      reject(new Error(timeoutMessage ?? "timed out"));
    }, timeoutMs);
    if (encoding) s.setEncoding(encoding);
    s.once("connect", () => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (isSelfConnect(s)) {
        // Nothing listens yet and the kernel picked the target port as the client's ephemeral source port.
        s.destroy();
        reject(new Error(selfConnectMessage ?? `nothing listens on ${port} (the connection reached itself)`));
        return;
      }
      // Post-connect errors (e.g. ECONNRESET/EPIPE) tear down cleanly via "close" instead of crashing Node.
      s.on("error", () => s.destroy());
      resolve(s);
    });
    s.once("error", (e) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

/** Non-intrusive reachability probe that closes immediately on connect and filters TCP self-connects. */
export async function probeTcp(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  try {
    const s = await connectTcp({ host, port, timeoutMs });
    s.destroy();
    return true;
  } catch {
    return false;
  }
}
