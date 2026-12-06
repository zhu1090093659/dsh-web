/** Drive the real socket so the frozen handshake proves the token stays in the upgrade header, not the URL. */
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { platformSocket, teamSocketHeaders, teamSocketUrl } from '../src/host/channel.ts'
import { loadHandshakeSample } from './support/contract.ts'

let server: Server | undefined

afterEach(async () => {
  await new Promise<void>(resolve => {
    if (server === undefined) return resolve()
    server.close(() => resolve())
  })
  server = undefined
})

async function upgradeListener(): Promise<{ port: number, upgrade: Promise<IncomingMessage> }> {
  let received: (request: IncomingMessage) => void = () => {}
  const upgrade = new Promise<IncomingMessage>(resolve => { received = resolve })
  server = createServer()
  server.on('upgrade', (request, socket) => {
    received(request)
    socket.destroy()
  })
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', () => resolve()))
  return { port: (server.address() as AddressInfo).port, upgrade }
}

function queryOf(url: string): URLSearchParams {
  return new URLSearchParams(url.split('?')[1] ?? '')
}

describe('team channel handshake', () => {
  it('operator sees the Host Token presented in the upgrade header and never in the URL', async () => {
    // Given the frozen handshake sample and a hub listener
    const sample = loadHandshakeSample()
    const authorizationName = Object.keys(sample.headers).find(name => name.toLowerCase() === 'authorization')
    if (authorizationName === undefined) throw new Error('the handshake sample declares no Authorization header')
    const scheme = sample.headers[authorizationName].split(' ')[0]
    const versionName = Object.keys(sample.headers).find(name => name.toLowerCase() === 'x-team-hub-protocol-version')
    if (versionName === undefined) throw new Error('the handshake sample declares no protocol version header')
    const { port, upgrade } = await upgradeListener()
    const url = teamSocketUrl('http://127.0.0.1:' + String(port) + '/', 'team_1', 7)

    // When the platform socket opens the team channel with the Host Token
    const socket = platformSocket(url, { message() {}, closed() {} }, teamSocketHeaders('th_host_secret'))
    const request = await upgrade
    socket.close()

    // Then the upgrade carries exactly what the sample declares, and the URL only
    expect(request.headers[authorizationName.toLowerCase()]).toBe(scheme + ' th_host_secret')
    expect(request.headers[versionName.toLowerCase()]).toBe(sample.headers[versionName])
    const samplePath = sample.url.split('?')[0].replace(/^wss:\/\/<hub-domain>/, '').replace(':teamId', 'team_1')
    expect(String(request.url).split('?')[0]).toBe(samplePath)
    const expected = queryOf(sample.url)
    const actual = queryOf(String(request.url))
    expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort())
    expect(actual.get('protocol_version')).toBe(expected.get('protocol_version'))
    expect(actual.get('since_seq')).toBe('7')

    const rejected = sample.rejected.filter(entry => entry.case === 'token in the query string')
    expect(rejected.map(entry => entry.error)).toEqual(['UNAUTHORIZED'])
    expect(String(request.url)).not.toContain('th_host_secret')
  })
})
