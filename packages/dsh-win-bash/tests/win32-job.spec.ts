import { describe, expect, it } from 'vitest'
import { parseHandshakeOutput } from '../src/handshake.ts'
import { createStrictJobFromBindings, type Win32JobBindings } from '../src/win32-job.ts'

interface RecorderOptions {
  readonly create?: () => bigint | null
  readonly setInformation?: () => number
  readonly open?: () => bigint | null
  readonly assign?: () => number
  readonly getLastError?: () => number
}

function recorder(options: RecorderOptions = {}) {
  const setInformation: { job: bigint; infoClass: number; length: number; flags: number }[] = []
  const opened: { access: number; inherit: number; pid: number }[] = []
  const assigned: { job: bigint; process: bigint }[] = []
  const closed: bigint[] = []
  const bindings: Win32JobBindings = {
    createJobObjectW: () => (options.create === undefined ? 11n : options.create()),
    setInformationJobObject: (job, infoClass, information, length) => {
      setInformation.push({ job: job as bigint, infoClass, length, flags: information.readUInt32LE(16) })
      return options.setInformation === undefined ? 1 : options.setInformation()
    },
    assignProcessToJobObject: (job, process) => {
      assigned.push({ job: job as bigint, process: process as bigint })
      return options.assign === undefined ? 1 : options.assign()
    },
    openProcess: (access, inherit, pid) => {
      opened.push({ access, inherit, pid })
      return options.open === undefined ? 13n : options.open()
    },
    closeHandle: (handle) => {
      closed.push(handle as bigint)
      return 1
    },
    getLastError: () => (options.getLastError === undefined ? 0 : options.getLastError()),
  }
  return { bindings, setInformation, opened, assigned, closed }
}

describe('the nested Windows Job that blocks MSYS breakaway', () => {
  it('operator starting a shell Job gets kill-on-close without breakaway', () => {
    // Given a Job-binding recorder,
    const fixture = recorder()
    // When a strict Job is created,
    const job = createStrictJobFromBindings(fixture.bindings)
    // Then the extended limit keeps only kill-on-close, so a child cannot leave the Job.
    expect(fixture.setInformation).toEqual([{ job: 11n, infoClass: 9, length: 144, flags: 0x2000 }])
    job.close()
    expect(fixture.closed).toEqual([11n])
  })

  it('operator assigning a shell pid moves that process into the Job and releases the process handle', () => {
    // Given a strict Job,
    const fixture = recorder()
    const job = createStrictJobFromBindings(fixture.bindings)
    // When the shell's Windows pid is assigned,
    job.assign(4321)
    // Then OpenProcess asked for quota and terminate rights, and the temporary process handle was closed.
    expect(fixture.opened).toEqual([{ access: 0x0101, inherit: 0, pid: 4321 }])
    expect(fixture.assigned).toEqual([{ job: 11n, process: 13n }])
    expect(fixture.closed).toEqual([13n])
    job.close()
    job.close()
    expect(fixture.closed).toEqual([13n, 11n])
  })

  it('operator assigning a process to a closed Job gets an explicit failure', () => {
    // Given a Job that was already closed with its shell,
    const fixture = recorder()
    const job = createStrictJobFromBindings(fixture.bindings)
    job.close()
    // When another pid is assigned,
    // Then the closed handle is never reused.
    expect(() => job.assign(4321)).toThrow('the win_bash Job Object is already closed')
    expect(fixture.opened).toEqual([])
  })

  it('operator whose process cannot be opened gets a Win32 failure and no assignment', () => {
    // Given OpenProcess returning no handle with access denied,
    const fixture = recorder({ open: () => null, getLastError: () => 5 })
    const job = createStrictJobFromBindings(fixture.bindings)
    // When the pid is assigned,
    // Then the startup failure names the Win32 call and code, and no assignment is attempted.
    expect(() => job.assign(4321)).toThrow('OpenProcess failed with Win32 error 5')
    expect(fixture.assigned).toEqual([])
    job.close()
  })

  it('operator whose process cannot join the Job still gets the process handle closed', () => {
    // Given AssignProcessToJobObject failing with invalid parameter,
    const fixture = recorder({ assign: () => 0, getLastError: () => 87 })
    const job = createStrictJobFromBindings(fixture.bindings)
    // When the pid is assigned,
    // Then the failure is reported and the process handle does not leak.
    expect(() => job.assign(4321)).toThrow('AssignProcessToJobObject failed with Win32 error 87')
    expect(fixture.closed).toEqual([13n])
    job.close()
  })

  it('operator whose Job cannot be configured gets the Job handle closed', () => {
    // Given SetInformationJobObject failing,
    const fixture = recorder({ setInformation: () => 0, getLastError: () => 8 })
    // When the strict Job is built,
    // Then the failure is reported and the Job handle is released.
    expect(() => createStrictJobFromBindings(fixture.bindings)).toThrow('SetInformationJobObject failed with Win32 error 8')
    expect(fixture.closed).toEqual([11n])
  })

  it('operator whose Job cannot be created gets a Win32 failure', () => {
    // Given CreateJobObjectW returning no handle,
    const fixture = recorder({ create: () => null, getLastError: () => 6 })
    // When the strict Job is built,
    // Then the failure names the Win32 call and code.
    expect(() => createStrictJobFromBindings(fixture.bindings)).toThrow('CreateJobObjectW failed with Win32 error 6')
  })
})

describe('the startup handshake facts', () => {
  it('operator reading a successful handshake gets the bash version and Windows pid', () => {
    // Given the framed stdout a MSYS bash reports,
    const stdout = '5.2.37(1)-release 4321'
    // When it is parsed,
    const facts = parseHandshakeOutput(stdout)
    // Then both facts are available for the containment step.
    expect(facts).toEqual({ version: '5.2.37(1)-release', winpid: 4321 })
  })

  it('operator reading a handshake without a usable Windows pid gets no facts', () => {
    // Given answers missing the pid, carrying a non-version, or naming pid zero,
    const answers = ['5.2.0', 'not-a-version 123', '5.2.0 0', '5.2.0 -1']
    // When each is parsed,
    // Then none is accepted as a contained shell handshake.
    for (const answer of answers) expect(parseHandshakeOutput(answer)).toBeUndefined()
  })
})
