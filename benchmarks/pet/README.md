# Pet plugin benchmarks

The pet sub-plugin lives in the satellite repository [satellites/dsh-pet/benchmarks/pet](../../satellites/dsh-pet/benchmarks/pet/). Its reproducible benchmark suite, baseline/after data, prune audit, bug-fix matrix and invariant register ship with that package.

## Run

```sh
pnpm bench:pet                                        # full suite through the satellite package
node satellites/dsh-pet/benchmarks/pet/run.mjs --json # machine-readable output
```

The satellite submodule must be initialized first. The suite itself is documented in `benchmarks/pet/README.md` inside the satellite repository.

## Results on the baseline host (Node v26.13.1, linux-x64)

| Scenario | Baseline | After | Ratio |
| --- | ---: | ---: | ---: |
| `route.asset.atlas.50` | 28.76 ms | 0.20 ms | 141.79x |
| `service.pets.2000` | 11.74 ms | 0.08 ms | 154.07x |
| `registry.load.builtin` (warm) | 5.27 ms | 0.27 ms | 19.49x |
| `route.asset.frame.500` | 21.16 ms | 1.28 ms | 16.57x |
| `route.asset.revalidate.2000` | 22.12 ms | 4.72 ms | 4.69x |

- Size audit: the 50% tracked-line goal is unreachable without deleting product behaviour, built-in pet assets or the test suite (text goal still 5,758 lines short after deleting every test; code goal 598 lines over half). Safe reductions executed: -193 lines (commit `4a13aa9`).
- Bug-fix matrix: 30 historical fix commits mapped to tests (7 new property test files, 20 cases); 22 new fixes from the invariant audit each carry a property test in `tests/counterexample-pbt.spec.ts` (25 cases).
- Invariant register: 93 invariants (23 existing-test, 46 new proofs, 3 static-audit); all 21 audited counterexamples fixed (commit `021b67b`).
- Verification in the satellite repository: `pnpm typecheck`, `pnpm test` (68 files / 806 tests), script tests (22) and `pnpm build` pass.

