import { fileURLToPath } from 'node:url'
import {
  API,
  isIntersectionType,
  isTypeReference,
  isUnionType,
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
  SignatureKind,
  SymbolFlags,
  type Type,
} from 'typescript/sync'
import { expect, test } from 'vitest'

test('public declarations do not reach vendor declarations', () => {
  const entry = fileURLToPath(new URL('../lib/index.d.ts', import.meta.url))
  using api = new API()
  const program = api.createProgram([entry], {
    skipLibCheck: false,
    target: ScriptTarget.ESNext,
    module: ModuleKind.NodeNext,
    moduleResolution: ModuleResolutionKind.NodeNext,
  })
  expect(program.getSemanticDiagnostics().map((diagnostic) => diagnostic.text)).toEqual([])
  const checker = program.getProject().checker
  const source = program.getSourceFile(entry)
  if (source == null) throw new Error('Build declarations before testing the public boundary')
  const module = checker.getSymbolAtLocation(source)
  if (module == null) throw new Error('Missing public module')
  const visited = new Set<number>()
  const leaks = new Set<string>()
  const walk = (type: Type) => {
    if (visited.has(type.id)) return
    visited.add(type.id)
    for (const symbol of [type.getSymbol(), type.getAliasSymbol()]) {
      for (const declaration of symbol?.declarations ?? []) {
        if (/[/\\]ts-mls[/\\]/.test(declaration.path)) {
          leaks.add(symbol?.name ?? 'unknown')
          return
        }
      }
    }
    if (isUnionType(type) || isIntersectionType(type))
      for (const item of type.getTypes()) walk(item)
    for (const argument of type.getAliasTypeArguments() ?? []) walk(argument)
    if (isTypeReference(type)) for (const argument of checker.getTypeArguments(type)) walk(argument)
    for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
      for (const signature of checker.getSignaturesOfType(type, kind)) {
        walk(signature.getReturnType())
        for (const param of signature.getParameters()) walk(checker.getTypeOfSymbol(param))
      }
    }
    for (const info of checker.getIndexInfosOfType(type)) walk(info.valueType)
    for (const prop of type.getProperties()) {
      if (prop.name.startsWith('#')) continue
      if (prop.declarations?.every((node) => !node.path.includes('/mls/lib/'))) continue
      walk(checker.getTypeOfSymbol(prop))
    }
  }
  for (const symbol of checker.getExportsOfModule(module)) {
    const resolved = symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
    walk(checker.getTypeOfSymbol(resolved))
    walk(checker.getDeclaredTypeOfSymbol(resolved))
  }
  expect([...leaks]).toEqual([])
})
