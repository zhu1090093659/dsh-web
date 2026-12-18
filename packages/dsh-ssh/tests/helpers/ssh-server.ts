







import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type Server as NetServer } from 'node:net'
import { Server, utils as ssh2Utils, type ClientChannel, type Connection as ServerConnection } from 'ssh2'


export const TEST_USER = 'tester'
export const TEST_PASSWORD = 'secret'

/** Hook for tests that must act while a command is in flight. */
let startedHook: CommandStartedHook | undefined





export function onCommandStarted(hook: CommandStartedHook | undefined): void {
  startedHook = hook
}


export interface KeyPairPaths {
  privateKey: string
  publicKey: string
}


function generateKey(target: string): void {
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', target, '-N', '', '-q'], { stdio: 'ignore' })
}

/** Resolves when the remote channel exists, avoiding sleeps and keeping ordering deterministic under load. */
export type CommandStartedHook = (command: string) => void


function handleCommand(command: string, stream: ClientChannel): void {
  startedHook?.(command)
  const respond = (out: string, code: number): void => {
    if (out !== '') stream.write(out)
    stream.exit(code)
    stream.close()
  }
  if (command === 'echo hello') respond('hello\n', 0)
  else if (command === 'echo ok') respond('ok\n', 0)
  else if (command === 'out-and-err') {
    stream.write('hello out\n')
    // ssh2 types stderr as readable, but the server shim must write to it at runtime.
    const stderrWriter = stream.stderr as unknown as { write(text: string): void }
    stderrWriter.write('hello err\n')
    stream.exit(0)
    stream.close()
  } else if (command === 'exit 7') respond('', 7)
  else if (command === 'true') respond('', 0)
  else if (command === 'hang') {
    // Never answer so the caller's timeout must close the channel.
    stream.on('close', () => undefined)
  } else if (command === 'echo-lines') {
    stream.on('data', (chunk: Buffer) => { stream.write(chunk) })
    stream.on('end', () => { stream.exit(0); stream.close() })
  } else {
    respond('sh: unknown command\n', 127)
  }
}


export class TestSshServer {

  readonly port: number

  connectCount = 0
  /** One request per forwarded session channel, proving whether and how often the client asked. */
  agentRequests = 0
  /** False models `AllowAgentForwarding no`; the client must surface the refusal. */
  acceptAgentForwarding = true

  readonly keyPair: KeyPairPaths
  private readonly server: Server
  private readonly clients: ServerConnection[]
  private readonly echoServer: NetServer
  private readonly dir: string
  /** Shared holder lets the connection listener count requests on the instance being constructed. */
  private readonly harnessState: { current: TestSshServer | undefined }

  private constructor(
    port: number,
    server: Server,
    echoServer: NetServer,
    dir: string,
    keyPair: KeyPairPaths,
    clients: ServerConnection[],
    harnessState: { current: TestSshServer | undefined },
  ) {
    this.port = port
    this.server = server
    this.echoServer = echoServer
    this.dir = dir
    this.keyPair = keyPair
    this.clients = clients
    this.harnessState = harnessState
    harnessState.current = this
  }


  get echoPort(): number {
    const address = this.echoServer.address()
    return typeof address === 'object' && address !== null ? address.port : 0
  }


  static async start(): Promise<TestSshServer> {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-test-'))
    const hostKey = join(dir, 'host.key')
    generateKey(hostKey)
    const keyPair: KeyPairPaths = {
      privateKey: join(dir, 'client.key'),
      publicKey: join(dir, 'client.key.pub'),
    }
    generateKey(keyPair.privateKey)

    const echoServer = createServer((socket) => {
      socket.on('data', (chunk: Buffer) => socket.write(chunk))
    })
    await new Promise<void>((resolve) => { echoServer.listen(0, '127.0.0.1', resolve) })

    const clients: ServerConnection[] = []
    const harnessState: { current: TestSshServer | undefined } = { current: undefined }
    let connectCount = 0
    const server = new Server({ hostKeys: [readFileSync(hostKey)] }, (client) => {
      clients.push(client)
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password' && ctx.username === TEST_USER && ctx.password === TEST_PASSWORD) {
          ctx.accept()
          return
        }
        if (ctx.method === 'publickey' && ctx.username === TEST_USER) {
          // Compare the offered public key so key-auth tests prove the configured key file was used.
          const parsed = ssh2Utils.parseKey(readFileSync(keyPair.publicKey))
          const expected = parsed instanceof Error || parsed === null ? undefined : parsed.getPublicSSH()
          if (ctx.key !== undefined && expected !== undefined && ctx.key.data.equals(expected)) {
            ctx.accept()
            return
          }
          ctx.reject()
          return
        }
        ctx.reject()
      }).on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          // Accept once per session so the remote can open an agent channel back through the link.
          session.on('auth-agent', (acceptAgent, rejectAgent) => {
            const harness = harnessState.current
            if (harness === undefined) {
              rejectAgent()
              return
            }
            harness.agentRequests += 1
            if (harness.acceptAgentForwarding) acceptAgent()
            else rejectAgent()
          })
          session.on('exec', (acceptExec, _rejectExec, info) => {
            const stream = acceptExec() as unknown as ClientChannel
            handleCommand(info.command, stream)
          })
          session.on('pty', (acceptPty) => acceptPty())
          session.on('window-change', () => undefined)
          session.on('shell', (acceptShell) => {
            const stream = acceptShell() as unknown as ClientChannel
            let channelClosed = false
            stream.on('data', (chunk: Buffer) => stream.write(chunk))
            stream.on('close', () => {
              // Echo channel close for the SSH protocol, guarded against re-entry.
              if (channelClosed) return
              channelClosed = true
              try { stream.close() } catch { /* already closed */ }
            })
          })
          session.on('sftp', () => undefined)
          session.on('subsystem', () => undefined)
        })
        client.on('tcpip', (acceptTcp, _rejectTcp, info) => {
          const stream = acceptTcp()
          const target = connect({ host: info.destIP, port: info.destPort })
          stream.pipe(target).pipe(stream)
          target.on('error', () => { try { stream.close() } catch { /* closed */ } })
        })
      })
    })
    server.on('connection', () => { connectCount += 1 })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const harness = new TestSshServer(port, server, echoServer, dir, keyPair, clients, harnessState)
    harness.connectCount = connectCount
    // Keep the connection counter fresh despite the static listener binding.
    server.on('connection', () => { harness.connectCount += 1 })
    return harness
  }


  killAllClients(): void {
    for (const client of this.clients) {
      try { client.end() } catch { /* already gone */ }
    }
  }


  async stop(): Promise<void> {
    try { this.echoServer.close() } catch { /* closed */ }
    await new Promise<void>((resolve) => { this.server.close(() => resolve()) })
    rmSync(this.dir, { recursive: true, force: true })
  }
}
