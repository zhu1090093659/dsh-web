
/** Bridge route prefix (same-origin, loopback-only). */
export const WEB_UI_SETTINGS_BRIDGE_PREFIX = '/api/dsh-web-ui-settings'

export interface BridgeSettingsOp {
  op: 'set' | 'unset'
  path: string[]
  value?: unknown
}

export interface BridgeNamespaceView {
  ns: string
  /**
   * Profile entry id that owns this namespace on the new settings surface,
   * when the Host resolved one. The settings namespace IS the entry id there,
   * so a client holding this id reads and writes the entry natively through
   * ctx.configForms instead of the bridge; absent when the namespace was
   * served without a profile-entry identity (the pre-0.1.7 layout).
   */
  entryId?: string
  schema: unknown
  value: unknown
  base?: unknown
  user?: unknown
  /** Schema-declared secret positions (present under redaction). */
  secrets?: { path: string[]; set: boolean }[]
  revision: number
}

export interface BridgeDescribeValue {
  namespaces: BridgeNamespaceView[]
  writable: boolean
}

export type BridgeDescribeResult =
  | { ok: true; value: BridgeDescribeValue }
  | { ok: false; code: string; message: string }

export interface BridgeMutateRequest {
  ns: string
  ops: BridgeSettingsOp[]
  expectedRevision?: number
}

export type BridgeMutateResult =
  | { ok: true; value: BridgeNamespaceView }
  | { ok: false; code: string; message: string }
