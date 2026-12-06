




import { useEffect, useRef, useState } from 'react'
import type { SshApi } from '../api.ts'
import type { SshHostSummary, TunnelInfo } from '../../protocol.ts'
import { errorMessage, tt } from './helpers.ts'
import css from './panel.module.css'


export const TUNNEL_POLL_MS = 5000

/** Return `next` only for a user-visible change so an unchanged poll keeps the previous reference. */
export function diffTunnels(prev: TunnelInfo[] | null, next: TunnelInfo[]): TunnelInfo[] | null {
  if (prev === null) return next
  if (prev.length !== next.length) return next
  for (let index = 0; index < prev.length; index += 1) {
    const a = prev[index]
    const b = next[index]
    if (a.id !== b.id || a.alias !== b.alias || a.state !== b.state
      || a.localPort !== b.localPort || a.remoteHost !== b.remoteHost
      || a.remotePort !== b.remotePort || a.startedAt !== b.startedAt
      || a.error !== b.error) {
      return next
    }
  }
  return null
}


export interface TunnelsTabProps {
  api: SshApi
  /** Pause polling while the panel is closed without discarding form state. */
  active?: boolean

  onTunnelsChange?: (tunnels: readonly TunnelInfo[]) => void
}


export function TunnelsTab({ api, active = true, onTunnelsChange }: TunnelsTabProps) {
  const [hosts, setHosts] = useState<SshHostSummary[]>([])
  const [tunnels, setTunnels] = useState<TunnelInfo[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [alias, setAlias] = useState('')
  const [remotePort, setRemotePort] = useState('')
  const [remoteHost, setRemoteHost] = useState('')
  const [localPort, setLocalPort] = useState('')
  const [busy, setBusy] = useState(false)

  // Host loading failures must not block the tunnel list.
  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const list = await api.listHosts()
        if (!disposed) setHosts(list)
      } catch {
        // Tunnels may still exist; keep the list usable.
      }
    })()
    return () => { disposed = true }
  }, [api])

  // Sequence responses and diff the list so stale or unchanged polls cannot overwrite or re-render state.
  const seqRef = useRef(0)
  const mountedRef = useRef(true)
  const onTunnelsChangeRef = useRef(onTunnelsChange)
  onTunnelsChangeRef.current = onTunnelsChange
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const automaticRead = useRef<{ running: boolean; resume?: () => void }>({ running: false })
  useEffect(() => {
    if (!active) return
    let disposed = false
    const read = automaticRead.current
    let timer: ReturnType<typeof setInterval> | undefined
    const load = async (): Promise<void> => {
      if (disposed || read.running || document.visibilityState === 'hidden') return
      read.running = true
      const seq = ++seqRef.current
      try {
        const list = await api.listTunnels()
        if (disposed || seq !== seqRef.current) return
        setTunnels(prev => diffTunnels(prev, list) ?? prev)
        onTunnelsChangeRef.current?.(list)
        setError(null)
      } catch (cause) {
        if (disposed || seq !== seqRef.current) return
        setError(errorMessage(cause))
      } finally {
        read.running = false
        const resume = read.resume
        read.resume = undefined
        resume?.()
      }
    }
    const resume = (): void => {
      if (disposed || document.visibilityState === 'hidden') return
      // Keep only the latest visible refresh when close and reopen overlap.
      if (read.running) read.resume = resume
      else void load()
    }
    const stop = (): void => {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') {
        stop()
        if (read.resume === resume) read.resume = undefined
      } else if (timer === undefined) {
        resume()
        timer = setInterval(() => { void load() }, TUNNEL_POLL_MS)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    onVisibility()
    return () => {
      disposed = true
      seqRef.current += 1
      if (read.resume === resume) read.resume = undefined
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [api, active])

  const refresh = async (preserveError = false): Promise<void> => {
    const seq = ++seqRef.current
    try {
      const list = await api.listTunnels()
      if (!mountedRef.current || seq !== seqRef.current) return
      setTunnels(list)
      onTunnelsChangeRef.current?.(list)
      if (!preserveError) setError(null)
    } catch (cause) {
      if (!mountedRef.current || seq !== seqRef.current) return
      if (!preserveError) setError(errorMessage(cause))
    }
  }

  const stopTunnel = async (tunnelId: string): Promise<void> => {
    try {
      await api.stopTunnel(tunnelId)
      if (!mountedRef.current) return
      await refresh()
    } catch (cause) {
      if (!mountedRef.current) return
      setError(errorMessage(cause))
    }
  }

  const stopAll = async (): Promise<void> => {
    if (!window.confirm(tt('tunnel.stopAllConfirm'))) return
    setBusy(true)
    try {
      await api.stopAllTunnels(alias === '' ? undefined : alias)
      if (!mountedRef.current) return
      await refresh()
    } catch (cause) {
      if (!mountedRef.current) return
      setError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const start = async (): Promise<void> => {
    if (alias === '' || remotePort.trim() === '') return
    const remotePortNumber = Number(remotePort)
    const localPortNumber = localPort.trim() === '' ? undefined : Number(localPort)
    if (!Number.isInteger(remotePortNumber) || remotePortNumber < 1 || remotePortNumber > 65535) {
      setError(tt('form.portInvalid'))
      return
    }
    if (localPortNumber !== undefined && (!Number.isInteger(localPortNumber) || localPortNumber < 1 || localPortNumber > 65535)) {
      setError(tt('form.portInvalid'))
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const tunnel = await api.startTunnel({
        alias,
        remotePort: remotePortNumber,
        remoteHost: remoteHost.trim() === '' ? undefined : remoteHost.trim(),
        localPort: localPortNumber,
      })
      if (!mountedRef.current) return
      if (tunnel.state === 'failed') {
        setError(tt('tunnel.failed', { error: tunnel.error ?? 'unknown error' }))
        await refresh(true)
        return
      }
      setNotice(tt('tunnel.started', { localPort: tunnel.localPort }))
      setRemotePort('')
      setRemoteHost('')
      setLocalPort('')
      await refresh()
    } catch (cause) {
      if (!mountedRef.current) return
      setError(tt('tunnel.failed', { error: errorMessage(cause) }))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  return (
    <div className={css.tabBody}>
      <div className={css.controls}>
        <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { void stopAll() }}>{tt('tunnel.stopAll')}</button>
        <button type="button" className={css.ghostButton} onClick={() => { void refresh() }}>{tt('common.refresh')}</button>
      </div>
      {error !== null && <div className={css.banner} data-kind="error">{error}</div>}
      {notice !== null && <div className={css.banner} data-kind="ok">{notice}</div>}
      {tunnels !== null && tunnels.length === 0 && <div className={css.empty}>{tt('tunnel.empty')}</div>}
      <div className={css.tunnelList}>
        {(tunnels ?? []).map(tunnel => (
          <div key={tunnel.id} className={css.tunnelRow} data-state={tunnel.state}>
            <span className={css.tunnelLabel}>{tt('tunnel.row', { alias: tunnel.alias, localPort: tunnel.localPort, remoteHost: tunnel.remoteHost, remotePort: tunnel.remotePort })}</span>
            <button type="button" className={css.ghostButton} onClick={() => { void stopTunnel(tunnel.id) }}>{tt('tunnel.stop')}</button>
          </div>
        ))}
      </div>
      <div className={css.formCard}>
        <div className={css.formRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.alias')}</span>
            <select className={css.input} value={alias} onChange={event => { setAlias(event.target.value) }}>
              <option value="">{tt('terminal.selectHost')}</option>
              {hosts.map(host => <option key={host.alias} value={host.alias}>{host.alias}</option>)}
            </select>
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.remotePort')}</span>
            <input className={css.input} type="number" min={1} max={65535} value={remotePort} onChange={event => { setRemotePort(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.remoteHost')}</span>
            <input className={css.input} value={remoteHost} placeholder={tt('tunnel.remoteHostHint')} onChange={event => { setRemoteHost(event.target.value) }} />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('tunnel.localPort')}</span>
            <input className={css.input} type="number" min={1} max={65535} value={localPort} placeholder={tt('tunnel.localPortHint')} onChange={event => { setLocalPort(event.target.value) }} />
          </label>
        </div>
        <div>
          <button type="button" className={css.primaryButton} disabled={busy || alias === '' || remotePort.trim() === ''} onClick={() => { void start() }}>{tt('tunnel.start')}</button>
        </div>
      </div>
    </div>
  )
}
