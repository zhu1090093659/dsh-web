import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import {
  DSH_SSH_API_VERSION,
  DSH_SSH_SERVICE,
  resolveDshSshService,
  type DshSshChannel,
  type DshSshChannelOptions,
  type DshSshService,
} from '../src/core/contract.ts'

type Equals<A, B> = (<T>() => T extends A ? true : false) extends (<T>() => T extends B ? true : false) ? true : false

type ExpectedServiceKeys = 'apiVersion' | 'hosts' | 'exec' | 'openChannel' | 'upload' | 'download'
type ExpectedChannelKeys = 'write' | 'end' | 'close' | 'closed' | 'onData' | 'onStderr' | 'onError' | 'onClose'
type ExpectedListener = (listener: (chunk: Buffer) => void) => void | (() => void)

const _serviceKeys: Equals<keyof DshSshService, ExpectedServiceKeys> = true
const _channelKeys: Equals<keyof DshSshChannel, ExpectedChannelKeys> = true
const _onDataType: Equals<DshSshChannel['onData'], ExpectedListener> = true
const _onStderrType: Equals<DshSshChannel['onStderr'], ExpectedListener> = true
const _onErrorType: Equals<DshSshChannel['onError'], (listener: (error: Error) => void) => void | (() => void)> = true
const _onCloseType: Equals<DshSshChannel['onClose'], (listener: (code: number | null) => void) => void | (() => void)> = true
const _openChannelType: Equals<
  NonNullable<DshSshService['openChannel']>,
  (alias: string, command: string, options?: DshSshChannelOptions) => Promise<DshSshChannel>
> = true
const _channelOptions: Equals<DshSshChannelOptions, { signal?: AbortSignal }> = true
const _closedReadonly: Equals<Pick<DshSshChannel, 'closed'>, { readonly closed: boolean }> = true

interface MemberDescriptor {
  name: string
  kind: string
  readonly: boolean
  optional: boolean
  detail: unknown
}

const printer = ts.createPrinter({ removeComments: true })

function printType(node: ts.TypeNode, sf: ts.SourceFile): string {
  return printer.printNode(ts.EmitHint.Unspecified, node, sf).replace(/\s+/g, ' ').trim()
}

function describeMember(member: ts.TypeElement, sf: ts.SourceFile): MemberDescriptor {
  const name = member.name !== undefined && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
    ? member.name.text
    : member.getText(sf)
  const readonly = (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Readonly) !== 0
  const optional = member.questionToken !== undefined
  if (ts.isMethodSignature(member)) {
    return {
      name,
      kind: 'method',
      readonly,
      optional,
      detail: {
        parameters: member.parameters.map(p => ({
          name: p.name.getText(sf),
          optional: p.questionToken !== undefined,
          type: p.type === undefined ? '' : printType(p.type, sf),
        })),
        returnType: member.type === undefined ? '' : printType(member.type, sf),
      },
    }
  }
  if (ts.isPropertySignature(member)) {
    const detail = member.type !== undefined && ts.isTypeLiteralNode(member.type)
      ? { members: Array.from(member.type.members).map(m => describeMember(m, sf)) }
      : { type: member.type === undefined ? '' : printType(member.type, sf) }
    return { name, kind: 'property', readonly, optional, detail }
  }
  return { name, kind: 'other', readonly, optional, detail: member.getText(sf) }
}

function findInterfaceMembers(sf: ts.SourceFile, name: string): MemberDescriptor[] {
  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === name) {
      return Array.from(stmt.members).map(m => describeMember(m, sf))
    }
  }
  throw new Error('interface not found: ' + name)
}

function findTypeAliasText(sf: ts.SourceFile, name: string): string {
  for (const stmt of sf.statements) {
    if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === name) return printType(stmt.type, sf)
  }
  throw new Error('type alias not found: ' + name)
}

function withoutOptional(members: MemberDescriptor[]) {
  return members.map(m => ({ name: m.name, kind: m.kind, readonly: m.readonly, detail: m.detail }))
}

const here = dirname(fileURLToPath(import.meta.url))
const serviceSource = readFileSync(resolve(here, '../../dsh-ssh/src/service.ts'), 'utf8')
const contractSource = readFileSync(resolve(here, '../src/core/contract.ts'), 'utf8')

