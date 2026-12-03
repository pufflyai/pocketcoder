// A runner failure the controller can tell apart from other failures by its reason code.
export class SessionRunError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
  ) {
    super(message);
  }
}
