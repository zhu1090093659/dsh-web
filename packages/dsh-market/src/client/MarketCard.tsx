/**
 * The market card: a first-level settings section that browses
 * dsh-market.com (skins / pets / community plugins), ranks entries by
 * device-backed likes, and offers one-click install — assets land in the
 * DSH home directories through the host gateway, while plugins go through the
 * official in-process plugin manager's remote face when the host publishes it
 * (the same call the official Plugins page makes), fall back to the family
 * pluginManager service otherwise, and hand management of an installed plugin
 * over to the official Plugins page instead of re-implementing it.
 */

import { useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react'
import { marketTurnstileToken, TURNSTILE_ACTION_INSTALL } from './turnstile.ts'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { PluginSettingsCard, ToggleSwitch } from './PluginSettingsCard.tsx'
import { SegmentGroup } from './SegmentGroup.tsx'
import { CardForm, booleanField, type CardActions, type CardShell, type FieldState as CardFieldState } from './settings-form.ts'
import {
  getPluginManagerSnapshot,
  subscribePluginManager,
  type InstalledPluginItem,
  type PluginManagerService,
} from './plugin-manager-bridge.ts'
import {
  entryInstalled,
  installCommand,
  installSpec,
  isInstallSpecValid,
  managePackageName,
} from './install-source.ts'
import {
  getNativePluginFaces,
  installViaOfficialManager,
  subscribeNativePluginFaces,
  type NativePluginManagerService,
  type PluginNavigationService,
} from './native-plugin-faces.ts'
import { byCategory, bySubcategory, categoryCounts, subcategoryCounts } from './filter.ts'
import {
  CATEGORY_LABEL_KEY,
  PRESET_CATEGORY_LABEL_KEY,
  PRESET_SUBCATEGORY_IDS,
  SUBCATEGORY_IDS,
  SUBCATEGORY_LABEL_KEY,
} from './categories.ts'
import type { MarketKey } from './locales.ts'
import cardCss from './settings-card.module.css'
import css from './market.module.css'

const MARKET_ORIGIN = 'https://dsh-market.com'

/** The configuration fields this card edits (the settings entry's own schema). */
export interface MarketSettings {
  /** Master switch for the market card. */
  enabled?: boolean
}

/** What the market card renders. */
export interface MarketCardState extends CardShell {
  enabled: CardFieldState
}

/** The registration-side face the card's slot entry injects. */
export interface MarketCardFace extends CardActions {
  hooks: {
    marketCard: SnapshotStore<MarketCardState>
  }
  /**
   * Open one external URL in the official sidebar browser, or in a new browser
   * tab when this shell declares no browser tab type.
   */
  openExternal: (url: string) => void
}

/** Bridges the market config form onto the card's staged form. */
export class MarketCardController {
  private readonly form: CardForm<MarketSettings>
  private readonly store: SnapshotStore<MarketCardState>

  /** @param scope - the bound configuration form of the market card's settings entry. */
  constructor(scope: ConfigForm<MarketSettings>) {
    this.form = new CardForm(scope, [
      booleanField('enabled'),
    ])
    this.store = this.form.bind(() => this.projection())
  }

  private projection(): MarketCardState {
    return {
      ...this.form.shell(),
      enabled: this.form.field('enabled'),
    }
  }

  /**
   * Build the face the card's slot registration injects.
   * @param openExternal - the shell-bound external-link opener.
   */
  inject(openExternal: (url: string) => void): MarketCardFace {
    return { hooks: { marketCard: this.store }, openExternal, ...this.form.actions() }
  }

  /** Release the form subscription; the slot disposer calls this on teardown. */
  dispose(): void {
    this.form.dispose()
  }
}

type Kind = 'skin' | 'pet' | 'plugin' | 'preset'

/**
 * Catalog kind the curated 编辑推荐 category may reference. Presets are out
 * of scope: the category curates skins, pets and community plugins only.
 */
type PickKind = 'skin' | 'pet' | 'plugin'

/** Store-card categories: the curated picks tab plus one tab per catalog kind. */
type Tab = 'picks' | Kind

/** One catalog record the store card hands to the Presets panel. */
export interface WorkshopPresetRecord {
  id: string
  name?: string
  nameEn?: string
  author?: string
  description?: string
  descriptionEn?: string
  version?: string
  tags?: string[]
  repo?: string
  rank?: number
}

/** Marker key props of the Presets panel cell. */
export interface WorkshopPanelKeyProps {
  /** Marker field: key props are intentionally empty. */
  children?: never
}

/**
 * Owner share the store card passes to a contributed asset panel. The card
 * owns the catalog fetch and the download gateway; the panel owns the
 * kind-specific state machine behind them.
 */
export interface WorkshopPanelOwnerProps {
  /** Catalog records for the panel's kind. */
  items?: readonly WorkshopPresetRecord[]
  /** Catalog fetch state. */
  catalogState?: 'loading' | 'ready' | 'error'
  /** Whether the loopback asset gateway answered. */
  gateway?: boolean
  /** Install-event counts by asset id. */
  installs?: Record<string, number>
  /** Download one asset into its DSH home directory. */
  install?: (id: string, force: boolean) => Promise<{ dest: string }>
  /** Record a successful install with the market. */
  reportInstall?: (id: string) => Promise<number>
}

interface MarketRecord {
  id: string
  name?: string
  nameEn?: string
  displayName?: string
  author?: string
  description?: string
  descriptionEn?: string
  rank?: number
  version?: string
  preview?: { light?: string; dark?: string }
  spritesheet?: string
  previews?: string[]
  category?: string
  subcategory?: string
  npm?: string
  repo?: string
  tags?: string[]
}

interface MarketStats {
  skin: Record<string, number>
  pet: Record<string, number>
  plugin: Record<string, number>
  preset: Record<string, number>
  installs?: Record<Kind, Record<string, number>>
}

/** One fixed 编辑推荐 reference, resolved against the loaded catalogs. */
interface EditorPickRecord {
  kind?: string
  id?: string
}

interface MarketData {
  items: Record<Kind, MarketRecord[]>
  stats: MarketStats
  /** Curated picks, in the fixed editorial order published by the workshop. */
  picks?: EditorPickRecord[]
}

const KIND_LABEL: Record<Kind, MarketKey> = {
  skin: 'tab.skin',
  pet: 'tab.pet',
  plugin: 'tab.plugin',
  preset: 'tab.preset',
}

/** Tab order: the curated picks category leads the catalog kinds. */
const TAB_ORDER: readonly Tab[] = ['picks', 'skin', 'pet', 'plugin', 'preset']
const TAB_LABEL: Record<Tab, MarketKey> = { picks: 'tab.picks', ...KIND_LABEL }

function deviceFp(): string {
  const key = 'dsh-market-web-fp'
  let fp = ''
  try {
    fp = window.localStorage.getItem(key) || ''
  } catch {
    /* storage unavailable (private mode, sandboxed): use an ephemeral fingerprint */
  }
  if (!fp || !/^[A-Za-z0-9_-]{16,64}$/.test(fp)) {
    fp = window.crypto.randomUUID ? window.crypto.randomUUID() : 'fp-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
    try {
      window.localStorage.setItem(key, fp)
    } catch {
      /* ephemeral for this tab */
    }
  }
  return fp
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  return res.json()
}

async function fetchJsonOptional(url: string): Promise<unknown | null> {
  try { return await fetchJson(url) } catch { return null }
}

function formatCount(count: number): string {
  if (count >= 1_000_000) return (Math.round(count / 100_000) / 10) + 'm'
  if (count >= 1_000) return (Math.round(count / 100) / 10) + 'k'
  return String(count)
}

/** Props the renderer binds for the market card. */
export type MarketCardProps =
  PropsLocale<'dsh-web-ui-market'>
  & InjectFace<MarketCardFace>
  & PropsRenderSlots<'dsh-workshop.panel'>
  & {
    /** Remote data override (injected for tests). */
    remote?: MarketData | null
    /** Host gateway override; null forces the degraded copy-only UI (injected for tests). */
    gateway?: {
      install(kind: Kind, id: string, force: boolean): Promise<{ dest: string }>
      list(): Promise<{ skins: string[]; pets: string[]; presets: string[] }>
    } | null
    /** Plugin-manager face override; undefined reads the bridged cordis service. */
    pluginManager?: PluginManagerService | null
    /** Official remote plugin manager override; undefined reads the bridged remote face. */
    nativePluginManager?: NativePluginManagerService | null
    /** Official Plugins page navigation override; undefined reads the bridged service. */
    pluginNavigation?: PluginNavigationService | null
    /** Turnstile token override (injected for tests). */
    turnstileToken?: () => Promise<string>
    /** Npm-downloads data override: a data object (injected for tests) or a loader. */
    npmDownloads?: Record<string, number> | (() => Promise<Record<string, number> | null>)
    /** Install-event recorder override (injected for tests); returns the fresh count. */
    reportInstall?: (kind: Kind, id: string) => Promise<number>
    /**
     * Bulk install-event recorder override (injected for tests). One call
     * reports every asset a bulk install covered; returns the fresh count
     * per asset id.
     */
    reportInstallBatch?: (kind: Kind, ids: string[]) => Promise<Record<string, number>>
    /** Market-origin base for test injection. */
    marketOrigin?: string
  }

/**
 * Render the market card.
 */
export function MarketCard(props: MarketCardProps): ReactNode {
  const { t, renderSlot } = props
  const state = props.useMarketCard((snapshot) => snapshot)
  const disabled = !state.writable
  const cardVisible = state.enabled.text !== 'false'

  const [tab, setTab] = useState<Tab>('skin')
  const [query, setQuery] = useState('')
  const [cat, setCat] = useState('all')
  const [subcat, setSubcat] = useState('all')
  const [data, setData] = useState<MarketData | null>(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [installed, setInstalled] = useState<{ skins: string[]; pets: string[]; presets: string[] }>({ skins: [], pets: [], presets: [] })
  const [installing, setInstalling] = useState<string | null>(null)
  const [conflict, setConflict] = useState<{ kind: Kind; id: string; dest: string } | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [callouts, setCallouts] = useState<Record<string, string>>({})
  const [pluginList, setPluginList] = useState<readonly InstalledPluginItem[] | null>(null)
  const [pluginErrors, setPluginErrors] = useState<Record<string, string>>({})
  const [npmDownloads, setNpmDownloads] = useState<Record<string, number>>({})
  const likeSeq = useRef(new Map<string, number>())
  // Bulk "install all missing" state. The first tap only arms the button,
  // because a full catalog pulls a lot of data and the count is not obvious
  // from the button label alone.
  const [installAllArmed, setInstallAllArmed] = useState(false)
  const [installAll, setInstallAll] = useState<{ phase: 'idle' | 'checking' | 'running'; done: number; total: number; failed: number; reported: number; note: string } | null>(null)

  // Remote data (test override or the live market site).
  useEffect(() => {
    if (props.remote !== undefined) {
      setData(props.remote)
      setFailed(false)
      setLoading(false)
      if (props.npmDownloads !== undefined && typeof props.npmDownloads !== 'function') {
        setNpmDownloads(props.npmDownloads)
      }
      return
    }
    let alive = true
    setLoading(true)
    const downloadsLoader: () => Promise<unknown | null> = typeof props.npmDownloads === 'function'
      ? props.npmDownloads
      : props.npmDownloads !== undefined ? async () => props.npmDownloads : () => fetchJsonOptional(MARKET_ORIGIN + '/api/npm-downloads')
    void Promise.all([
      fetchJson(MARKET_ORIGIN + '/manifest/skins.json'),
      fetchJson(MARKET_ORIGIN + '/manifest/pets.json'),
      fetchJson(MARKET_ORIGIN + '/manifest/plugins.json'),
      fetchJson(MARKET_ORIGIN + '/manifest/presets.json').catch(() => ({ items: [] })),
      fetchJson(MARKET_ORIGIN + '/api/stats'),
      // The curated picks list is optional: an older deployment without the
      // manifest leaves the picks tab empty instead of failing the catalog.
      fetchJsonOptional(MARKET_ORIGIN + '/manifest/editor-picks.json'),
      downloadsLoader(),
    ]).then(([skins, pets, plugins, presets, stats, picks, downloads]) => {
      if (!alive) return
      const s = (stats ?? { skin: {}, pet: {}, plugin: {}, preset: {} }) as MarketStats
      setData({
        items: {
          skin: ((skins as { items: MarketRecord[] }).items) ?? [],
          pet: ((pets as { items: MarketRecord[] }).items) ?? [],
          plugin: ((plugins as { items: MarketRecord[] }).items) ?? [],
          preset: ((presets as { items?: MarketRecord[] }).items) ?? [],
        },
        stats: { skin: s.skin ?? {}, pet: s.pet ?? {}, plugin: s.plugin ?? {}, preset: s.preset ?? {},
          installs: s.installs ?? undefined } as MarketStats,
        picks: ((picks as { items?: EditorPickRecord[] } | null)?.items) ?? [],
      })
      if (downloads && typeof downloads === 'object' && (downloads as Record<string, unknown>).downloads) {
        const list = (downloads as { downloads: Record<string, number> }).downloads
        setNpmDownloads((prev) => ({ ...prev, ...list }))
      } else if (downloads && typeof downloads === 'object') {
        setNpmDownloads((prev) => ({ ...prev, ...(downloads as Record<string, number>) }))
      }
      setFailed(false)
      setLoading(false)
    }).catch(() => {
      if (!alive) return
      setFailed(true)
      setLoading(false)
    })
    return () => { alive = false }
  }, [props.remote, props.npmDownloads, loadAttempt])

  // Host gateway probe: POST install routes + GET installed snapshot. When
  // the loopback gateway answers, asset install buttons become available;
  // otherwise the card degrades to copy-only with the market-site link.
  interface AssetGateway {
    install(kind: Kind, id: string, force: boolean): Promise<{ dest: string }>
    list(): Promise<{ skins: string[]; pets: string[]; presets: string[] }>
  }
  const [liveGateway, setLiveGateway] = useState<AssetGateway | null | undefined>(undefined)
  useEffect(() => {
    let alive = true
    const gatewayClient: AssetGateway = {
      async install(kind, id, force) {
        const res = await fetch('api/market/install-' + kind, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, force }),
        })
        const data = await res.json().catch(() => ({})) as { ok?: boolean; dest?: string; error?: string; message?: string }
        if (!res.ok || data.ok !== true) {
          const errMsg = data.message ?? data.error ?? ('HTTP ' + res.status)
          const err = new Error(errMsg) as Error & { code?: string; dest?: string }
          err.code = data.error ?? 'write'
          err.dest = data.dest
          throw err
        }
        return { dest: data.dest ?? id }
      },
      async list() {
        const raw = await fetchJson('api/market/installed')
        const r = raw as { skins?: string[]; pets?: string[]; presets?: string[] }
        return { skins: r.skins ?? [], pets: r.pets ?? [], presets: r.presets ?? [] }
      },
    }
    // An injected gateway is the writer, but its own list() is still how the
    // card learns what is installed: skipping it left the installed set empty,
    // so the bulk action would plan a full catalog on any host that injects
    // the gateway (tests, and any future native bridge).
    const client: AssetGateway = props.gateway ?? gatewayClient
    void client.list().then((list) => {
      if (!alive) return
      setInstalled(list)
      setLiveGateway(props.gateway ?? gatewayClient)
    }).catch(() => { if (alive && props.gateway === undefined) setLiveGateway(null) })
    return () => { alive = false }
  }, [props.gateway])
  const gateway = props.gateway !== undefined ? props.gateway : (liveGateway ?? null)

  // Plugin-manager face (optional) for the plugins tab.
  const bridge = useSyncExternalStore(subscribePluginManager, getPluginManagerSnapshot)
  const face = props.pluginManager !== undefined ? props.pluginManager : bridge.face
  const faceLoopback = face !== null && face.isLoopback
  // Official surfaces: the in-process manager's remote face (the install writer)
  // and the Plugins page's navigation face (where management stays).
  const nativeFaces = useSyncExternalStore(subscribeNativePluginFaces, getNativePluginFaces)
  const nativeManager = props.nativePluginManager !== undefined ? props.nativePluginManager : nativeFaces.manager
  const pluginNavigation = props.pluginNavigation !== undefined ? props.pluginNavigation : nativeFaces.navigation
  useEffect(() => {
    if (face === null || !face.isLoopback) {
      setPluginList(null)
      return
    }
    let alive = true
    const refresh = (): void => {
      void face.list().then((list) => { if (alive) setPluginList(list) }, () => { /* transient */ })
    }
    refresh()
    const unsubscribe = face.onChange(refresh)
    return () => { alive = false; unsubscribe() }
  }, [face, faceLoopback])

  const votesOf = (kind: Kind, id: string): number => {
    const bucket = data?.stats ?? { skin: {}, pet: {}, plugin: {}, preset: {} }
    return (bucket[kind] as Record<string, number>)[id] ?? 0
  }

  const installsOf = (kind: Kind, id: string): number => {
    const bucket = data?.stats?.installs ?? { skin: {}, pet: {}, plugin: {}, preset: {} }
    return (bucket[kind] as Record<string, number>)[id] ?? 0
  }

  const sorted = (kind: Kind): MarketRecord[] => {
    const items = (data?.items[kind] ?? []).slice()
    items.sort((a, b) => {
      const va = votesOf(kind, a.id)
      const vb = votesOf(kind, b.id)
      if (va !== vb) return vb - va
      return (a.rank ?? 999) - (b.rank ?? 999)
    })
    return items
  }

  // Plugins and presets each carry their own category vocabulary; the filter
  // rows and the labels below are shared, the vocabularies are picked per tab.
  const facetKind: Kind | null = tab === 'plugin' || tab === 'preset' ? tab : null
  const facetItems: MarketRecord[] = (facetKind === null ? [] : data?.items[facetKind] ?? [])
  const facetVocab = facetKind === 'preset'
    ? { labelKey: PRESET_CATEGORY_LABEL_KEY, subIds: PRESET_SUBCATEGORY_IDS }
    : { labelKey: CATEGORY_LABEL_KEY, subIds: SUBCATEGORY_IDS }
  const facetSubs = cat === 'all' ? [] : subcategoryCounts(facetItems, cat, facetVocab.subIds[cat])
  const categoryLabel = (id: string): string => facetVocab.labelKey[id] ? t(facetVocab.labelKey[id]) : id
  const subcategoryLabel = (id: string): string => SUBCATEGORY_LABEL_KEY[id] ? t(SUBCATEGORY_LABEL_KEY[id]) : id

  const matches = (item: MarketRecord): boolean => {
    if (tab === 'plugin') {
      if (cat !== 'all' && (item.category ?? 'other') !== cat) return false
      if (subcat !== 'all' && item.subcategory !== subcat) return false
    }
    if (!query) return true
    const q = query.toLowerCase()
    const hay = [
      item.name, item.nameEn, item.displayName, item.author,
      item.description, item.descriptionEn,
      item.category ? categoryLabel(item.category) : '',
      item.subcategory ? subcategoryLabel(item.subcategory) : '',
    ]
      .filter(Boolean).join(' ').toLowerCase()
    return hay.includes(q)
  }

  const callout = (id: string, text: string): void => {
    setCallouts((prev) => ({ ...prev, [id]: text }))
    window.setTimeout(() => {
      setCallouts((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    }, 2400)
  }

  const copyCommand = (id: string, command: string): void => {
    const finish = (): void => { setCopiedId(id); window.setTimeout(() => setCopiedId(null), 1200) }
    const fallback = (): boolean => {
      const ta = document.createElement('textarea')
      ta.value = command
      document.body.appendChild(ta)
      ta.select()
      let ok = false
      try {
        ok = document.execCommand('copy')
      } catch {
        ok = false
      }
      ta.remove()
      return ok
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(command).then(finish, () => {
        if (fallback()) finish()
      })
    } else {
      if (fallback()) finish()
    }
  }

  const installAssetKind = async (kind: Kind, id: string, force: boolean): Promise<void> => {
    if (gateway === null) return
    const key = kind + ':' + id
    setInstalling(key)
    try {
      const result = await gateway.install(kind, id, force)
      callout(id, t('installedAt', { path: result.dest }))
      const list = await gateway.list()
      setInstalled(list)
      void reportInstall(kind, id).then((count) => {
        setData((prev) => prev ? {
          ...prev,
          stats: {
            ...prev.stats,
            installs: { ...(prev.stats.installs ?? { skin: {}, pet: {}, plugin: {}, preset: {} }), [kind]: { ...prev.stats.installs?.[kind], [id]: count } },
          },
        } : prev)
      }).catch(() => { /* non-fatal */ })
      if (kind === 'skin') {
        try {
          await fetch('api/skin-center/v2/active', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ active: id }),
          })
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('dsh-skin-applied', { detail: { id } }))
          }
        } catch {}
      }
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'conflict' && !force) {
        setConflict({ kind, id, dest: (err as { dest?: string }).dest ?? id })
      } else if (code === 'blocked') {
        callout(id, t('installBlocked'))
      } else {
        callout(id, t('installFailed', { reason: messageOf(err) }))
      }
    } finally {
      setInstalling(null)
    }
  }

  /**
   * Install every published skin this machine does not have yet, then report
   * the whole run to the market as ONE event.
   *
   * The downloads go through the same loopback gateway one at a time, so each
   * asset keeps its own progress, its own failure and its own integrity
   * write. Only the reporting is aggregated: a bulk install is one user
   * gesture, so it costs one Turnstile challenge and one request rather than
   * one per asset, and the per-asset counters it produces are the same rows a
   * run of single installs would have written.
   */
  /** Published skins this machine does not have yet, in catalog order. */
  const missingInstallCount = (): number => {
    const have = new Set(installed.skins)
    return (data?.items.skin ?? []).filter((item) => !have.has(item.id)).length
  }

  const onInstallAll = async (): Promise<void> => {
    if (gateway === null) return
    setInstallAllArmed(false)
    setInstallAll({ phase: 'checking', done: 0, total: 0, failed: 0, reported: 0, note: '' })
    const published = (data?.items.skin ?? []).map((item) => item.id)
    const have = new Set(installed.skins)
    const missing = published.filter((id) => !have.has(id))
    if (missing.length === 0) {
      setInstallAll({ phase: 'idle', done: 0, total: 0, failed: 0, reported: 0, note: t('installAllNone', {}) })
      return
    }
    if (!installAllArmed) {
      setInstallAll({ phase: 'idle', done: 0, total: 0, failed: 0, reported: 0, note: '' })
      setInstallAllArmed(true)
      return
    }
    let done = 0
    let failed = 0
    const landed: string[] = []
    for (const id of missing) {
      setInstallAll({ phase: 'running', done, total: missing.length, failed, reported: 0, note: '' })
      try {
        await gateway.install('skin', id, false)
        landed.push(id)
      } catch {
        failed++
      }
      done++
    }
    try {
      setInstalled(await gateway.list())
    } catch { /* the per-asset callouts already carry the outcome */ }
    // One aggregated report for the whole run.
    let reported = 0
    if (landed.length > 0) {
      try {
        const counts = await reportInstallBatch('skin', landed)
        reported = Object.keys(counts).length
        setData((prev) => prev ? {
          ...prev,
          stats: {
            ...prev.stats,
            installs: {
              ...(prev.stats.installs ?? { skin: {}, pet: {}, plugin: {}, preset: {} }),
              skin: { ...prev.stats.installs?.skin, ...counts },
            },
          },
        } : prev)
      } catch { /* reporting is non-fatal: the install itself succeeded */ }
    }
    setInstallAll({
      phase: 'idle',
      done,
      total: missing.length,
      failed,
      reported,
      note: failed === 0 ? t('installAllDone', { count: done }) : t('installAllFailed', { count: failed }),
    })
  }

  const onInstallAsset = (kind: Kind, id: string): void => {
    if (gateway === null || installing !== null) return
    void installAssetKind(kind, id, false)
  }

  const onInstallPlugin = (item: MarketRecord): void => {
    if (face === null || !face.isLoopback || installing !== null) return
    const id = item.id
    const spec = installSpec(item)
    if (!isInstallSpecValid(spec)) {
      setPluginErrors((prev) => ({ ...prev, [id]: t('installFailed', { reason: t('installSpecInvalid') }) }))
      return
    }
    setInstalling('plugin:' + id)
    // The official in-process manager is the native writer whenever the host
    // publishes its remote face: the same call the official Plugins page makes,
    // and the only writer on the packaged Desktop client, where the CLI refuses
    // the application-owned profile. The family face stays the fallback for
    // hosts that publish no remote.
    const manager = nativeManager
    const requestId = window.crypto.randomUUID ? window.crypto.randomUUID() : 'market-' + id + '-' + Date.now().toString(36)
    const install = manager != null
      ? installViaOfficialManager(manager, spec, requestId)
      : face.install(spec)
    install.then(() => face.list()).then((list) => {
      setPluginList(list)
      callout(id, t('installed', {}))
      void reportInstall('plugin', id).then((count) => {
        setData((prev) => prev ? {
          ...prev,
          stats: {
            ...prev.stats,
            installs: { ...(prev.stats.installs ?? { skin: {}, pet: {}, plugin: {}, preset: {} }), plugin: { ...prev.stats.installs?.plugin, [id]: count } },
          },
        } : prev)
      }).catch(() => { /* non-fatal */ })
    }).catch((reason: unknown) => {
      setPluginErrors((prev) => ({ ...prev, [id]: t('installFailed', { reason: messageOf(reason) }) }))
    }).finally(() => setInstalling(null))
  }

  // Hand an installed plugin over to the official Plugins page instead of
  // re-implementing management here: that page owns enablement, uninstall and
  // the install diagnostics stream.
  const onManagePlugin = (item: MarketRecord): void => {
    if (pluginNavigation == null) return
    pluginNavigation.openBundle(managePackageName(item, pluginList ?? []))
  }

  const onLike = async (kind: Kind, id: string): Promise<void> => {
    const key = kind + ':' + id
    const seq = (likeSeq.current.get(key) ?? 0) + 1
    likeSeq.current.set(key, seq)
    const current = votesOf(kind, id)
    setData((prev) => prev ? {
      ...prev,
      stats: { ...prev.stats, [kind]: { ...prev.stats[kind], [id]: current + 1 } },
    } : prev)
    try {
      const token = await (props.turnstileToken ?? marketTurnstileToken)()
      const res = await fetch(MARKET_ORIGIN + '/api/like', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, asset_id: id, device_fp: deviceFp(), turnstile_token: token }),
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const out = (await res.json()) as { votes?: number }
      if (likeSeq.current.get(key) !== seq) return
      setData((prev) => prev ? {
        ...prev,
        stats: { ...prev.stats, [kind]: { ...prev.stats[kind], [id]: out.votes ?? current + 1 } },
      } : prev)
    } catch {
      if (likeSeq.current.get(key) !== seq) return
      setData((prev) => prev ? {
        ...prev,
        stats: { ...prev.stats, [kind]: { ...prev.stats[kind], [id]: current } },
      } : prev)
      setCallouts((prev) => ({ ...prev, [id]: t('likeFailed', {}) }))
    }
  }

  const origin = props.marketOrigin ?? MARKET_ORIGIN
  const reportInstall = props.reportInstall ?? (async (kind: Kind, id: string): Promise<number> => {
    const token = await (props.turnstileToken ?? (() => marketTurnstileToken(TURNSTILE_ACTION_INSTALL)))()
    const installId = window.crypto.randomUUID ? window.crypto.randomUUID() : 'ins-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
    const res = await fetch(origin + '/api/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, asset_id: id, device_fp: deviceFp(), install_id: installId, turnstile_token: token }),
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const out = (await res.json()) as { installs?: number }
    return out.installs ?? 0
  })

  /**
   * Report a whole bulk install as ONE request.
   *
   * A bulk install is one user gesture, so it must not spend one Turnstile
   * challenge and one round trip per asset. The edge endpoint writes exactly
   * the same per-asset rows and per-asset counts a run of single installs
   * would - it only folds them into one D1 batch - so the public counters are
   * indistinguishable from installing one at a time.
   */
  const reportInstallBatch = props.reportInstallBatch ?? (async (kind: Kind, ids: string[]): Promise<Record<string, number>> => {
    if (ids.length === 0) return {}
    const token = await (props.turnstileToken ?? (() => marketTurnstileToken(TURNSTILE_ACTION_INSTALL)))()
    const installId = window.crypto.randomUUID ? window.crypto.randomUUID() : 'ins-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
    const res = await fetch(origin + '/api/install-batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, asset_ids: ids, device_fp: deviceFp(), install_id: installId, turnstile_token: token }),
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const out = (await res.json()) as { installs?: Record<string, number> }
    return out.installs ?? {}
  })

  const chipClass = (isOn: boolean, isSub: boolean): string => {
    const cls = [css.filterChip]
    if (isSub) cls.push(css.filterChipSub)
    if (isOn) cls.push(css.filterChipOn)
    return cls.join(' ')
  }
  /**
   * Resolve the fixed 编辑推荐 references against the loaded catalogs,
   * preserving the editorial order and dropping any reference this
   * deployment cannot resolve.
   */
  const pickEntries = (): { kind: PickKind; item: MarketRecord }[] => {
    const out: { kind: PickKind; item: MarketRecord }[] = []
    const seen = new Set<string>()
    for (const pick of data?.picks ?? []) {
      const kind = pick.kind
      if (kind !== 'skin' && kind !== 'pet' && kind !== 'plugin') continue
      const id = pick.id
      if (!id || seen.has(kind + ':' + id)) continue
      const item = (data?.items[kind] ?? []).find((candidate) => candidate.id === id)
      if (!item) continue
      seen.add(kind + ':' + id)
      out.push({ kind, item })
    }
    return out
  }
  const picks = pickEntries()
  const entries: { kind: Kind; item: MarketRecord }[] = tab === 'picks'
    ? picks
    : sorted(tab).filter(matches).map((item) => ({ kind: tab, item }))
  const total = tab === 'picks' ? picks.length : (data?.items[tab] ?? []).length

  return (
    <PluginSettingsCard
      t={t}
      titleKey="settings.title"
      descriptionKey="settings.description"
      descriptionNode={(
        <>
          {t('settings.descriptionPrefix')}
          <a
            className={css.previewLink}
            href={MARKET_ORIGIN}
            target="_blank"
            rel="noreferrer"
            onClick={event => { event.preventDefault(); props.openExternal(MARKET_ORIGIN) }}
          >
            {t('badge.market')}
          </a>
          {t('settings.descriptionSuffix')}
        </>
      )}
      titleId="settings-market-title"
      headerAction={state.exposed
        ? (
          <ToggleSwitch
            labelledBy="settings-market-title"
            checked={cardVisible}
            disabled={disabled}
            onChange={(next) => { props.edit('enabled', String(next)) }}
          />
        )
        : undefined}
      headerOnly={!cardVisible && !state.failed}
      state={state}
      alwaysOpen
      renderChildrenWhenNotExposed
      hideNotExposedNotice
      onSave={props.save}
      onDiscard={props.discard}
    >
      {cardVisible ? (
        <div className={css.market}>
          <SegmentGroup className={css.tabs} role="tablist" aria-label={t('settings.title')}>
            {TAB_ORDER.map((entry) => (
              <button
                key={entry}
                type="button"
                role="tab"
                aria-selected={tab === entry}
                className={`${cardCss.segment} ${css.tab}`}
                data-active={tab === entry ? '' : undefined}
                onClick={() => { setTab(entry); setCat('all'); setSubcat('all') }}
              >
                {t(TAB_LABEL[entry])}
                <span className={css.tabCount}>{entry === 'picks' ? picks.length : (data?.items[entry] ?? []).length}</span>
              </button>
            ))}
          </SegmentGroup>
          <div className={css.toolbar}>
            {tab === 'preset' || tab === 'picks' ? null : (
              <input
                className={css.search}
                type="search"
                aria-label={t('search.label')}
                placeholder={t('search.label')}
                value={query}
                onChange={(event) => { setQuery(event.target.value) }}
              />
            )}
            {tab === 'skin' ? (
              <div className={css.bulkRow}>
                <button
                  type="button"
                  className={installAllArmed ? css.bulkArmed : css.bulkButton}
                  disabled={gateway === null || installing !== null || (installAll !== null && installAll.phase === 'running')}
                  onClick={() => { void onInstallAll() }}
                >
                  {installAll?.phase === 'checking'
                    ? t('installAllChecking', {})
                    : installAll?.phase === 'running'
                    ? t('installAllRunning', { done: installAll.done, total: installAll.total })
                    : installAllArmed
                    ? t('installAllConfirm', { count: missingInstallCount() })
                    : t('installAll', {})}
                </button>
                {installAllArmed ? (
                  <button
                    type="button"
                    className={css.bulkCancel}
                    onClick={() => { setInstallAllArmed(false) }}
                  >
                    {t('cancel', {})}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {installAll !== null && installAll.note !== '' ? (
            <p className={installAll.failed > 0 ? css.bulkNoteWarn : css.bulkNote}>
              {installAll.note}
              {installAll.reported > 0 ? ' · ' + t('installAllSummary', { count: installAll.reported }) : ''}
            </p>
          ) : null}
          {facetKind !== null ? (
            <div className={css.filterRows}>
              <div className={css.filterRow} role="group" aria-label={t('filter.category')}>
                <button type="button" className={chipClass(cat === 'all', false)} onClick={() => { setCat('all'); setSubcat('all') }}>
                  {t('filter.all')} <span className={css.filterCount}>{facetItems.length}</span>
                </button>
                {categoryCounts(facetItems).map(({ id, count }) => (
                  <button key={id} type="button" className={chipClass(cat === id, false)} onClick={() => { setCat(id); setSubcat('all') }}>
                    {categoryLabel(id)} <span className={css.filterCount}>{count}</span>
                  </button>
                ))}
              </div>
              {cat !== 'all' && facetSubs.length > 0 ? (
                <div className={css.filterRow} role="group" aria-label={t('filter.subcategory')}>
                  <button type="button" className={chipClass(subcat === 'all', true)} onClick={() => { setSubcat('all') }}>
                    {t('filter.all')} <span className={css.filterCount}>{facetSubs.reduce((sum, entry) => sum + entry.count, 0)}</span>
                  </button>
                  {facetSubs.map(({ id, count }) => (
                    <button key={id} type="button" className={chipClass(subcat === id, true)} onClick={() => { setSubcat(id) }}>
                      {subcategoryLabel(id)} <span className={css.filterCount}>{count}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {tab === 'preset' ? (
            renderSlot('dsh-workshop.panel', {
              items: bySubcategory(byCategory(data?.items.preset ?? [], cat), subcat),
              catalogState: failed ? 'error' : loading ? 'loading' : 'ready',
              gateway: gateway !== null,
              installs: data?.stats.installs?.preset ?? {},
              install: gateway === null ? undefined : (id: string, force: boolean) => gateway.install('preset', id, force),
              reportInstall: (id: string) => reportInstall('preset', id),
            }, {
              entryKey: 'preset',
              fallback: <p className={css.empty} role="status">{t('presetPanel.missing')}</p>,
            })
          ) : failed ? (
            <p className={css.empty} role="status">
              {t('empty')}
              <Button className={css.retry} onClick={() => { setLoadAttempt((value) => value + 1) }}>{t('retry')}</Button>
            </p>
          ) : loading ? (
            <p className={css.empty} role="status">{t('loading')}</p>
          ) : entries.length === 0 ? (
            <p className={css.empty} role="status">
              {tab === 'picks' ? t('picks.empty') : total === 0 ? t('empty') : t('noMatch')}
            </p>
          ) : (
            <ul className={css.grid}>
              {entries.map(({ kind, item }) => {
                const name = item.name ?? item.displayName ?? item.id
                const id = item.id
                const installedHere = kind === 'skin' ? installed.skins.includes(id)
                  : kind === 'pet' ? installed.pets.includes(id)
                  : entryInstalled(item, pluginList ?? []) !== null
                const isInstalling = installing === kind + ':' + id || installing === 'plugin:' + id
                const command = kind === 'plugin' ? installCommand(item) : ''
                const thumb = kind === 'skin' ? item.preview?.light
                  : kind === 'pet' ? (item.previews?.[0] ?? item.spritesheet)
                  : ''
                return (
                  <li key={kind + ':' + id} className={css.card}>
                    {/* Community plugins carry no artwork; only skins and pets render a thumbnail. */}
                    {thumb ? <img className={css.thumb} src={MARKET_ORIGIN + '/' + thumb} alt="" loading="lazy" /> : null}
                    <span className={css.cardBody}>
                      {item.repo ? (
                        <a
                          className={css.cardName}
                          href={item.repo}
                          target="_blank"
                          rel="noreferrer"
                          title={name}
                          onClick={event => { event.preventDefault(); props.openExternal(item.repo ?? MARKET_ORIGIN) }}
                        >
                          {name}
                          {item.version ? <span className={css.cardVersion}>v{item.version}</span> : null}
                        </a>
                      ) : (
                        <span className={css.cardName} title={name}>
                          {name}
                          {item.version ? <span className={css.cardVersion}>v{item.version}</span> : null}
                        </span>
                      )}
                      <span className={css.cardMeta}>
                        {item.author ?? ''}
                        {item.category ? <span className={css.badge}>{categoryLabel(item.category)}</span> : null}
                        {item.subcategory ? <span className={css.badge}>{subcategoryLabel(item.subcategory)}</span> : null}
                        {installedHere ? <span className={css.badge + ' ' + css.badgeInstalled}>{t('installed')}</span> : null}
                      </span>
                      {item.description || item.descriptionEn ? (
                        <span className={css.cardDesc}>{(item.description ?? item.descriptionEn ?? '').slice(0, 140)}</span>
                      ) : null}
                      <span className={css.metrics}>
                        {installsOf(kind, id) > 0 ? <span>{t('installs', { count: formatCount(installsOf(kind, id)) })}</span> : null}
                        {item.npm && npmDownloads[item.npm] !== undefined ? <span>{t('npmDownloads', { count: formatCount(npmDownloads[item.npm] ?? 0) })}</span> : null}
                      </span>
                      <span className={css.cardFooter}>
                        <span className={css.actionRow}>
                          <button type="button" className={css.like} onClick={() => { void onLike(kind, id) }}>
                            {t('like')} {votesOf(kind, id)}
                          </button>
                          <button
                            type="button"
                            className={css.previewLink}
                            onClick={() => {
                              props.openExternal(
                                kind === 'skin'
                                  ? MARKET_ORIGIN + '/preview.html?skin=' + encodeURIComponent(id) + '&theme=light&chrome=0'
                                  : MARKET_ORIGIN + '/',
                              )
                            }}
                          >
                            {t('preview')}
                          </button>
                          {(kind === 'plugin' || kind === 'skin') && item.repo ? (
                            <a
                              className={css.previewLink}
                              href={item.repo}
                              target="_blank"
                              rel="noreferrer"
                              onClick={event => { event.preventDefault(); props.openExternal(item.repo ?? MARKET_ORIGIN) }}
                            >
                              {t('repository')}
                            </a>
                          ) : null}
                        </span>
                        {kind === 'plugin' || gateway !== null ? (
                          <span className={css.actionRowPrimary}>
                            {kind === 'plugin' ? (
                              <button
                                type="button"
                                className={css.install}
                                title={command}
                                onClick={() => { copyCommand(id, command) }}
                              >
                                {copiedId === id ? t('copied') : t('copyCommand')}
                              </button>
                            ) : null}
                            {kind === 'plugin' && faceLoopback && !installedHere ? (
                              <button
                                type="button"
                                className={css.install + ' ' + css.installPrimary}
                                disabled={installing !== null}
                                onClick={() => { onInstallPlugin(item) }}
                              >
                                {isInstalling ? t('installing') : t('installNow')}
                              </button>
                            ) : null}
                            {kind === 'plugin' && installedHere && pluginNavigation != null ? (
                              <button
                                type="button"
                                className={css.install}
                                onClick={() => { onManagePlugin(item) }}
                              >
                                {t('manageInPluginPage')}
                              </button>
                            ) : null}
                            {(kind === 'skin' || kind === 'pet') && gateway !== null ? (
                              <button
                                type="button"
                                className={css.install + ' ' + css.installPrimary}
                                disabled={installing !== null || installedHere}
                                onClick={() => { onInstallAsset(kind, id) }}
                              >
                                {isInstalling ? t('installing') : installedHere ? t('installed') : t('installNow')}
                              </button>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                      {pluginErrors[id] ? <span className={css.error}>{pluginErrors[id]}</span> : null}
                      {callouts[id] ? <span className={css.callout}>{callouts[id]}</span> : null}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
          {gateway === null ? <p className={css.remoteNote}>{t('remote.note')}</p> : null}
        </div>
      ) : null}
      <Modal
        title={conflict ? t('conflict.title') : ''}
        open={conflict !== null}
        onClose={() => { setConflict(null) }}
        closeLabel={t('cancel')}
      >
        <div>
          <p>{t('conflict.text', { dest: conflict?.dest ?? '' })}</p>
          <div className={css.modalActions}>
            <Button onClick={() => {
              const target = conflict
              setConflict(null)
              if (target) void installAssetKind(target.kind, target.id, true)
            }}>{t('replace')}</Button>
            <Button onClick={() => { setConflict(null) }}>{t('cancel')}</Button>
          </div>
        </div>
      </Modal>
    </PluginSettingsCard>
  )
}

/** The section wrapper the slot renderer mounts. */
export type MarketSectionProps = ComponentProps<typeof MarketCard>
export function MarketSection(props: ComponentProps<typeof MarketCard>): ReactNode {
  return <div data-dsh-plugin="dsh-web-ui-market" data-dsh-part="panel"><MarketCard {...props} /></div>
}
