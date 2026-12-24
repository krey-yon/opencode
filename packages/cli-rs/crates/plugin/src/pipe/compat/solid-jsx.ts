// Zero-dependency JSX transform targeting Solid's universal renderer exports on `@opentui/solid`.
// Lowers JSX elements and fragments into reactive getters, effects, and `insert` calls while leaving
// TypeScript types intact for Bun's `ts` loader.

const HELPERS = {
  createComponent: "_$opencode_createComponent",
  createElement: "_$opencode_createElement",
  createTextNode: "_$opencode_createTextNode",
  effect: "_$opencode_effect",
  insert: "_$opencode_insert",
  insertNode: "_$opencode_insertNode",
  memo: "_$opencode_memo",
  mergeProps: "_$opencode_mergeProps",
  setProp: "_$opencode_setProp",
  spread: "_$opencode_spread",
  use: "_$opencode_use",
} as const

type Helper = keyof typeof HELPERS

const EXPR_KEYWORDS = new Set([
  "return",
  "yield",
  "await",
  "throw",
  "case",
  "default",
  "else",
  "do",
  "of",
  "in",
  "typeof",
  "void",
  "delete",
  "new",
  "instanceof",
  "export",
])

const NON_JSX_PREV_KEYWORDS = new Set([
  "as",
  "satisfies",
  "extends",
  "implements",
  "type",
  "interface",
  "class",
  "function",
  "enum",
  "namespace",
  "declare",
  "import",
])

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
}

type Attr =
  | { kind: "spread"; code: string }
  | { kind: "prop"; name: string; code: string; isStatic: boolean }

type Child =
  | { kind: "text"; value: string }
  | { kind: "element"; code: string; isIntrinsic: boolean }
  | { kind: "expr"; code: string; isFn: boolean }

interface ParserState {
  src: string
  pos: number
  exprAllowed: boolean
  nextEl: number
  nextRef: number
  nextMarker: number
  used: Set<Helper>
}

interface Snapshot {
  pos: number
  exprAllowed: boolean
  nextEl: number
  nextRef: number
  nextMarker: number
  used: Set<Helper>
}

export function transformSolidJsx(source: string): string {
  if (!source.includes("<")) return source
  const state: ParserState = {
    src: source,
    pos: 0,
    exprAllowed: true,
    nextEl: 0,
    nextRef: 0,
    nextMarker: 0,
    used: new Set(),
  }
  const transformed = scanCode(state, undefined)
  if (state.used.size === 0) return source
  const specifiers = [...state.used].sort().map((name) => `${name} as ${HELPERS[name]}`)
  const importLine = `import { ${specifiers.join(", ")} } from "@opentui/solid"\n`
  const at = findImportInsertOffset(transformed)
  return transformed.slice(0, at) + importLine + transformed.slice(at)
}

function useHelper(state: ParserState, name: Helper): string {
  state.used.add(name)
  return HELPERS[name]
}

function save(state: ParserState): Snapshot {
  return {
    pos: state.pos,
    exprAllowed: state.exprAllowed,
    nextEl: state.nextEl,
    nextRef: state.nextRef,
    nextMarker: state.nextMarker,
    used: new Set(state.used),
  }
}

function restore(state: ParserState, snap: Snapshot) {
  state.pos = snap.pos
  state.exprAllowed = snap.exprAllowed
  state.nextEl = snap.nextEl
  state.nextRef = snap.nextRef
  state.nextMarker = snap.nextMarker
  state.used = snap.used
}

function findImportInsertOffset(code: string): number {
  let at = 0
  if (code.startsWith("#!")) {
    const nl = code.indexOf("\n")
    at = nl === -1 ? code.length : nl + 1
  }
  while (at < code.length) {
    const ws = skipWhitespaceAndComments(code, at)
    const ch = code[ws]
    if (ch !== '"' && ch !== "'") break
    const end = scanStringEnd(code, ws)
    if (end === -1) break
    const directive = code.slice(ws + 1, end - 1)
    if (directive !== "use strict" && directive !== "use client" && directive !== "use server") break
    let after = end
    while (after < code.length && (code[after] === " " || code[after] === "\t")) after++
    if (code[after] === ";") after++
    if (code[after] === "\r") after++
    if (code[after] === "\n") after++
    at = after
  }
  return at
}

