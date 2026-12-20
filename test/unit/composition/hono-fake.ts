/** The SDK fake host imports optional Hono support; composition tests never invoke HTTP. */
export class Hono {
  on(): void { throw new Error('HTTP routing is outside this composition test'); }
  request(): never { throw new Error('HTTP requests are outside this composition test'); }
}
