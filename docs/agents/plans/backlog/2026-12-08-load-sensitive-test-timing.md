# Load-sensitive test timing

On main at `ef5ef214`, every unrestricted `turbo run test:unit --force --continue` run fails
about 6 rpc tests, 3-4 integration tests and 1 hub-client timing test. These pass in isolation
and in worker-limited runs.

Affected files and cases:

- `packages/rpc/test/peer-recover-lane.test.ts`
- `packages/rpc/test/peer-recovery-lifecycle.test.ts`
- `packages/rpc/test/peer-unknown-commit-frame-version.test.ts`
- `packages/rpc/test/peer-dispose-race.test.ts`
- `packages/rpc/test/peer-cursor-table.test.ts`
- `packages/rpc/test/peer-log-delivery.test.ts`
- `tests/integration/test/lifecycle-recovery.test.ts`
- `tests/integration/test/hub-log-conformance.test.ts` - mailbox ack
- `tests/integration/test/hub-tunnel-echo.test.ts`
- `tests/integration/test/app-lane-delivery.test.ts`
- `packages/hub-client/test/client.test.ts` - "wire page maximum"

Make these tests wait on observable state instead of elapsed wall time. Verify isolated,
worker-limited and unrestricted runs after replacing timing assumptions.