function scanCode(state: ParserState, stopAtBrace: number | undefined): string {
  const src = state.src
  let out = ""
  let braceDepth = stopAtBrace === undefined ? 0 : 1
  while (state.pos < src.length) {
    const ch = src[state.pos]!
    if (ch === "'" || ch === '"') {
      const end = scanStringEnd(src, state.pos)
      if (end === -1) {
        out += src.slice(state.pos)
        state.pos = src.length
        break
      }
      out += src.slice(state.pos, end)
      state.pos = end
      state.exprAllowed = false
      continue
    }
    if (ch === "`") {
      out += scanTemplate(state)
      state.exprAllowed = false
      continue
    }
    if (ch === "/" && src[state.pos + 1] === "/") {
      const nl = src.indexOf("\n", state.pos + 2)
      const end = nl === -1 ? src.length : nl
      out += src.slice(state.pos, end)
      state.pos = end
      continue
    }
    if (ch === "/" && src[state.pos + 1] === "*") {
      const close = src.indexOf("*/", state.pos + 2)
      const end = close === -1 ? src.length : close + 2
      out += src.slice(state.pos, end)
      state.pos = end
      continue
    }
    if (ch === "/" && state.exprAllowed) {
      const end = scanRegexEnd(src, state.pos)
      if (end !== -1) {
        out += src.slice(state.pos, end)
        state.pos = end
        state.exprAllowed = false
        continue
      }
    }
    if (ch === "<" && state.exprAllowed) {
      const parsed = tryParseJsx(state)
      if (parsed !== undefined) {
        out += parsed.code
        state.exprAllowed = false
        continue
      }
    }
    if (ch === "{") {
      if (stopAtBrace !== undefined) braceDepth++
      out += ch
      state.pos++
      state.exprAllowed = true
      continue
    }
    if (ch === "}") {
      if (stopAtBrace !== undefined) {
        braceDepth--
        if (braceDepth === 0) return out
      }
      out += ch
      state.pos++
      state.exprAllowed = false
      continue
    }
    if (isIdentStart(ch)) {
      const start = state.pos
      state.pos++
      while (state.pos < src.length && isIdentPart(src[state.pos]!)) state.pos++
      const word = src.slice(start, state.pos)
      out += word
      state.exprAllowed = EXPR_KEYWORDS.has(word) && !NON_JSX_PREV_KEYWORDS.has(word)
      continue
    }
    if (isDigit(ch)) {
      const start = state.pos
      state.pos++
      while (state.pos < src.length && /[0-9a-zA-Z._]/.test(src[state.pos]!)) state.pos++
      out += src.slice(start, state.pos)
      state.exprAllowed = false
      continue
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      out += ch
      state.pos++
      continue
    }
    if (ch === "=" && src[state.pos + 1] === ">") {
      out += "=>"
      state.pos += 2
      state.exprAllowed = true
      continue
    }
    if ((ch === "+" && src[state.pos + 1] === "+") || (ch === "-" && src[state.pos + 1] === "-")) {
      out += src.slice(state.pos, state.pos + 2)
      state.pos += 2
      continue
    }
    if (ch === ")" || ch === "]") {
      out += ch
      state.pos++
      state.exprAllowed = false
      continue
    }
    out += ch
    state.pos++
    state.exprAllowed = "=([,;:?!&|^~+-*/%<>".includes(ch)
  }
  return out
}

