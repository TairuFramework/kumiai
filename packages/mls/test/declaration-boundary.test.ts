import { fileURLToPath } from 'node:url'
import ts from '@typescript/typescript6'
import { expect, test } from 'vitest'

test('public declarations do not reach vendor declarations', () => {
  const entry = fileURLToPath(new URL('../lib/index.d.ts', import.meta.url))
  const program = ts.createProgram([entry], {
    skipLibCheck: false,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
  })
  expect(
    program
      .getSemanticDiagnostics()
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')),
  ).toEqual([])
  const checker = program.getTypeChecker()
  const source = program.getSourceFile(entry)
  if (source == null) throw new Error('Build declarations before testing the public boundary')
  const module = checker.getSymbolAtLocation(source)
  if (module == null) throw new Error('Missing public module')
  const visited = new Set<ts.Type>()
  const leaks = new Set<string>()
  const walk = (type: ts.Type) => {
    if (visited.has(type)) return
    visited.add(type)
    for (const symbol of [type.getSymbol(), type.aliasSymbol]) {
      for (const declaration of symbol?.declarations ?? []) {
        if (/[/\\]ts-mls[/\\]/.test(declaration.getSourceFile().fileName)) {
          leaks.add(symbol?.name ?? 'unknown')
          return
        }
      }
    }
    if (type.isUnionOrIntersection()) for (const item of type.types) walk(item)
    for (const argument of type.aliasTypeArguments ?? []) walk(argument)
    if (type.flags & ts.TypeFlags.Object) {
      const object = type as ts.ObjectType
      if (object.objectFlags & ts.ObjectFlags.Reference)
        for (const argument of checker.getTypeArguments(object as ts.TypeReference)) walk(argument)
    }
    for (const kind of [ts.SignatureKind.Call, ts.SignatureKind.Construct]) {
      for (const signature of checker.getSignaturesOfType(type, kind)) {
        walk(signature.getReturnType())
        for (const param of signature.parameters) walk(checker.getTypeOfSymbol(param))
      }
    }
    for (const info of checker.getIndexInfosOfType(type)) walk(info.type)
    for (const prop of type.getProperties()) {
      if (prop.name.startsWith('#')) continue
      if (prop.declarations?.every((node) => !node.getSourceFile().fileName.includes('/mls/lib/')))
        continue
      walk(checker.getTypeOfSymbol(prop))
    }
  }
  for (const symbol of checker.getExportsOfModule(module)) {
    const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
    walk(checker.getTypeOfSymbol(resolved))
    walk(checker.getDeclaredTypeOfSymbol(resolved))
  }
  expect([...leaks]).toEqual([])
})
