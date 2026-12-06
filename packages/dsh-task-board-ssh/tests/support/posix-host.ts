/**
 * Integration suites need POSIX paths, process groups and sh; Windows skips them and CI runs Linux.
 */
export const noPosixHost = process.platform === 'win32'
