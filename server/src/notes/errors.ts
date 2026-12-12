export class NoteError extends Error {
  constructor(message: string, public status = 400, public extra?: Record<string, unknown>) { super(message); }
}
