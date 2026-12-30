// Advertise only non-internal IPv4 addresses on interfaces a LAN peer can route to.

import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'

// Exclude tunnel and VPN interfaces because their private endpoints are not LAN authorities.
const TUNNEL_INTERFACE_PREFIXES: readonly string[] = [
  'utun', 'tun', 'tap', 'ppp', 'ipsec', 'wg', 'wireguard', 'tailscale', 'nordlynx', 'proton', 'openvpn', 'zt',
]

// Exclude VM and container bridges except real bridged LAN interfaces.
const VIRTUAL_INTERFACE_PREFIXES: readonly string[] = [
  'docker', 'veth', 'virbr', 'vmnet', 'vboxnet', 'vethernet', 'br-',
]

// Use a denial list so a host with only a routable public address still has an advertiseable base.
function isUnreachableIPv4(octets: readonly number[]): boolean {
  const [a = 0, b = 0] = octets
  if (a === 0) return true
  if (a === 127) return true
  // 100.64.0.0/10 is carrier-grade NAT and unreachable from the physical LAN.
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  // 198.18.0.0/15 is commonly used by fake-IP TUN gateways.
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

export function isUnadvertisableInterface(name: string): boolean {
  const lower = name.toLowerCase()
  return [...TUNNEL_INTERFACE_PREFIXES, ...VIRTUAL_INTERFACE_PREFIXES].some(prefix => lower.startsWith(prefix))
}

export function privateIPv4(ip: string): boolean {
  return isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)
}

export function isAdvertisableIPv4(address: string): boolean {
  const parts = address.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some(octet => !Number.isInteger(octet) || octet > 255)) return false
  return !isUnreachableIPv4(octets)
}

export interface LanCandidate {
  iface: string
  address: string
}

export type NetworkInterfaceMap = ReturnType<typeof networkInterfaces>

export function lanIPv4Candidates(interfaces: NetworkInterfaceMap = networkInterfaces()): LanCandidate[] {
  const candidates: LanCandidate[] = []
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (isUnadvertisableInterface(name)) continue
    for (const iface of addresses ?? []) {
      if (iface.family !== 'IPv4' || iface.internal) continue
      if (!isAdvertisableIPv4(iface.address)) continue
      candidates.push({ iface: name, address: iface.address })
    }
  }
  return candidates
}

export function lanIPv4Addresses(interfaces: NetworkInterfaceMap = networkInterfaces()): string[] {
  return lanIPv4Candidates(interfaces).map(candidate => candidate.address)
}
