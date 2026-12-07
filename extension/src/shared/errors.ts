// Centralized domain error classes for the extension (breaks cross-module error coupling).

export class FwSimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** What stops a Start or an import until the robots root is set (or the world restarted to mount it). */
export class RootProblem extends FwSimError {
  constructor(
    message: string,
    readonly restart = false,
  ) {
    super(message);
  }
}

/** What stops a Start when this window has no world (a folder with world.yaml), or has several. */
export class WorldProblem extends FwSimError {
  constructor(
    message: string,
    readonly candidates: string[] = [],
  ) {
    super(message);
  }
}

/** Legacy error when a mutation is attempted while the world runs and auto-pause is not used. */
export class PauseProblem extends FwSimError {}

/** Invalid world.yaml content or write refusal. */
export class WorldError extends FwSimError {}

/** Invalid robot.yaml content or folder layout. */
export class RobotError extends FwSimError {}