describe('dshSsh contract surface parity', () => {
  it('operator comparing service.ts and contract.ts types and AST members gets identical channel and service shapes', () => {
    // Given the ASTs of the canonical service.ts and the restated contract.ts read as plain text
    const serviceAst = ts.createSourceFile('service.ts', serviceSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
    const contractAst = ts.createSourceFile('contract.ts', contractSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
    const expectedChannelNames = ['write', 'end', 'close', 'closed', 'onData', 'onStderr', 'onError', 'onClose']
    const expectedServiceNames = ['apiVersion', 'hosts', 'exec', 'openChannel', 'upload', 'download']

    // When extracting member names, parameter types and return type nodes from both files
    const serviceChannel = findInterfaceMembers(serviceAst, 'DshSshChannel')
    const contractChannel = findInterfaceMembers(contractAst, 'DshSshChannel')
    const serviceFace = findInterfaceMembers(serviceAst, 'DshSshService')
    const contractFace = findInterfaceMembers(contractAst, 'DshSshService')

    // Then DshSshChannel matches all 8 members verbatim, service members match structurally, and openChannel stays optional for legacy fakes
    expect([_serviceKeys, _channelKeys, _onDataType, _onStderrType, _onErrorType, _onCloseType, _openChannelType, _channelOptions, _closedReadonly].every(v => v === true)).toBe(true)
    expect(contractChannel.map(m => m.name)).toEqual(expectedChannelNames)
    expect(isDeepStrictEqual(contractChannel, serviceChannel)).toBe(true)
    expect(contractFace.map(m => m.name)).toEqual(expectedServiceNames)
    expect(withoutOptional(contractFace)).toEqual(withoutOptional(serviceFace))
    expect(contractFace.filter(m => m.optional).map(m => m.name)).toEqual(['openChannel'])
    expect(serviceFace.every(m => !m.optional)).toBe(true)

    for (const typeName of ['DshSshHost', 'DshSshExecOptions', 'DshSshExecResult', 'DshSshChannelOptions', 'DshSshUploadResult', 'DshSshDownloadResult']) {
      expect(findInterfaceMembers(contractAst, typeName)).toEqual(findInterfaceMembers(serviceAst, typeName))
    }
    expect(findTypeAliasText(contractAst, 'DshSshAuthKind')).toBe(findTypeAliasText(serviceAst, 'DshSshAuthKind'))
  })

  it('operator mutating any descriptor name, type detail or readonly flag gets caught by the differential comparator', () => {
    // Given the exact channel member descriptors extracted from contract.ts
    const contractAst = ts.createSourceFile('contract.ts', contractSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
    const baseline = findInterfaceMembers(contractAst, 'DshSshChannel')

    // When seeded random mutations alter one member field per sample
    const report = forAll(
      arb.record({ index: arb.integer(0, 7), mutation: arb.integer(0, 2) }),
      ({ index, mutation }) => {
        const copy: MemberDescriptor[] = baseline.map(m => ({ ...m }))
        const target = copy[index]!
        if (mutation === 0) target.name = target.name + 'Extra'
        if (mutation === 1) target.detail = { returnType: 'void' }
        if (mutation === 2) target.readonly = !target.readonly
        expect(isDeepStrictEqual(copy, baseline)).toBe(false)
      },
      { seed: 0x5c47ac, runs: 300 },
    )

    // Then every mutation is detected and the unmutated baseline stays self-equal
    expect(report.passed).toBe(300)
    expect(isDeepStrictEqual(baseline, findInterfaceMembers(contractAst, 'DshSshChannel'))).toBe(true)
  })

  it('operator building a runtime service and channel value sees openChannel and all channel members present and callable', async () => {
    // Given an in-memory DshSshChannel and DshSshService implementing the full contract.ts surface
    const listeners = new Set<(chunk: Buffer) => void>()
    let isClosed = false
    const channel: DshSshChannel = {
      write: () => true,
      end: () => undefined,
      close: () => { isClosed = true },
      get closed() { return isClosed },
      onData: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      onStderr: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      onError: () => () => undefined,
      onClose: () => undefined,
    }
    const face: DshSshService = {
      apiVersion: DSH_SSH_API_VERSION,
      hosts: { list: () => [], find: () => undefined },
      exec: async () => ({ success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }),
      openChannel: async () => channel,
      upload: async () => ({ bytes: 0, files: 0 }),
      download: async () => ({ bytes: 0 }),
    }

    // When inspecting runtime keys and invoking openChannel and a listener disposer
    const opened = await face.openChannel?.('build-box', 'node worker', {})
    const off = opened?.onData(() => undefined)
    opened?.close()

    // Then the six service keys and eight channel keys exist and disposer and closed state behave per contract
    expect(Object.keys(face).sort()).toEqual(['apiVersion', 'download', 'exec', 'hosts', 'openChannel', 'upload'])
    expect(Object.keys(channel).sort()).toEqual(['close', 'closed', 'end', 'onClose', 'onData', 'onError', 'onStderr', 'write'])
    expect(opened === channel).toBe(true)
    expect(typeof off).toBe('function')
    if (typeof off === 'function') off()
    expect(listeners.size).toBe(0)
    expect(channel.closed).toBe(true)
  })

  it('operator resolving dshSsh without optional openChannel keeps core resolution working per apiVersion rules', () => {
    // Given service faces with or without openChannel and core methods across matching and mismatching apiVersion values
    // When each generated face is resolved through resolveDshSshService
    const report = forAll(
      arb.record({
        version: arb.oneOf(arb.constantFrom(undefined, DSH_SSH_API_VERSION), arb.integer(2, 5)),
        withOpenChannel: arb.boolean(),
        withCore: arb.boolean(),
      }),
      ({ version, withOpenChannel, withCore }) => {
        const face: Record<string, unknown> = { apiVersion: version }
        if (withCore) {
          face.hosts = { list: () => [], find: () => undefined }
          face.exec = async () => ({})
          face.upload = async () => ({})
          face.download = async () => ({})
        }
        if (withOpenChannel) face.openChannel = async () => ({})
        const resolved = resolveDshSshService({ get: name => (name === DSH_SSH_SERVICE ? face : undefined) })
        if (version === undefined || version === DSH_SSH_API_VERSION) {
          expect(resolved as unknown).toBe(face)
          expect(resolved?.openChannel === undefined).toBe(!withOpenChannel)
          expect(typeof resolved?.exec).toBe(withCore ? 'function' : 'undefined')
        } else {
          expect(resolved).toBe(undefined)
        }
      },
      { seed: 0x73a55, runs: 300 },
    )

    // Then older services lacking openChannel still resolve and wrong apiVersion or throwing lookup is refused
    expect(report.passed).toBe(300)
    expect(resolveDshSshService({ get: () => { throw new Error('scope disposed') } })).toBe(undefined)
    expect(resolveDshSshService({ get: () => undefined })).toBe(undefined)
  })
})
