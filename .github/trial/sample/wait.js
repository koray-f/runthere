// node wait.js <mark>: does nothing. Ends by itself after five minutes, so that a failed check leaves nothing behind.
setTimeout(() => undefined, 5 * 60 * 1000)
