/**
 * A database that goes away while an instance is open must never take the Host
 * down. `pg` (and `mysql2`) emit an `error` event on the connection when the
 * server drops the socket; Node re-throws an `error` with no listener, which
 * crashed DSH on 2026-12-13. These tests use a tiny PostgreSQL-protocol stub so
 * the disconnect is reproduced offline.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import { watchConnection } from '../lib/drivers/connection-watch.js'
import { connect as connectPostgres } from '../lib/drivers/postgresql.js'

/** 32-bit big-endian integer. */
function int32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeInt32BE(value)
  return buffer
}

/** One PostgreSQL protocol message: type byte, length, payload. */
function message(type, payload) {
  return Buffer.concat([Buffer.from(type, 'ascii'), int32(payload.length + 4), payload])
}

/** A NUL-terminated protocol string. */
function cstring(value) {
  return Buffer.from(value + '\u0000', 'utf8')
}

/**
 * Accept one client and complete just enough of the startup handshake for
 * `pg` to consider the connection ready, then destroy the socket.
 *
 * @returns {Promise<{ port: number, close(): Promise<void> }>} stub server.
 */
function startStubPostgres() {
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.once('data', () => {
      // AuthenticationOk, one ParameterStatus, BackendKeyData, ReadyForQuery.
      socket.write(
        Buffer.concat([
          message('R', int32(0)),
          message('S', Buffer.concat([cstring('server_version'), cstring('15.0')])),
          message('K', Buffer.concat([int32(1234), int32(5678)])),
          message('Z', Buffer.from('I', 'ascii')),
        ]),
      )
      // Let the client finish `connect()`, then drop the link like a stopped
      // database would.
      setTimeout(() => socket.destroy(), 30)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          server.close(() => done())
        }),
      })
    })
  })
}

/** Wait a moment. */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('watchConnection absorbs the error event and reports it readably', () => {
  const emitter = new EventEmitter()
  // Without a listener Node re-throws the event, which is what crashed the Host.
  assert.throws(() => emitter.emit('error', new Error('boom')), /boom/)

  const watch = watchConnection(emitter, 'PostgreSQL db:5432/x')
  assert.doesNotThrow(() => emitter.emit('error', new Error('socket closed')))
  assert.equal(watch.failed(), true)
  assert.equal(watch.failure().message, 'socket closed')
  assert.throws(() => watch.assertAlive(), /PostgreSQL db:5432\/x connection lost: socket closed/)
  assert.throws(() => watch.assertAlive(), /Close the instance with sql_lifespan_control/)

  // Only the first failure is kept: later events repeat the same socket death.
  emitter.emit('error', new Error('second'))
  assert.equal(watch.failure().message, 'socket closed')

  watch.dispose()
  assert.throws(() => emitter.emit('error', new Error('after dispose')), /after dispose/)
})

test('a PostgreSQL server that vanishes mid-session does not crash and fails readably', async () => {
  const stub = await startStubPostgres()
  let connection
  try {
    connection = await connectPostgres({
      config: normalizeConfig({}),
      baseUrl: 'postgresql://127.0.0.1:' + stub.port,
      username: 'tester',
      password: 'secret',
      database: 'testdb',
    })
    assert.match(connection.target, /127\.0\.0\.1:\d+\/testdb$/)

    // Wait for the stub to drop the socket, then call the driver again.
    let failure
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        await connection.run('select 1')
      } catch (error) {
        failure = error
        break
      }
      await delay(20)
    }
    assert.ok(failure !== undefined, 'the driver never reported the lost connection')
    // Once the connection event has been observed, the driver says exactly what
    // happened; before the listener existed the process exited instead.
    await assert.rejects(
      async () => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          try {
            await connection.run('select 1')
          } catch (error) {
            if (/connection lost/.test(error.message)) throw error
          }
          await delay(10)
        }
        throw new Error('no readable connection-lost error')
      },
      /PostgreSQL 127\.0\.0\.1:\d+\/testdb connection lost/,
    )
  } finally {
    // Closing a dead connection has to succeed so the registry can drop it.
    if (connection !== undefined) await assert.doesNotReject(() => connection.close())
    await stub.close()
  }
})