function scanTemplate(state: ParserState): string {
  const src = state.src
  let out = "`"
  state.pos++
  while (state.pos < src.length) {
    const ch = src[state.pos]!
    if (ch === "\\") {
      out += src.slice(state.pos, state.pos + 2)
      state.pos += 2
      continue
    }
    if (ch === "`") {
      out += "`"
      state.pos++
      return out
    }
    if (ch === "$" && src[state.pos + 1] === "{") {
      out += "${"
      state.pos += 2
      const savedAllowed = state.exprAllowed
      state.exprAllowed = true
      out += scanCode(state, 1)
      state.exprAllowed = savedAllowed
      if (state.src[state.pos] === "}") {
        out += "}"
        state.pos++
      }
      continue
    }
    out += ch
    state.pos++
  }
  return out
}

function tryParseJsx(state: ParserState): { code: string; isIntrinsic: boolean } | undefined {
  const snap = save(state)
  const parsed = parseJsxElement(state)
  if (parsed !== undefined) return parsed
  restore(state, snap)
  return undefined
}

function parseJsxElement(state: ParserState): { code: string; isIntrinsic: boolean } | undefined {
  const src = state.src
  if (src[state.pos] !== "<") return undefined
  state.pos++
  if (src[state.pos] === ">") {
    state.pos++
    const children = parseJsxChildren(state, "")
    if (children === undefined) return undefined
    return { code: emitFragment(state, children), isIntrinsic: false }
  }
  const tag = parseTagName(state)
  if (!tag) return undefined
  if (src[state.pos] === "<") {
    if (!skipBalancedAngle(state)) return undefined
  }
  const attrs = parseJsxAttrs(state)
  if (attrs === undefined) return undefined
  state.pos = skipWhitespaceAndComments(src, state.pos)
  let children: Child[] = []
  if (src[state.pos] === "/" && src[state.pos + 1] === ">") {
    state.pos += 2
  } else if (src[state.pos] === ">") {
    state.pos++
    const parsedChildren = parseJsxChildren(state, tag)
    if (parsedChildren === undefined) return undefined
    children = parsedChildren
  } else {
    return undefined
  }
  const isIntrinsic = isIntrinsicTag(tag)
  if (isIntrinsic) return { code: emitIntrinsic(state, tag, attrs, children), isIntrinsic: true }
  return { code: emitComponent(state, tag, attrs, children), isIntrinsic: false }
}

function parseTagName(state: ParserState): string | undefined {
  const src = state.src
  const start = state.pos
  if (start >= src.length || !isIdentStart(src[start]!)) return undefined
  state.pos++
  while (state.pos < src.length && (isIdentPart(src[state.pos]!) || src[state.pos] === "-")) state.pos++
  while (src[state.pos] === ".") {
    state.pos++
    if (state.pos >= src.length || !isIdentStart(src[state.pos]!)) return undefined
    state.pos++
    while (state.pos < src.length && (isIdentPart(src[state.pos]!) || src[state.pos] === "-")) state.pos++
  }
  return src.slice(start, state.pos)
}

function skipBalancedAngle(state: ParserState): boolean {
  const src = state.src
  if (src[state.pos] !== "<") return false
  let depth = 0
  while (state.pos < src.length) {
    const ch = src[state.pos]!
    if (ch === "'" || ch === '"') {
      const end = scanStringEnd(src, state.pos)
      if (end === -1) return false
      state.pos = end
      continue
    }
    if (ch === "<") {
      depth++
      state.pos++
      continue
    }
    if (ch === ">") {
      depth--
      state.pos++
      if (depth === 0) return true
      continue
    }
    if (ch === ";") return false
    state.pos++
  }
  return false
}

