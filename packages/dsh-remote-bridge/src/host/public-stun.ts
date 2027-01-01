// Shared anonymous STUN reflectors for host UDP discovery and WebRTC ICE.
// Ports include 443 and 18000 for networks that only allow common web-facing ranges.
export interface PublicStunEndpoint { readonly host: string; readonly port: number }

export const DEFAULT_PUBLIC_STUN: readonly PublicStunEndpoint[] = Object.freeze([
  { host: 'stun.cloudflare.com', port: 3478 },
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun1.l.google.com', port: 19302 },
  { host: 'stun.miwifi.com', port: 3478 },
  { host: 'stun.chat.bilibili.com', port: 3478 },
  { host: 'stun.hitv.com', port: 3478 },
  { host: 'stun.douyucdn.cn', port: 18000 },
  { host: 'stun.nextcloud.com', port: 443 },
  { host: 'stun.voip.blackberry.com', port: 3478 },
  { host: 'stun.hot-chilli.net', port: 3478 },
  { host: 'stun.voipbuster.com', port: 3478 },
  { host: 'stun.sipnet.net', port: 3478 },
])
