export class BondTiming {
  readonly #probes: { id: number; sent: number }[] = []
  readonly #udp: boolean
  #deviation = 0
  #last = 0
  #rtt = 0

  constructor(udp: boolean) { this.#udp = udp }
  get last(): number { return this.#last }
  get rtt(): number { return this.#rtt }
  get repairAfter(): number {
    if (!this.#udp) return Math.max(250, 3 * this.#rtt)
    return Math.min(1500, Math.max(250, this.#rtt + Math.max(100, 4 * this.#deviation)))
  }

  sentProbe(id: number, now: number): void {
    if (!this.#udp) this.#probes.length = 0
    if (this.#probes.length === 4) this.#probes.shift()
    this.#probes.push({ id, sent: now })
  }

  probeDue(now: number): boolean {
    const count = this.#probes.length
    let interval: number
    if (!this.#udp) interval = this.#last ? 10000 : 1000
    else if (!this.#last) interval = count < 4 ? 400 : 1000
    else if (!count) interval = 8000
    else if (count < 3) interval = Math.max(1000, this.repairAfter)
    else interval = 3000
    return now - (this.#probes.at(-1)?.sent ?? this.#last) >= interval
  }

  suspect(now: number): boolean {
    const third = this.#probes[2]
    return this.#udp && !!this.#last && !!third && now - third.sent >= Math.max(1000, this.repairAfter)
  }

  pong(id: number, now: number): boolean {
    const probe = this.#probes.find(p => p.id === id)
    return !!probe && this.#confirm(probe.sent, now)
  }

  // Never bootstrap a path from an ACK or sample a retransmission.
  receipt(sent: number, now: number): boolean {
    return this.#udp && !!this.#last && this.#confirm(sent, now)
  }

  #confirm(sent: number, now: number): boolean {
    const elapsed = now - sent
    if (elapsed < 0 || (this.#udp && elapsed > 3000)) return false
    const sample = Math.max(1, Math.round(elapsed))
    if (!this.#udp || !this.#rtt) {
      this.#rtt = sample; this.#deviation = Math.floor(sample / 2)
    } else {
      this.#deviation = Math.round((3 * this.#deviation + Math.abs(this.#rtt - sample)) / 4)
      this.#rtt = Math.round((7 * this.#rtt + sample) / 8)
    }
    this.#probes.length = 0
    this.#last = now
    return true
  }
}
