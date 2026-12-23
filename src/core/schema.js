function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveRef(ref, defs, seen) {
  if (typeof ref !== 'string' || seen.has(ref)) return null
  const match = ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/)
  if (!match) return null
  const key = match[1].replace(/~1/g, '/').replace(/~0/g, '~')
  return isRecord(defs[key]) ? defs[key] : null
}

function mergeNodes(base, extra) {
  const out = { ...base, ...extra }
  if (isRecord(base.properties) && isRecord(extra.properties)) {
    out.properties = { ...base.properties, ...extra.properties }
  }
  if (Array.isArray(base.required) || Array.isArray(extra.required)) {
    const req = new Set([
      ...(Array.isArray(base.required) ? base.required.filter(k => typeof k === 'string') : []),
      ...(Array.isArray(extra.required) ? extra.required.filter(k => typeof k === 'string') : []),
    ])
    if (req.size > 0) out.required = [...req]
  }
  return out
}

function cleanNode(raw, defs, seen, depth) {
  if (!isRecord(raw) || depth > 14) return { type: 'object' }
  let node = { ...raw }

  if (typeof node.$ref === 'string') {
    const ref = node.$ref
    delete node.$ref
    const target = resolveRef(ref, defs, seen)
    if (target) {
      const nextSeen = new Set(seen)
      nextSeen.add(ref)
      node = mergeNodes(cleanNode(target, defs, nextSeen, depth + 1), node)
    }
  }

  if (Array.isArray(node.allOf)) {
    const items = node.allOf
    delete node.allOf
    for (const part of items) {
      if (isRecord(part)) node = mergeNodes(node, cleanNode(part, defs, seen, depth + 1))
    }
  }

  for (const combinator of ['anyOf', 'oneOf']) {
    if (Array.isArray(node[combinator])) {
      const branches = node[combinator].filter(isRecord)
      delete node[combinator]
      const nonNull = branches.filter(b => b.type !== 'null')
      if (nonNull.length === 1) {
        node = mergeNodes(cleanNode(nonNull[0], defs, seen, depth + 1), node)
      } else if (nonNull.length > 1) {
        let merged = {}
        const enumValues = []
        let allEnum = true
        for (const branch of nonNull) {
          const cleaned = cleanNode(branch, defs, seen, depth + 1)
          if (Array.isArray(cleaned.enum)) enumValues.push(...cleaned.enum)
          else allEnum = false
          merged = mergeNodes(merged, cleaned)
        }
        if (allEnum && enumValues.length > 0) merged.enum = [...new Set(enumValues)]
        node = mergeNodes(merged, node)
      }
    }
  }

  for (const drop of ['$schema', '$id', '$comment', '$defs', 'definitions', 'examples', 'const']) {
    if (drop === 'const' && Object.hasOwn(node, 'const') && !Array.isArray(node.enum)) {
      node.enum = [node.const]
    }
    delete node[drop]
  }

  if (Array.isArray(node.type)) {
    const filtered = node.type.filter(t => typeof t === 'string' && t !== 'null')
    node.type = filtered[0] ?? 'string'
  }

  if (node.type === 'json') {
    delete node.type
  }

  if (node.type === 'array') {
    node.items = isRecord(node.items)
      ? cleanNode(node.items, defs, seen, depth + 1)
      : { type: 'string' }
  }

  if (node.type === 'object' || isRecord(node.properties)) {
    node.type = 'object'
    const props = {}
    const req = new Set(Array.isArray(node.required) ? node.required.filter(k => typeof k === 'string') : [])
    if (isRecord(node.properties)) {
      for (const [key, value] of Object.entries(node.properties)) {
        if (!isRecord(value)) continue
        if (value.required === true) req.add(key)
        const copy = { ...value }
        delete copy.required
        props[key] = cleanNode(copy, defs, seen, depth + 1)
      }
    }
    node.properties = props
    const validRequired = [...req].filter(k => Object.hasOwn(props, k))
    if (validRequired.length > 0) node.required = validRequired
    else delete node.required
    if (typeof node.additionalProperties !== 'boolean') delete node.additionalProperties
  }

  if (typeof node.description === 'string' && node.description.length > 600) {
    node.description = node.description.slice(0, 597) + '...'
  }

  return node
}

/**
 * Sanitize any JSON Schema so it works cleanly across Gemini Web, Claude, ChatGPT, Cursor, and local MCP hosts.
 */
export function sanitizeToolInputSchema(raw) {
  if (!isRecord(raw)) {
    return { type: 'object', properties: {} }
  }
  const defs = {
    ...(isRecord(raw.$defs) ? raw.$defs : {}),
    ...(isRecord(raw.definitions) ? raw.definitions : {}),
  }
  const isJsonSchemaObject = raw.type === 'object' && (raw.properties === undefined || isRecord(raw.properties))
  const root = isJsonSchemaObject ? raw : { type: 'object', properties: raw }
  const cleaned = cleanNode(root, defs, new Set(), 0)
  return {
    type: 'object',
    properties: isRecord(cleaned.properties) ? cleaned.properties : {},
    ...(Array.isArray(cleaned.required) && cleaned.required.length > 0 ? { required: cleaned.required } : {}),
    ...(typeof cleaned.additionalProperties === 'boolean' ? { additionalProperties: cleaned.additionalProperties } : {}),
  }
}
