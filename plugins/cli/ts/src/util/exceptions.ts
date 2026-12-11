export class Unsupported extends Error {
  constructor() {
    super("a shape only Python renders");
  }
}

export class PythonError extends Error {
  printed: string[] = [];

  constructor(
    readonly kind: string,
    readonly text: string,
  ) {
    super(`${kind}: ${text}`);
  }
}

export class TypedError extends Error {
  constructor(
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}
