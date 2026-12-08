/**
 * Derives the main-view session from catalog ownership counts because the controller exposes no global current selection.
 * Ownership is presentation state only; it never implies visibility or successful access.
 */

export interface MainViewOwnedRow<Id extends string = string> {
  readonly id: Id
  readonly retainedBy?: Readonly<Partial<Record<string, number>>> | undefined
}

/** Reads the list snapshot so selection changes stay observable without per-id observers or history. */
export function mainViewSessionId<Id extends string>(
  byId: Readonly<Record<Id, MainViewOwnedRow<Id> | undefined>> | undefined | null,
): Id | undefined {
  if (byId === undefined || byId === null) return undefined
  for (const row of Object.values<MainViewOwnedRow<Id> | undefined>(byId)) {
    if (row !== undefined && (row.retainedBy?.mainView ?? 0) > 0) return row.id
  }
  return undefined
}