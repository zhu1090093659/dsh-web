export interface BoardChangeFeedOptions {
  readonly revision: () => number | undefined
  readonly publish: (revision: number) => void
}

export class BoardChangeFeed {
  readonly #options: BoardChangeFeedOptions
  #scheduled = false
  #disposed = false

  constructor(options: BoardChangeFeedOptions) {
    this.#options = options
  }

  // Read the revision at delivery so the whole notification wave publishes the latest state.
  queue(): void {
    if (this.#scheduled || this.#disposed) return
    this.#scheduled = true
    queueMicrotask(() => {
      this.#scheduled = false
      if (this.#disposed) return
      const revision = this.#options.revision()
      if (revision === undefined) return
      this.#options.publish(revision)
    })
  }

  dispose(): void {
    this.#disposed = true
  }
}
