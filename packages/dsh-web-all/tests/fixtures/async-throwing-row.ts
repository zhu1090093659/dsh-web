export async function apply(): Promise<void> {
  await Promise.resolve()
  throw new Error('task-board ledger is already owned by process 4242')
}