function parseJsxAttrs(state: ParserState): Attr[] | undefined {
  const src = state.src
  const attrs: Attr[] = []
  while (state.pos < src.length) {
    state.pos = skipWhitespaceAndComments(src, state.pos)
    const ch = src[state.pos]
    if (!ch || ch === ">" || (ch === "/" && src[state.pos + 1] === ">")) return attrs
    if (ch === "{") {
      state.pos++
      state.pos = skipWhitespaceAndComments(src, state.pos)
      if (!src.startsWith("...", state.pos)) return undefined
      state.pos += 3
      state.exprAllowed = true
      const spread = scanCode(state, 1).trim()
      if (src[state.pos] !== "}") return undefined
      state.pos++
      if (!spread) return undefined
      attrs.push({ kind: "spread", code: spread })
      continue
    }
    if (!isIdentStart(ch)) return undefined
    const nameStart = state.pos
    state.pos++
    while (state.pos < src.length && (isIdentPart(src[state.pos]!) || src[state.pos] === "-" || src[state.pos] === ":")) {
      state.pos++
    }
    const name = src.slice(nameStart, state.pos)
    // Reject TypeScript generic arrows like `<T extends Foo>` inside tentative JSX checks.
    if (name === "extends") {
      const after = skipWhitespaceAndComments(src, state.pos)
      if (src[after] !== "=" && src[after] !== ">" && src[after] !== "/") return undefined
    }
    state.pos = skipWhitespaceAndComments(src, state.pos)
    if (src[state.pos] !== "=") {
      attrs.push({ kind: "prop", name, code: "true", isStatic: true })
      continue
    }
    state.pos++
    state.pos = skipWhitespaceAndComments(src, state.pos)
    const valueCh = src[state.pos]
    if (valueCh === '"' || valueCh === "'") {
      const end = scanStringEnd(src, state.pos)
      if (end === -1) return undefined
      const raw = src.slice(state.pos + 1, end - 1)
      state.pos = end
      attrs.push({ kind: "prop", name, code: JSON.stringify(decodeEntities(raw)), isStatic: true })
      continue
    }
    if (valueCh === "{") {
      state.pos++
      state.exprAllowed = true
      const code = scanCode(state, 1).trim()
      if (src[state.pos] !== "}") return undefined
      state.pos++
      if (!code) return undefined
      attrs.push({ kind: "prop", name, code, isStatic: isStaticExpr(code) })
      continue
    }
    if (valueCh === "<") {
      const nested = parseJsxElement(state)
      if (!nested) return undefined
      attrs.push({ kind: "prop", name, code: nested.code, isStatic: false })
      continue
    }
    return undefined
  }
  return undefined
}

function parseJsxChildren(state: ParserState, tag: string): Child[] | undefined {
  const src = state.src
  const children: Child[] = []
  let textStart = state.pos
  const flushText = () => {
    if (state.pos <= textStart) return
    const normalized = normalizeJsxText(src.slice(textStart, state.pos))
    if (normalized) children.push({ kind: "text", value: normalized })
  }
  while (state.pos < src.length) {
    const ch = src[state.pos]!
    if (ch === "<") {
      flushText()
      if (src[state.pos + 1] === "/") {
        state.pos += 2
        if (tag === "") {
          state.pos = skipWhitespaceAndComments(src, state.pos)
          if (src[state.pos] !== ">") return undefined
          state.pos++
          return children
        }
        const closeTag = parseTagName(state)
        state.pos = skipWhitespaceAndComments(src, state.pos)
        if (closeTag !== tag || src[state.pos] !== ">") return undefined
        state.pos++
        return children
      }
      const nested = parseJsxElement(state)
      if (!nested) return undefined
      children.push({ kind: "element", code: nested.code, isIntrinsic: nested.isIntrinsic })
      textStart = state.pos
      continue
    }
    if (ch === "{") {
      flushText()
      state.pos++
      state.exprAllowed = true
      const raw = scanCode(state, 1)
      if (src[state.pos] !== "}") return undefined
      state.pos++
      const code = stripLeadingTrailingComments(raw).trim()
      if (code && !code.startsWith("...")) {
        children.push({ kind: "expr", code, isFn: isFunctionExpr(code) })
      }
      textStart = state.pos
      continue
    }
    state.pos++
  }
  return undefined
}

function emitFragment(state: ParserState, children: Child[]): string {
  if (children.length === 0) return "null"
  if (children.length === 1) {
    const only = children[0]!
    if (only.kind === "text") return JSON.stringify(only.value)
    if (only.kind === "element") return only.code
    if (only.isFn) return only.code
    return `${useHelper(state, "memo")}(() => ${only.code})`
  }
  return `[${children.map((child) => emitArrayChild(state, child)).join(", ")}]`
}

