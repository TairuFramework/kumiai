import { registerHooks } from 'node:module'

const shim = new URL('./vitest-native-crypto-shim.mjs', import.meta.url).href

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context)
    if (!/\/@kokuin\/crypto\/lib\/index\.js$/.test(resolved.url)) return resolved
    const parent = context.parentURL ?? ''
    const exempt = parent === shim || /@kokuin\/crypto(-napi|-node)?\//.test(parent)
    return exempt ? resolved : { url: shim, shortCircuit: true }
  },
})
