/** Wire-protocol level error raised by RemoteClientCore. */
export class RemoteClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RemoteClientError';
    this.code = code;
  }
}
