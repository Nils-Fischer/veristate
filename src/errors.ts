/** A step left the declared bounds: a value outside its type, an int overflow, or too many pending effects. The checker reports this as a violation. */
export class DomainError extends Error {}
