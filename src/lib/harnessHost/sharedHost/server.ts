import {chmod, rm} from 'node:fs/promises'
import {createServer, type Server, type Socket} from 'node:net'

import type {HarnessHost} from 'oorja-harness-host/host'
import type {HarnessCommand, HarnessEvent, HostState} from 'oorja-harness-host/messages'

export type ClientMessage =
  | {type: 'command'; roomId: string; senderSession: string; command: HarnessCommand; workdir: string}
  | {type: 'state.emit'; roomId: string}

export type ServerMessage = {type: 'event'; event: HarnessEvent; recipient?: string}

export class SharedHostServer {
  static start = async ({
    socketPath,
    createHost,
  }: {
    socketPath: string
    createHost: (emit: (event: HarnessEvent) => void) => Promise<HarnessHost>
  }) => {
    const connections = new Set<Socket>()
    const roomsByConnection = new Map<Socket, string>()
    const roomsBySession = new Map<string, string>()
    const roomsByRequest = new Map<string, {roomId: string; senderSession: string}>()
    const host = await createHost((event) => sendEventToRooms(roomsByConnection, roomsBySession, roomsByRequest, event))
    const server = new SharedHostServer({socketPath, host, connections, roomsByConnection, roomsBySession, roomsByRequest})
    try {
      await server.listen()
    } catch (error) {
      await host.stop()
      throw error
    }
    return server
  }

  private readonly server: Server

  private constructor(
    private readonly options: {
      socketPath: string
      host: HarnessHost
      connections: Set<Socket>
      roomsByConnection: Map<Socket, string>
      roomsBySession: Map<string, string>
      roomsByRequest: Map<string, {roomId: string; senderSession: string}>
    },
  ) {
    this.server = createServer(this.handleConnection)
  }

  stop = async () => {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()))
    this.options.connections.forEach((socket) => socket.destroy())
    this.options.connections.clear()
    this.options.roomsByConnection.clear()
    this.options.roomsBySession.clear()
    this.options.roomsByRequest.clear()
    await closed
    await this.options.host.stop()
    await removeSocket(this.options.socketPath)
  }

  private listen = async () => {
    await removeSocket(this.options.socketPath)
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.options.socketPath, () => {
        this.server.removeListener('error', reject)
        resolve()
      })
    })
    if (process.platform !== 'win32') {
      await chmod(this.options.socketPath, 0o600)
    }
  }

  private handleConnection = (socket: Socket) => {
    this.options.connections.add(socket)
    readMessages<ClientMessage>(socket, (message) => this.handleMessage(socket, message))
    socket.once('close', () => {
      this.options.connections.delete(socket)
      this.options.roomsByConnection.delete(socket)
    })
  }

  private handleMessage = (socket: Socket, message: ClientMessage) => {
    this.options.roomsByConnection.set(socket, message.roomId)
    switch (message.type) {
      case 'command':
        switch (message.command.type) {
          case 'message.submit':
            this.options.roomsBySession.set(message.command.sessionId, message.roomId)
            break
          case 'text.stream':
            this.options.roomsByRequest.set(message.command.requestId, {
              roomId: message.roomId,
              senderSession: message.senderSession,
            })
            break
        }
        this.options.host.handleCommand(message.command, message.workdir)
        break
      case 'state.emit':
        if (this.isPublisher(socket, message.roomId)) {
          sendMessage(socket, {
            type: 'event',
            event: stateForRoom(this.options.host.getState(), message.roomId, this.options.roomsBySession),
          })
        }
        break
    }
  }

  private isPublisher = (socket: Socket, roomId: string) => {
    for (const [connection, connectionRoomId] of this.options.roomsByConnection) {
      if (connectionRoomId === roomId) {
        return connection === socket
      }
    }
    return false
  }
}

export const sendMessage = (socket: Socket, message: ClientMessage | ServerMessage) => {
  socket.write(`${JSON.stringify(message)}\n`)
}

export const readMessages = <Message>(socket: Socket, receive: (message: Message) => void) => {
  let pending = ''
  socket.setEncoding('utf8')
  socket.on('data', (data) => {
    pending += data
    const messages = pending.split('\n')
    pending = messages.pop() ?? ''
    messages.forEach((message) => receive(JSON.parse(message) as Message))
  })
}

const removeSocket = async (socketPath: string) => {
  if (process.platform !== 'win32') {
    await rm(socketPath, {force: true})
  }
}

const sendEventToRooms = (
  connections: Map<Socket, string>,
  roomsBySession: Map<string, string>,
  roomsByRequest: Map<string, {roomId: string; senderSession: string}>,
  event: HarnessEvent,
) => {
  switch (event.type) {
    case 'host.state': {
      const rooms = new Set<string>()
      for (const [socket, roomId] of connections) {
        if (!rooms.has(roomId)) {
          rooms.add(roomId)
          sendMessage(socket, {type: 'event', event: stateForRoom(event, roomId, roomsBySession)})
        }
      }
      return
    }
    case 'text.stream.part': {
      const request = roomsByRequest.get(event.requestId)
      if (request) {
        for (const [socket, roomId] of connections) {
          if (roomId === request.roomId) {
            sendMessage(socket, {type: 'event', event, recipient: request.senderSession})
            break
          }
        }
      }
      switch (event.part.type) {
        case 'finish':
        case 'error':
          roomsByRequest.delete(event.requestId)
          break
      }
      return
    }
    default: {
      const roomId = roomsBySession.get(event.sessionId)
      for (const [socket, connectionRoomId] of connections) {
        if (connectionRoomId === roomId) {
          sendMessage(socket, {type: 'event', event})
          break
        }
      }
    }
  }
}

const stateForRoom = (state: HostState, roomId: string, roomsBySession: Map<string, string>): HostState => ({
  ...state,
  sessions: state.sessions.filter(({sessionId}) => roomsBySession.get(sessionId) === roomId),
})
