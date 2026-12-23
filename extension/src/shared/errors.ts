// What can be wrong, by who can put it right (ui/dialogs.ts offers what fits each).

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

/** Invalid world.yaml content or write refusal. */
export class WorldError extends FwSimError {}

/** Invalid robot.yaml content or folder layout. */
export class RobotError extends FwSimError {}
