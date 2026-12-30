import { describe, expect, it } from 'vitest'
import { leaseTcpRoute, startMappedRoute } from '../src/host/route-nat.ts'

function gateway(ip = [203, 0, 113, 7]) {
  const requests: Buffer[] = []
  const response = Buffer.alloc(16)
  response[1] = 130
  response.writeUInt16BE(12229, 8)
  response.writeUInt16BE(41568, 10)
  response.writeUInt32BE(120, 12)
  const exchange = async (request: Buffer): Promise<Buffer> => {
    requests.push(request)
    return request[1] === 0 ? Buffer.from([0, 128, 0, 0, 0, 0, 0, 1, ...ip]) : response
  }
  const options = { exchange, hostname: 'home.example.org', localPort: 12229, preferredPort: 0,
    lookup: async () => ['203.0.113.7'],
  }
  return { requests, options, response }
}

describe('optional TCP mapping behind a residential gateway', () => {
  it('operator renews the precise WAN port for the dedicated WSS listener only', async () => {
    // Given a private TCP listener whose DNS record is the external IP reported by the gateway
    const { options, requests } = gateway()
    // When a lease is obtained and renewed
    const lease = await leaseTcpRoute(options)
    const renewal = await leaseTcpRoute({ ...options, preferredPort: lease.port })
    // Then only that local TCP port was mapped and the assigned external port is reused
    expect(lease.origin).toBe('wss://home.example.org:41568')
    expect(renewal.seconds).toBe(120)
    expect(requests[1]).toEqual(Buffer.from([0, 2, 0, 0, 47, 197, 0, 0, 0, 0, 0, 120]))
    expect(requests[3]?.readUInt16BE(6)).toBe(41568)
  })

  it('operator keeps the relay when the gateway is behind CGNAT or DNS names another machine', async () => {
    // Given private, shared, or mismatched addresses
    for (const address of [[10, 0, 0, 1], [100, 64, 1, 1], [100, 127, 0, 1], [203, 0, 113, 8]]) {
      const { requests, options } = gateway(address)
      // When validating the external address
      await expect(leaseTcpRoute(options)).rejects.toThrow()
      // Then no TCP mapping is requested
      expect(requests).toEqual([Buffer.from([0, 0])])
    }
  })

  it('operator never advertises an unrelated, failed or short-lived mapping', async () => {
    // Given a response with an error, wrong port, wrong opcode or unusable lifetime
    for (const [offset, value] of [[3, 1], [8, 0], [1, 129], [15, 15]] as const) {
      const { options, response } = gateway()
      response[offset] = value
      // When the gateway responds
      const lease = leaseTcpRoute(options)
      // Then the host rejects the lease
      await expect(lease).rejects.toThrow('NAT-PMP')
    }
  })

  it('operator cannot start a mapping without a suitable gateway and TLS identity', () => {
    // Given an explicitly enabled listener with no TLS files
    const notices: string[] = []
    const options = { address: '192.168.10.10', log: (line: string) => { notices.push(line) }, upgrade: async () => undefined }
    // When starting with absent or incomplete parameters
    const invalid = startMappedRoute({ ...options, env: {} })
    const missing = startMappedRoute({ ...options, env: { DSH_REMOTE_NAT_HOST: 'home.example.org', DSH_REMOTE_NAT_GATEWAY: '192.168.10.1' } })
    // Then there is no listener, mapping or public candidate
    expect(invalid).toBeUndefined()
    expect(missing).toBeUndefined()
    expect(notices).toHaveLength(2)
  })
})
