/**
 * A dev-server handler that is `async`, so a failure in it is that request's alone.
 *
 * Vite calls a handler and awaits nothing, so what an `async` one throws is a rejection nobody
 * handles, and Node ends the process on one. Given to `next` it is Vite's to report: the request is
 * answered with its error page, the terminal says what failed, and the server goes on.
 *
 * ⛔ Every `async` handler a plugin registers is wrapped in it (`tests/dev-async-handler.test.js`
 * reads them all). Until 2026-12-26 each caught only the failures it foresaw, so a data file read
 * while it was being written, or an address that doesn't decode, stopped `uniweb dev`.
 *
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: (err?: unknown) => void) => Promise<unknown>} handler
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: (err?: unknown) => void) => Promise<unknown>}
 */
export const asyncHandler = (handler) => (req, res, next) => handler(req, res, next).catch(next)