function emitArrayChild(state: ParserState, child: Child): string {
  if (child.kind === "text") return JSON.stringify(child.value)
  if (child.kind === "element") return child.code
  if (child.isFn) return child.code
  return `${useHelper(state, "memo")}(() => ${child.code})`
}

function emitComponent(state: ParserState, tag: string, attrs: Attr[], children: Child[]): string {
  const createComponent = useHelper(state, "createComponent")
  const filtered = attrs.filter((attr) => !(attr.kind === "prop" && attr.name === "key"))
  const parts = buildMergedParts(state, filtered, children)
  if (parts.length === 0) return `${createComponent}(${tag}, {})`
  if (parts.length === 1) return `${createComponent}(${tag}, ${parts[0]})`
  return `${createComponent}(${tag}, ${useHelper(state, "mergeProps")}(${parts.join(", ")}))`
}

function emitIntrinsic(state: ParserState, tag: string, attrs: Attr[], children: Child[]): string {
  const el = `_el$${++state.nextEl}`
  const createElement = useHelper(state, "createElement")
  const lines: string[] = [`const ${el} = ${createElement}(${JSON.stringify(tag)})`]
  let refExpr: string | undefined
  const regular: Attr[] = []
  let hasSpread = false
  for (const attr of attrs) {
    if (attr.kind === "spread") {
      hasSpread = true
      regular.push(attr)
      continue
    }
    if (attr.name === "key") continue
    if (attr.name === "ref") {
      refExpr = attr.code
      continue
    }
    regular.push(attr)
  }
  if (refExpr !== undefined) {
    const use = useHelper(state, "use")
    if (isAssignableRef(refExpr)) {
      const refVar = `_ref$${++state.nextRef}`
      lines.push(`const ${refVar} = ${refExpr}`)
      lines.push(`typeof ${refVar} === "function" ? ${use}(${refVar}, ${el}) : (${refExpr} = ${el})`)
    } else {
      lines.push(`${use}(${refExpr}, ${el})`)
    }
  }
  const hasExplicitChildren = regular.some((attr) => attr.kind === "prop" && attr.name === "children")
  const effectiveChildren = hasExplicitChildren ? [] : children
  if (hasSpread) {
    const parts = buildMergedParts(state, regular, [])
    const merged = parts.length === 1 ? parts[0]! : `${useHelper(state, "mergeProps")}(${parts.join(", ")})`
    lines.push(`${useHelper(state, "spread")}(${el}, ${merged}, ${effectiveChildren.length > 0})`)
  } else {
    const effects: string[] = []
    for (const attr of regular) {
      if (attr.kind !== "prop") continue
      if (attr.isStatic || isStaticEventProp(attr.name, attr.code)) {
        lines.push(`${useHelper(state, "setProp")}(${el}, ${JSON.stringify(attr.name)}, ${attr.code})`)
      } else {
        effects.push(`${useHelper(state, "effect")}((_p$) => ${useHelper(state, "setProp")}(${el}, ${JSON.stringify(attr.name)}, ${attr.code}, _p$))`)
      }
    }
    lines.push(...effects)
  }
  emitIntrinsicChildren(state, el, effectiveChildren, lines)
  lines.push(`return ${el}`)
  return `(() => { ${lines.join("; ")} })()`
}

