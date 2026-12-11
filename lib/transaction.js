/**
 * Cross-call transaction bookkeeping for one open instance.
 *
 * The state lives in a module-level WeakMap keyed by the connection object: each
 * tool call looks the connection up again in the InstanceManager, so the WeakMap
 * is what keeps a transaction open between calls. It needs no cleanup — closing
 * an instance drops the connection, the server rolls the transaction back and
 * the entry goes away with the key.
 *
 * A statement that throws leaves the tracked state consistent with the server:
 * BEGIN is only recorded after it succeeds, a failed COMMIT keeps the transaction
 * active (it usually survives, so the caller can retry or roll back) and a failed
 * ROLLBACK drops the state (the server almost always ended it already). Savepoint
 * names are tracked only after the server accepted them.
 *
 * Boundary: lib/ops.js (sql_exec) consults this state and leaves a transaction
 * opened through sql_transaction alone: it neither wraps its own BEGIN around
 * it nor rolls it back after the script. A COMMIT / ROLLBACK issued through
 * sql_exec clears the tracked state so the next sql_transaction call starts
 * from the server's real position.
 *
 * @module @qeggs-dev/dsh-sql/lib/transaction
 */

/** Per-connection transaction state: `{ active, savepoints }`. */
const STATES = new WeakMap()

/** Savepoint names are inlined into SQL, so only plain identifiers are accepted. */
const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * The tracked state for one connection, created on first use.
 *
 * @param {object} conn - open connection object.
 * @returns {{ active: boolean, savepoints: string[] }} live state.
 */
export function transactionState(conn) {
  if ((typeof conn !== 'object' || conn === null) && typeof conn !== 'function') {
    throw new Error('A transaction needs an open connection object.')
  }
  let state = STATES.get(conn)
  if (state === undefined) {
    state = { active: false, savepoints: [] }
    STATES.set(conn, state)
  }
  return state
}

/**
 * Whether a transaction is tracked as active on this connection.
 *
 * @param {object} conn - open connection object.
 * @returns {boolean} true when sql_transaction has an open transaction.
 */
export function isTransactionActive(conn) {
  const state = STATES.get(conn)
  return state !== undefined && state.active === true
}

/**
 * Forget the tracked transaction after a caller-managed script ended it with
 * its own COMMIT / ROLLBACK (sql_exec inside an sql_transaction).
 *
 * @param {object} conn - open connection object.
 * @returns {void}
 */
export function clearTransactionState(conn) {
  const state = STATES.get(conn)
  if (state !== undefined) reset(state)
}

/**
 * Validate and normalize a savepoint name.
 *
 * @param {unknown} value - name from the tool arguments.
 * @returns {string} the trimmed, safe identifier.
 */
export function savepointName(value) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name === '') {
    throw new Error('name is required for savepoint, rollback_to and release: a simple identifier such as sp1.')
  }
  if (!SAVEPOINT_NAME.test(name)) {
    throw new Error('name must match ^[A-Za-z_][A-Za-z0-9_]*$: letters, digits and underscores, not starting with a digit.')
  }
  return name
}

/** Throw unless a transaction is active. */
function requireActive(state) {
  if (state.active !== true) {
    throw new Error('No transaction is active on this instance: call sql_transaction with op "begin" first.')
  }
}

/** Throw unless a savepoint name is tracked. */
function requireSavepoint(state, name) {
  if (!state.savepoints.includes(name)) {
    throw new Error('No savepoint named "' + name + '" exists in the active transaction; create it with op "savepoint" first.')
  }
}

/** Forget the transaction and its savepoints. */
function reset(state) {
  state.active = false
  state.savepoints = []
}

/**
 * Start a transaction on the connection.
 *
 * @param {object} conn - open connection.
 * @returns {Promise<void>} resolves once the server accepted BEGIN.
 */
export async function beginTransaction(conn) {
  const state = transactionState(conn)
  if (state.active === true) {
    throw new Error('A transaction is already active on this instance: commit or roll it back before beginning another.')
  }
  // Recorded only after BEGIN succeeded, so a rejected BEGIN leaves the state inactive.
  await conn.run('BEGIN')
  state.active = true
  state.savepoints = []
}

/**
 * Commit the active transaction.
 *
 * @param {object} conn - open connection.
 * @returns {Promise<void>} resolves once the server committed.
 */
export async function commitTransaction(conn) {
  const state = transactionState(conn)
  requireActive(state)
  // A failed COMMIT usually leaves the transaction open (SQLite reports SQLITE_BUSY while it
  // survives), so keep the state active with its savepoints: the caller can retry or roll back.
  await conn.run('COMMIT')
  reset(state)
}

/**
 * Roll the active transaction back.
 *
 * @param {object} conn - open connection.
 * @returns {Promise<void>} resolves once the server rolled back.
 */
export async function rollbackTransaction(conn) {
  const state = transactionState(conn)
  requireActive(state)
  try {
    await conn.run('ROLLBACK')
  } catch (error) {
    // A rejected ROLLBACK means the server already ended the transaction (aborted, or the
    // connection dropped). Drop the state instead of stranding the instance as "active".
    reset(state)
    throw error
  }
  reset(state)
}

/**
 * Create a savepoint inside the active transaction.
 *
 * @param {object} conn - open connection.
 * @param {unknown} rawName - savepoint name from the tool arguments.
 * @returns {Promise<void>} resolves once the server created the savepoint.
 */
export async function createSavepoint(conn, rawName) {
  const state = transactionState(conn)
  requireActive(state)
  const name = savepointName(rawName)
  if (state.savepoints.includes(name)) {
    // The dialects allow re-using a name, but that leaves two savepoints under one label and
    // makes release/rollback_to ambiguous, so this tool keeps names unique per transaction.
    throw new Error('A savepoint named "' + name + '" already exists in this transaction; release it or pick another name.')
  }
  await conn.run('SAVEPOINT ' + name)
  state.savepoints.push(name)
}

/**
 * Roll the transaction back to a savepoint, keeping the savepoint itself.
 *
 * @param {object} conn - open connection.
 * @param {unknown} rawName - savepoint name from the tool arguments.
 * @returns {Promise<void>} resolves once the server rolled back.
 */
export async function rollbackToSavepoint(conn, rawName) {
  const state = transactionState(conn)
  requireActive(state)
  const name = savepointName(rawName)
  requireSavepoint(state, name)
  // Every supported dialect keeps the savepoint after ROLLBACK TO, so it stays tracked.
  await conn.run('ROLLBACK TO SAVEPOINT ' + name)
}

/**
 * Release a savepoint.
 *
 * @param {object} conn - open connection.
 * @param {unknown} rawName - savepoint name from the tool arguments.
 * @param {string} [driver] - connection driver, which decides the release cascade.
 * @returns {Promise<void>} resolves once the server released the savepoint.
 */
export async function releaseSavepoint(conn, rawName, driver) {
  const state = transactionState(conn)
  requireActive(state)
  const name = savepointName(rawName)
  requireSavepoint(state, name)
  await conn.run('RELEASE SAVEPOINT ' + name)
  if (driver === 'mysql') {
    // MySQL keeps savepoints created after the released one.
    state.savepoints = state.savepoints.filter((item) => item !== name)
  } else {
    // SQLite and PostgreSQL also release every savepoint created after the named one.
    state.savepoints.splice(state.savepoints.indexOf(name))
  }
}
