/**
 * Keep a driver connection's `error` event from taking the Host down.
 *
 * `pg`'s Client and `mysql2`'s promise Connection are EventEmitters that emit
 * `error` when the server drops the socket (restart, `docker stop`, network
 * loss). Node re-throws an `error` event that has no listener, which crashed
 * the DSH process whenever an open instance lost its database. The watch
 * attaches that missing listener, remembers the first failure, and turns every
 * later call into one readable error instead of a process exit.
 *
 * @module @qeggs-dev/dsh-sql/lib/drivers/connection-watch
 */

/**
 * Normalize anything thrown or emitted into an Error with a message.
 *
 * @param {unknown} value - emitted error value.
 * @returns {Error} normalized error.
 */
function asError(value) {
  if (value instanceof Error) return value
  return new Error(typeof value === 'string' ? value : String(value))
}

/**
 * Attach an `error` listener to one driver connection.
 *
 * @param {object} emitter - pg Client or mysql2 promise Connection.
 * @param {string} label - human target, used in the readable error.
 * @returns {{
 *   failed(): boolean,
 *   failure(): Error|null,
 *   assertAlive(): void,
 *   dispose(): void,
 * }} watch handle.
 */
export function watchConnection(emitter, label) {
  let failure = null
  const onError = (error) => {
    // Keep the first failure: later events only repeat the same socket death.
    if (failure === null) failure = asError(error)
  }
  if (emitter !== undefined && emitter !== null && typeof emitter.on === 'function') {
    emitter.on('error', onError)
  }
  return {
    failed: () => failure !== null,
    failure: () => failure,
    /** Throw the recorded failure before a query reaches a dead socket. */
    assertAlive() {
      if (failure === null) return
      throw new Error(
        label +
          ' connection lost: ' +
          failure.message +
          '. Close the instance with sql_lifespan_control op "close" and open it again.',
      )
    },
    dispose() {
      if (emitter !== undefined && emitter !== null && typeof emitter.removeListener === 'function') {
        emitter.removeListener('error', onError)
      }
    },
  }
}