function emitIntrinsicChildren(state: ParserState, el: string, children: Child[], lines: string[]) {
  if (children.length === 0) return
  if (children.length === 1) {
    const only = children[0]!
    if (only.kind === "text") {
      lines.push(`${useHelper(state, "insertNode")}(${el}, ${useHelper(state, "createTextNode")}(${JSON.stringify(only.value)}))`)
      return
    }
    if (only.kind === "element" && only.isIntrinsic) {
      lines.push(`${useHelper(state, "insertNode")}(${el}, ${only.code})`)
      return
    }
    lines.push(`${useHelper(state, "insert")}(${el}, () => ${only.code})`)
    return
  }
  const nodes: Array<{ child: Child; marker?: string }> = children.map((child) => ({ child }))
  for (let i = 0; i < nodes.length; i++) {
    const entry = nodes[i]!
    const isStatic = entry.child.kind === "text" || (entry.child.kind === "element" && entry.child.isIntrinsic)
    if (entry.child.kind === "text") {
      const id = `_m$${++state.nextMarker}`
      entry.marker = id
      lines.push(`const ${id} = ${useHelper(state, "createTextNode")}(${JSON.stringify(entry.child.value)})`)
      lines.push(`${useHelper(state, "insertNode")}(${el}, ${id})`)
      continue
    }
    if (entry.child.kind === "element" && entry.child.isIntrinsic) {
      const id = `_m$${++state.nextMarker}`
      entry.marker = id
      lines.push(`const ${id} = ${entry.child.code}`)
      lines.push(`${useHelper(state, "insertNode")}(${el}, ${id})`)
      continue
    }
    if (!isStatic && i < nodes.length - 1) {
      const id = `_m$${++state.nextMarker}`
      entry.marker = id
      lines.push(`const ${id} = ${useHelper(state, "createTextNode")}("")`)
      lines.push(`${useHelper(state, "insertNode")}(${el}, ${id})`)
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    const entry = nodes[i]!
    const isStatic = entry.child.kind === "text" || (entry.child.kind === "element" && entry.child.isIntrinsic)
    if (isStatic || entry.child.kind === "text") continue
    const marker = entry.marker ?? "null"
    lines.push(`${useHelper(state, "insert")}(${el}, () => ${entry.child.code}, ${marker})`)
  }
}

function buildMergedParts(state: ParserState, attrs: Attr[], children: Child[]): string[] {
  const parts: string[] = []
  let entries: string[] = []
  const flush = () => {
    if (entries.length === 0) return
    parts.push(`{ ${entries.join(", ")} }`)
    entries = []
  }
  for (const attr of attrs) {
    if (attr.kind === "spread") {
      flush()
      parts.push(attr.code)
      continue
    }
    if (attr.name === "children" && children.length > 0) continue
    entries.push(emitObjectProp(attr.name, attr.code, attr.isStatic))
  }
  if (children.length === 1) {
    const only = children[0]!
    if (only.kind === "text") {
      entries.push(`children: ${JSON.stringify(only.value)}`)
    } else if (only.kind === "expr" && only.isFn) {
      entries.push(`children: ${only.code}`)
    } else {
      entries.push(`get children() { return ${only.code} }`)
    }
  } else if (children.length > 1) {
    const items = children.map((child) => emitArrayChild(state, child)).join(", ")
    entries.push(`get children() { return [${items}] }`)
  }
  flush()
  return parts
}

function emitObjectProp(name: string, code: string, isStatic: boolean): string {
  const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name)
  if (isStatic) return `${key}: ${code}`
  return `get ${key}() { return ${code} }`
}

function isIntrinsicTag(tag: string): boolean {
  return !tag.includes(".") && /^[a-z]/.test(tag)
}

function isAssignableRef(code: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(code)
}

function isStaticEventProp(name: string, code: string): boolean {
  return /^on[A-Z]/.test(name) && isFunctionExpr(code)
}

function isStaticExpr(code: string): boolean {
  const trimmed = code.trim()
  if (trimmed === "true" || trimmed === "false" || trimmed === "null" || trimmed === "undefined") return true
  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return true
  if ((trimmed.startsWith('"') || trimmed.startsWith("'")) && scanStringEnd(trimmed, 0) === trimmed.length) return true
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && !trimmed.includes("${")) return true
  return isFunctionExpr(trimmed)
}

