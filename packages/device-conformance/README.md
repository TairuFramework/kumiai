# @kumiai/device-conformance

Conformance test suite for the `@kumiai/device` storage port.

```ts
import { testDeviceStorageConformance } from '@kumiai/device-conformance'

testDeviceStorageConformance({
  label: 'application storage',
  createWorld: async () => createStorageWorld(),
  concurrentTransactions: true,
  concurrentBaseReads: true,
  anchored: true,
})
```

Each world owns isolated data. Repeated `open()` calls reopen the same storage.
Set `anchored: false` when the adapter does not support anchored groups.
The suite forwards shared RPC contract tests to the adapter's own stores.
Failure controls inject failures around adapter calls. Transaction tests establish adapter atomicity independently.

Set `concurrentBaseReads: false` when a transaction prevents reads through the base scope.
