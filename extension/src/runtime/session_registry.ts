// Tracks active simulator sessions per world folder and allocates non-overlapping control/view port ranges.

import { type BackendKind } from "../shared/types";

export interface WorldSession {
  id: string;
  worldFolder: string;
  backend: BackendKind;
  host: string;
  controlPort: number;
  viewPort: number;
}

const VIEW_PORT_BLOCK = 8;

export class SessionRegistry {
  private readonly sessions = new Map<string, WorldSession>();

  register(session: WorldSession): void {
    this.sessions.set(session.id, session);
  }

  unregister(id: string): void {
    this.sessions.delete(id);
  }

  get(id: string): WorldSession | undefined {
    return this.sessions.get(id);
  }

  list(): WorldSession[] {
    return [...this.sessions.values()];
  }

  /** Allocates the first free (controlPort, viewPort) pair starting from the configured base ports. */
  allocatePorts(baseControlPort: number, baseViewPort: number): { controlPort: number; viewPort: number } {
    const usedControl = new Set([...this.sessions.values()].map((s) => s.controlPort));
    const usedViewStarts = new Set([...this.sessions.values()].map((s) => s.viewPort));
    let controlPort = baseControlPort;
    while (usedControl.has(controlPort)) controlPort++;
    let viewPort = baseViewPort;
    while (usedViewStarts.has(viewPort)) viewPort += VIEW_PORT_BLOCK;
    return { controlPort, viewPort };
  }
}