function isFunctionExpr(code: string): boolean {
  const trimmed = stripLeadingTrailingComments(code).trim()
  if (/^(?:async\s+)?function(?:\s|\*|\()/.test(trimmed)) return true
  const rest = trimmed.startsWith("async") && /\s|\(/.test(trimmed[5] ?? "") ? trimmed.slice(5).trimStart() : trimmed
  if (rest.startsWith("(")) {
    const close = findMatching(rest, 0, "(", ")")
    if (close === -1) return false
    let after = skipWhitespaceAndComments(rest, close + 1)
    if (rest[after] === ":") {
      // Skip optional TS return type before `=>`.
      while (after < rest.length && !(rest[after] === "=" && rest[after + 1] === ">")) after++
    }
    return rest[after] === "=" && rest[after + 1] === ">"
  }
  const match = /^[A-Za-z_$][A-Za-z0-9_$]*\s*=>/.exec(rest)
  return match !== null
}

function findMatching(src: string, start: number, open: string, close: string): number {
  let depth = 0
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!
    if (ch === "'" || ch === '"') {
      const end = scanStringEnd(src, i)
      if (end === -1) return -1
      i = end - 1
      continue
    }
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function normalizeJsxText(raw: string): string {
  const decoded = decodeEntities(raw)
  if (!decoded.includes("\n") && !decoded.includes("\r")) return decoded
  const lines = decoded.split(/\r\n|\r|\n/)
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const isFirst = i === 0
    const isLast = i === lines.length - 1
    let trimmed = line
    if (!isFirst) trimmed = trimmed.replace(/^\s+/, "")
    if (!isLast) trimmed = trimmed.replace(/\s+$/, "")
    if (!trimmed) continue
    out.push(trimmed)
  }
  return out.join(" ")
}

function decodeEntities(raw: string): string {
  if (!raw.includes("&")) return raw
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x")) return String.fromCodePoint(Number.parseInt(body.slice(2), 16))
    if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10))
    return HTML_ENTITIES[body] ?? whole
  })
}

function stripLeadingTrailingComments(code: string): string {
  let start = skipWhitespaceAndComments(code, 0)
  let end = code.length
  while (end > start && /\s/.test(code[end - 1]!)) end--
  while (end - start >= 4 && code.slice(end - 2, end) === "*/") {
    const open = code.lastIndexOf("/*", end - 2)
    if (open < start) break
    end = open
    while (end > start && /\s/.test(code[end - 1]!)) end--
  }
  if (start >= end) return ""
  return code.slice(start, end)
}

function skipWhitespaceAndComments(src: string, start: number): number {
  let pos = start
  while (pos < src.length) {
    const ch = src[pos]!
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos++
      continue
    }
    if (ch === "/" && src[pos + 1] === "/") {
      const nl = src.indexOf("\n", pos + 2)
      pos = nl === -1 ? src.length : nl + 1
      continue
    }
    if (ch === "/" && src[pos + 1] === "*") {
      const close = src.indexOf("*/", pos + 2)
      pos = close === -1 ? src.length : close + 2
      continue
    }
    break
  }
  return pos
}

function scanStringEnd(src: string, start: number): number {
  const quote = src[start]!
  let pos = start + 1
  while (pos < src.length) {
    const ch = src[pos]!
    if (ch === "\\") {
      pos += 2
      continue
    }
    if (ch === quote) return pos + 1
    pos++
  }
  return -1
}

function scanRegexEnd(src: string, start: number): number {
  let pos = start + 1
  let inClass = false
  while (pos < src.length) {
    const ch = src[pos]!
    if (ch === "\n" || ch === "\r") return -1
    if (ch === "\\") {
      pos += 2
      continue
    }
    if (ch === "[") {
      inClass = true
      pos++
      continue
    }
    if (ch === "]") {
      inClass = false
      pos++
      continue
    }
    if (ch === "/" && !inClass) {
      pos++
      while (pos < src.length && /[a-z]/i.test(src[pos]!)) pos++
      return pos
    }
    pos++
  }
  return -1
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch)
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch)
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9"
}
