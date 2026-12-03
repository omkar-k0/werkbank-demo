// Domain errors; src/lib/api.ts maps them to HTTP status codes.
export class Forbidden extends Error {}
export class NotFound extends Error {}
export class BadRequest extends Error {}
