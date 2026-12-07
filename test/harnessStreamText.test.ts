import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'

import type {HarnessHost} from 'oorja-harness-host/host'
import {HarnessId, MessageType, type HostState, type StreamTextRequest} from 'oorja-harness-host/messages'

import {SharedHarnessHost} from 'oorja/lib/harnessHost/sharedHost/index'
import type {ServerMessage} from 'oorja/lib/harnessHost/sharedHost/server'
import {Future} from 'oorja/lib/utils'

test('text stream replies only go to the local connection that requested them', {timeout: 5000}, async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'oorja-text-'))
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oorja-${workdir.split('oorja-text-').at(-1)}` : join(workdir, 'host.sock')
  const models = {defaultModel: 'test', models: ['test']}
  const state: HostState = {
    type: MessageType.HOST_STATE,
    hostId: 'test',
    hostname: 'test',
    harnesses: [HarnessId.PI],
    models: {[HarnessId.PI]: models, [HarnessId.CODEX]: models, [HarnessId.CLAUDE_CODE]: models},
    sessions: [],
  }
  const open = (roomId: string) => SharedHarnessHost.open({
    socketPath,
    roomId,
    workdir,
    createHost: async (): Promise<HarnessHost> => ({
      getState: () => state,
      handleCommand: async () => {},
      stop: async () => {},
      streamText: async (_request, reply) => reply({type: 'text-delta', id: 'text', text: 'Title'}),
    }),
  })

  const requester = await open('room-a')
  const other = await open('room-b')
  try {
    const otherMessages: ServerMessage[] = []
    const registered = new Future<void>()
    const barrier = new Future<void>()
    other.listen((message) => {
      otherMessages.push(message)
      if (otherMessages.length === 1) registered.resolve?.()
      if (otherMessages.length === 2) barrier.resolve?.()
    })
    other.emitState()
    await registered.promise

    const reply = new Future<ServerMessage>()
    requester.listen((message) => reply.resolve?.(message))
    const request: StreamTextRequest = {
      type: 'text.stream', requestId: 'one', harnessId: HarnessId.PI, model: 'test', prompt: 'Title',
    }
    requester.streamText(request, 'user:browser-1:user')
    assert.deepEqual(await reply.promise, {
      type: 'text.reply',
      requesterSession: 'user:browser-1:user',
      event: {type: 'text.stream.part', requestId: 'one', part: {type: 'text-delta', id: 'text', text: 'Title'}},
    })
    other.emitState()
    await barrier.promise
    assert.deepEqual(otherMessages.map(({type}) => type), ['event', 'event'])
  } finally {
    await other.stop()
    await requester.stop()
    await rm(workdir, {recursive: true, force: true})
  }
})
