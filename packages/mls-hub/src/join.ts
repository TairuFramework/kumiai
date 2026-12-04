import {
  type KeyPackageBundle,
  keyPackageRef,
  type ProcessWelcomeParams,
  type ProcessWelcomeResult,
  processWelcome,
  welcomeKeyPackageRefs,
} from '@kumiai/mls'

export type BundleSource = {
  bundles(): Promise<Array<KeyPackageBundle>>
  release(ref: string): Promise<void>
}

export type ProcessWelcomeFromSourcesParams = Omit<ProcessWelcomeParams, 'keyPackageBundle'> & {
  sources: Array<BundleSource>
}

export type ProcessWelcomeFromSourcesResult = ProcessWelcomeResult & {
  releaseError?: Error
  sourceErrors?: Array<Error>
}

export async function processWelcomeFromSources(
  params: ProcessWelcomeFromSourcesParams,
): Promise<ProcessWelcomeFromSourcesResult> {
  const { sources, ...welcomeParams } = params
  const wanted = new Set(welcomeKeyPackageRefs(welcomeParams.welcome))
  const sourceErrors: Array<Error> = []

  for (const source of sources) {
    let available: Array<KeyPackageBundle>
    try {
      available = await source.bundles()
    } catch (error) {
      sourceErrors.push(error instanceof Error ? error : new Error(String(error)))
      continue
    }
    const refs = await Promise.all(
      available.map((bundle) =>
        keyPackageRef({ keyPackage: bundle.publicPackage, ...welcomeParams.options }),
      ),
    )
    for (const [index, bundle] of available.entries()) {
      const ref = refs[index] as string
      if (!wanted.has(ref)) continue
      const result = await processWelcome({ ...welcomeParams, keyPackageBundle: bundle })
      const errors = sourceErrors.length > 0 ? { sourceErrors } : {}
      try {
        await source.release(ref)
      } catch (error) {
        return {
          ...result,
          ...errors,
          releaseError: error instanceof Error ? error : new Error(String(error)),
        }
      }
      return { ...result, ...errors }
    }
  }

  const failed =
    sourceErrors.length > 0
      ? `; ${sourceErrors.length} source(s) could not be read: ${sourceErrors.map((error) => error.message).join('; ')}`
      : ''
  throw new Error(
    `mls-hub: no retained key package matches this Welcome; it names ${[...wanted].join(', ')}${failed}`,
  )
}
