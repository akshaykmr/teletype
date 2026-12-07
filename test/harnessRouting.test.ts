import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {connect, type Socket} from 'node:net'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import test from 'node:test'
import {setTimeout} from 'node:timers/promises'

import {
  HarnessId,
  MessageType,
  SessionStatus,
  TurnOutcome,
  type HarnessCommand,
  type HarnessEvent,
  type HostState,
} from 'oorja-harness-host/messages'
import {readMessages, sendMessage, SharedHostServer, type ServerMessage} from 'oorja/lib/harnessHost/sharedHost/server'

test('shared host sends session events and session state only to their space', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'oorja-harness-routing-'))
  const socketPath = path.join(directory, 'host.socket')
  let emit!: (event: HarnessEvent) => void
  const handled = new Set<string>()
  const state: HostState = {
    type: MessageType.HOST_STATE,
    hostId: 'machine',
    hostname: 'computer',
    harnesses: [],
    models: {} as HostState['models'],
    sessions: ['session-a', 'session-b'].map((sessionId) => ({
      harnessId: HarnessId.CODEX,
      sessionId,
      workdir: '/tmp',
      model: 'codex',
      status: SessionStatus.IDLE,
      pendingMessages: [],
      turnBuffer: [],
    })),
  }
  const server = await SharedHostServer.start({
    socketPath,
    createHost: async (send) => {
      emit = send
      return {
        getState: () => state,
        handleCommand: async (command: HarnessCommand) => {
          switch (command.type) {
            case MessageType.MESSAGE_SUBMIT:
              handled.add(command.sessionId)
              break
            case MessageType.TEXT_STREAM:
              handled.add(command.requestId)
              break
          }
        },
        stop: async () => {},
      }
    },
  })
  t.after(async () => {
    await server.stop()
    rmSync(directory, {recursive: true, force: true})
  })

  const join = async (roomId: string) => {
    const socket = connect(socketPath)
    await once(socket, 'connect')
    const events: HarnessEvent[] = []
    const messages: ServerMessage[] = []
    readMessages<ServerMessage>(socket, (message) => {
      messages.push(message)
      events.push(message.event)
    })
    sendMessage(socket, {type: 'state.emit', roomId})
    return {socket, events, messages}
  }

  const firstA = await join('room-a')
  await waitFor(() => firstA.events.length === 1)
  const roomB = await join('room-b')
  await waitFor(() => roomB.events.length === 1)
  const secondA = await join('room-a')

  const submit = (socket: Socket, roomId: string, sessionId: string) => {
    sendMessage(socket, {
      type: 'command',
      roomId,
      senderSession: `browser-${roomId}`,
      workdir: '/tmp',
      command: {type: MessageType.MESSAGE_SUBMIT, sessionId} as HarnessCommand,
    })
  }
  submit(firstA.socket, 'room-a', 'session-a')
  submit(roomB.socket, 'room-b', 'session-b')
  await waitFor(() => handled.size === 2)

  const turn: HarnessEvent = {
    type: MessageType.TURN_ENDED,
    hostId: 'machine',
    harnessId: HarnessId.CODEX,
    sessionId: 'session-a',
    turnId: 'turn-a',
    sequence: 1,
    outcome: TurnOutcome.COMPLETED,
  }
  emit(turn)
  await waitFor(() => firstA.events.some((event) => event.type === turn.type))

  sendMessage(roomB.socket, {type: 'state.emit', roomId: 'room-b'})
  await waitFor(() => roomB.events.filter((event) => event.type === MessageType.HOST_STATE).length === 2)
  emit(state)
  await waitFor(() => firstA.events.filter((event) => event.type === MessageType.HOST_STATE).length === 2)
  await waitFor(() => roomB.events.filter((event) => event.type === MessageType.HOST_STATE).length === 3)
  await setTimeout(20)

  assert.equal(firstA.events.filter((event) => event.type === MessageType.TURN_ENDED).length, 1)
  assert.equal(secondA.events.filter((event) => event.type === MessageType.TURN_ENDED).length, 0)
  assert.equal(secondA.events.filter((event) => event.type === MessageType.HOST_STATE).length, 0)
  assert.equal(roomB.events.filter((event) => event.type === MessageType.TURN_ENDED).length, 0)
  assert.deepEqual(
    firstA.events.filter((event) => event.type === MessageType.HOST_STATE).at(-1)?.sessions.map(({sessionId}) => sessionId),
    ['session-a'],
  )
  assert.deepEqual(
    roomB.events.filter((event) => event.type === MessageType.HOST_STATE).at(-1)?.sessions.map(({sessionId}) => sessionId),
    ['session-b'],
  )

  sendMessage(firstA.socket, {
    type: 'command',
    roomId: 'room-a',
    senderSession: 'browser-room-a',
    workdir: '/tmp',
    command: {
      type: MessageType.TEXT_STREAM,
      requestId: 'request-a',
      harnessId: HarnessId.CODEX,
      model: 'codex',
      prompt: 'Hello',
    },
  })
  await waitFor(() => handled.has('request-a'))
  emit({
    type: MessageType.TEXT_STREAM_PART,
    requestId: 'request-a',
    part: {type: 'error', error: 'simulated'},
  })
  await waitFor(() => firstA.events.some((event) => event.type === MessageType.TEXT_STREAM_PART))
  assert.equal(firstA.messages.at(-1)?.recipient, 'browser-room-a')
  assert.equal(secondA.events.some((event) => event.type === MessageType.TEXT_STREAM_PART), false)
  assert.equal(roomB.events.some((event) => event.type === MessageType.TEXT_STREAM_PART), false)
})

const waitFor = async (ready: () => boolean) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (ready()) return
    await setTimeout(10)
  }
  throw new Error('Timed out waiting for shared host message')
}
