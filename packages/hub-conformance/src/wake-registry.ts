import type { WakeRegistration, WakeRegistry } from '@kumiai/hub-protocol'
import { describe, expect, test } from 'vitest'

export type WakeRegistryConformanceParams = {
  createRegistry: () => WakeRegistry | Promise<WakeRegistry>
}

function registration(overrides: Partial<WakeRegistration> = {}): WakeRegistration {
  return {
    did: 'did:key:alice',
    kind: 'webpush',
    endpoint: 'https://push.example/aaa',
    publicKey: 'cHVibGlj',
    authSecret: 'YXV0aA',
    ...overrides,
  }
}

export function testWakeRegistryConformance(params: WakeRegistryConformanceParams): void {
  describe('WakeRegistry conformance', () => {
    test('get returns null for an unknown DID', async () => {
      const registry = await params.createRegistry()
      await expect(registry.get('did:key:nobody')).resolves.toBeNull()
    })

    test('put then get returns the registration', async () => {
      const registry = await params.createRegistry()
      const entry = registration()
      await registry.put(entry)
      await expect(registry.get(entry.did)).resolves.toEqual(entry)
    })

    test('put REPLACES a previous registration for the same DID', async () => {
      const registry = await params.createRegistry()
      await registry.put(registration({ endpoint: 'https://push.example/old' }))
      const next = registration({ endpoint: 'https://push.example/new' })
      await registry.put(next)
      await expect(registry.get('did:key:alice')).resolves.toEqual(next)
    })

    test('delete after a replace leaves no registration for the DID', async () => {
      const registry = await params.createRegistry()
      await registry.put(registration({ endpoint: 'https://push.example/old' }))
      await registry.put(registration({ endpoint: 'https://push.example/new' }))
      await registry.delete('did:key:alice')
      await expect(registry.get('did:key:alice')).resolves.toBeNull()
    })

    test('registrations are per DID', async () => {
      const registry = await params.createRegistry()
      await registry.put(registration({ did: 'did:key:alice' }))
      await registry.put(registration({ did: 'did:key:bob', endpoint: 'https://push.example/bob' }))
      expect((await registry.get('did:key:alice'))?.endpoint).toBe('https://push.example/aaa')
      expect((await registry.get('did:key:bob'))?.endpoint).toBe('https://push.example/bob')
    })

    test('delete removes it', async () => {
      const registry = await params.createRegistry()
      await registry.put(registration())
      await registry.delete('did:key:alice')
      await expect(registry.get('did:key:alice')).resolves.toBeNull()
    })

    test('delete of an unknown DID resolves', async () => {
      const registry = await params.createRegistry()
      await expect(registry.delete('did:key:nobody')).resolves.toBeUndefined()
    })

    test('delete removes ONLY the named DID', async () => {
      const registry = await params.createRegistry()
      await registry.put(registration({ did: 'did:key:alice' }))
      await registry.put(registration({ did: 'did:key:bob', endpoint: 'https://push.example/bob' }))

      await registry.delete('did:key:alice')

      expect(await registry.get('did:key:alice')).toBeNull()
      expect((await registry.get('did:key:bob'))?.endpoint).toBe('https://push.example/bob')
    })

    test('an expired registration is NOT served', async () => {
      const registry = await params.createRegistry()
      const past = Math.floor(Date.now() / 1000) - 60
      await registry.put(registration({ expiresAt: past }))
      await expect(registry.get('did:key:alice')).resolves.toBeNull()
    })

    test('an unexpired registration is served', async () => {
      const registry = await params.createRegistry()
      const future = Math.floor(Date.now() / 1000) + 3600
      await registry.put(registration({ expiresAt: future }))
      expect(await registry.get('did:key:alice')).not.toBeNull()
    })

    test('a registration expiring exactly NOW is NOT served', async () => {
      const registry = await params.createRegistry()
      while (Date.now() % 1000 > 200) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await registry.put(registration({ expiresAt: Math.floor(Date.now() / 1000) }))
      await expect(registry.get('did:key:alice')).resolves.toBeNull()
    })

    test('a registration with no expiresAt never expires', async () => {
      const registry = await params.createRegistry()
      await registry.put(registration())
      expect(await registry.get('did:key:alice')).not.toBeNull()
    })

    test('put stores a COPY: mutating the caller object afterwards does not change what is served', async () => {
      const registry = await params.createRegistry()
      const entry = registration()
      await registry.put(entry)

      entry.endpoint = 'https://push.example/mutated-after-put'

      expect((await registry.get('did:key:alice'))?.endpoint).toBe('https://push.example/aaa')
    })

    test('get returns a COPY: mutating it does not change what the next get serves', async () => {
      const registry = await params.createRegistry()
      await registry.put(registration())

      const first = await registry.get('did:key:alice')
      if (first == null) throw new Error('expected a registration')
      first.endpoint = 'https://push.example/mutated-after-get'

      expect((await registry.get('did:key:alice'))?.endpoint).toBe('https://push.example/aaa')
    })
  })
}
