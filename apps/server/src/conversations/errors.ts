/** Errors the HTTP layer maps to 404, 409 and 422. */
export class NotFound extends Error {}
export class Conflict extends Error {}
/** The request is well-formed but can't be done, e.g. a folder that may not be shared. */
export class Refused extends Error {}

/** The send or download was refused because of the requested share. */
export class ShareRefused extends Refused {}
