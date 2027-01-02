/**
 * The host's outer Job allows breakaway, which MSYS2 uses for every native child it starts.
 * A nested Job without BREAKAWAY_OK blocks that escape, so the managed range still owns the whole tree.
 */

import { createRequire } from 'node:module'
import type koffi from 'koffi'

type Koffi = typeof koffi

type PointerType = ReturnType<Koffi['pointer']>

type NativeHandle = bigint | null | undefined

/** A Windows Job owned by one bash process; closing it terminates every assigned member. */
export interface ManagedJob {
  assign(pid: number): void
  close(): void
}

export type ManagedJobFactory = () => ManagedJob

/** The Win32 calls the nested Job lifecycle needs, injected so the containment contract is testable off Windows. */
export interface Win32JobBindings {
  createJobObjectW(attributes: null, name: null): NativeHandle
  setInformationJobObject(job: NativeHandle, informationClass: number, information: Buffer, length: number): number
  assignProcessToJobObject(job: NativeHandle, process: NativeHandle): number
  openProcess(access: number, inherit: number, pid: number): NativeHandle
  closeHandle(handle: NativeHandle): number
  getLastError(): number
}

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000

// Deliberately omits JOB_OBJECT_LIMIT_BREAKAWAY_OK: that is the whole containment guarantee.
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9

const JOBOBJECT_EXTENDED_LIMIT_SIZE = 144

const JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET = 16

const PROCESS_SET_QUOTA = 0x0100

const PROCESS_TERMINATE = 0x0001

function isNullHandle(handle: NativeHandle): boolean {
  return handle === null || handle === undefined || handle === 0n
}

function win32Error(operation: string, code: number): Error {
  return new Error(operation + ' failed with Win32 error ' + code.toString())
}

/** Build a strict inner Job. Closing the handle kills every member, including processes the outer Job cannot see. */
export function createStrictJobFromBindings(bindings: Win32JobBindings): ManagedJob {
  const handle = bindings.createJobObjectW(null, null)
  if (isNullHandle(handle)) throw win32Error('CreateJobObjectW', bindings.getLastError())
  const information = Buffer.alloc(JOBOBJECT_EXTENDED_LIMIT_SIZE)
  information.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET)
  if (bindings.setInformationJobObject(
    handle,
    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
    information,
    information.length,
  ) === 0) {
    const code = bindings.getLastError()
    bindings.closeHandle(handle)
    throw win32Error('SetInformationJobObject', code)
  }
  let closed = false
  return {
    assign(pid: number): void {
      if (closed) throw new Error('the win_bash Job Object is already closed')
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new Error('win_bash received an invalid Windows process id: ' + String(pid))
      }
      const process = bindings.openProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid)
      if (isNullHandle(process)) throw win32Error('OpenProcess', bindings.getLastError())
      try {
        if (bindings.assignProcessToJobObject(handle, process) === 0) {
          throw win32Error('AssignProcessToJobObject', bindings.getLastError())
        }
      } finally {
        bindings.closeHandle(process)
      }
    },
    close(): void {
      if (closed) return
      closed = true
      bindings.closeHandle(handle)
    },
  }
}

let cached: Win32JobBindings | undefined

function bind(
  library: ReturnType<Koffi['load']>,
  name: string,
  result: PointerType | string,
  args: Array<PointerType | string>,
): unknown {
  return library.func('__stdcall', name, result, args)
}

/** Koffi is loaded only when the first Windows shell starts, never while the module is imported. */
export function loadWin32JobBindings(): Win32JobBindings {
  if (cached !== undefined) return cached
  const require = createRequire(import.meta.url)
  const api = require('koffi') as Koffi
  const kernel32 = api.load('kernel32.dll')
  const voidPointer = api.pointer('void')
  cached = {
    createJobObjectW: bind(kernel32, 'CreateJobObjectW', voidPointer, [voidPointer, 'str16']) as Win32JobBindings['createJobObjectW'],
    setInformationJobObject: bind(kernel32, 'SetInformationJobObject', 'int', [voidPointer, 'int', voidPointer, 'uint32']) as Win32JobBindings['setInformationJobObject'],
    assignProcessToJobObject: bind(kernel32, 'AssignProcessToJobObject', 'int', [voidPointer, voidPointer]) as Win32JobBindings['assignProcessToJobObject'],
    openProcess: bind(kernel32, 'OpenProcess', voidPointer, ['uint32', 'int', 'uint32']) as Win32JobBindings['openProcess'],
    closeHandle: bind(kernel32, 'CloseHandle', 'int', [voidPointer]) as Win32JobBindings['closeHandle'],
    getLastError: bind(kernel32, 'GetLastError', 'uint32', []) as Win32JobBindings['getLastError'],
  }
  return cached
}

export function createStrictJob(): ManagedJob {
  return createStrictJobFromBindings(loadWin32JobBindings())
}
