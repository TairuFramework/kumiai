import { parseMLSCredentialIdentity } from './credential.js'
import type { LeafBinding } from './device-proof.js'
import type { TreeView } from './engine/tree.js'

export function treeBindings(tree: TreeView): Array<LeafBinding> {
  return [...tree.leaves()].map((leaf) => {
    const binding = parseMLSCredentialIdentity(leaf.identity).controller
    return { ...binding, leafKey: leaf.signaturePublicKey }
  })
}
