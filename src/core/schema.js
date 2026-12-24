const UNSUPPORTED_SCHEMA_KEYS = [
  '$schema',
  '$id',
  '$comment',
  '$defs',
  'definitions',
  'examples',
  'const',
  'additionalProperties',
  'unevaluatedProperties',
  'patternProperties',
  'prefixItems',
  'not',
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
]

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveRef(ref, rootDoc, defs, seen) {
  if (typeof ref !== 'string' || seen.has(ref)) return null
  if (ref === '#') return isRecord(rootDoc) ? rootDoc : null
  if (!ref.startsWith('#/')) return null

  const segments = ref.slice(2).split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'))
  if ((segments[0] === '$defs' || segments[0] === 'definitions') && segments.length === 2) {
    if (isRecord(defs[segments[1]])) return defs[segments[1]]
  }

  let cur = rootDoc
  for (const seg of segments) {
    if (!isRecord(cur) && !Array.isArray(cur)) return null
    cur = cur[seg]
  }
  return isRecord(cur) ? cur : null
}

function mergeNodes(base, extra, { intersectRequired = false } = {}) {
  const out = { ...base, ...extra }
  if (isRecord(base.properties) && isRecord(extra.properties)) {
    out.properties = { ...base.properties, ...extra.properties }
  }
  const baseReq = Array.isArray(base.required) ? base.required.filter(k => typeof k === 'string') : null
  const extraReq = Array.isArray(extra.required) ? extra.required.filter(k => typeof k === 'string') : null

  if (intersectRequired) {
    if (baseReq && extraReq) {
      const extraSet = new Set(extraReq)
      const shared = baseReq.filter(k => extraSet.has(k))
      if (shared.length > 0) out.required = shared
      else delete out.required
    } else {
      delete out.required
    }
  } else if (baseReq || extraReq) {
    const req = new Set([...(baseReq || []), ...(extraReq || [])])
    if (req.size > 0) out.required = [...req]
    else delete out.required
  }
  return out
}

function inferPrimitiveType(val) {
  if (typeof val === 'string') return 'string'
  if (typeof val === 'boolean') return 'boolean'
  if (typeof val === 'number') return Number.isInteger(val) ? 'integer' : 'number'
  return 'string'
}

function cleanNode(raw, rootDoc, defs, seen, depth) {
  if (!isRecord(raw) || depth > 10) return { type: 'object', properties: {} }
  let node = { ...raw }

  if (typeof node.$ref === 'string') {
    const ref = node.$ref
    delete node.$ref
    const target = resolveRef(ref, rootDoc, defs, seen)
    if (target) {
      const nextSeen = new Set(seen)
      nextSeen.add(ref)
      node = mergeNodes(cleanNode(target, rootDoc, defs, nextSeen, depth + 1), node)
    } else if (!node.type) {
      node = { type: 'object', properties: {}, ...node }
    }
  }

  if (Array.isArray(node.allOf)) {
    const items = node.allOf
    delete node.allOf
    for (const part of items) {
      if (isRecord(part)) node = mergeNodes(node, cleanNode(part, rootDoc, defs, seen, depth + 1))
    }
  }

  for (const combinator of ['anyOf', 'oneOf']) {
    if (Array.isArray(node[combinator])) {
      const branches = node[combinator].filter(isRecord)
      delete node[combinator]
      const nonNull = branches.filter(b => b.type !== 'null')
      if (nonNull.length === 0) {
        if (!node.type) node.type = 'string'
      } else if (nonNull.length === 1) {
        node = mergeNodes(cleanNode(nonNull[0], rootDoc, defs, seen, depth + 1), node)
      } else {
        const cleanedBranches = nonNull.map(b => cleanNode(b, rootDoc, defs, seen, depth + 1))
        let merged = cleanedBranches[0]
        const enumValues = Array.isArray(merged.enum) ? [...merged.enum] : []
        let allEnum = Array.isArray(merged.enum)

        for (let i = 1; i < cleanedBranches.length; i++) {
          const cur = cleanedBranches[i]
          if (Array.isArray(cur.enum)) enumValues.push(...cur.enum)
          else allEnum = false
          merged = mergeNodes(merged, cur, { intersectRequired: true })
        }

        // Prevent mixing incompatible type-specific keywords when branches have distinct types
        const distinctTypes = new Set(cleanedBranches.map(b => b.type).filter(Boolean))
        if (distinctTypes.size > 1) {
          if (distinctTypes.has('object') && !cleanedBranches.every(b => b.type === 'object')) {
            delete merged.properties
            delete merged.required
            merged.type = 'string'
          } else if (distinctTypes.has('array') && !cleanedBranches.every(b => b.type === 'array')) {
            delete merged.items
            merged.type = 'string'
          }
        }

        if (allEnum && enumValues.length > 0) {
          merged.enum = [...new Set(enumValues)]
        }
        node = mergeNodes(merged, node)
      }
    }
  }

  if (Object.hasOwn(node, 'const') && !Array.isArray(node.enum)) {
    node.enum = [node.const]
    if (!node.type) node.type = inferPrimitiveType(node.const)
  }

  for (const drop of UNSUPPORTED_SCHEMA_KEYS) {
    delete node[drop]
  }

  if (Array.isArray(node.type)) {
    const filtered = node.type.filter(t => typeof t === 'string' && t !== 'null')
    node.type = filtered[0] ?? 'string'
  }

  if (node.type === 'json' || node.type === 'null') {
    node.type = 'string'
  }

  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const nonNullEnums = node.enum.filter(v => v !== null && v !== undefined)
    if (nonNullEnums.length === 0) {
      delete node.enum
      if (!node.type) node.type = 'string'
    } else {
      const types = new Set(nonNullEnums.map(inferPrimitiveType))
      if (types.size === 1) {
        node.enum = nonNullEnums
        if (!node.type) node.type = [...types][0]
      } else {
        node.enum = nonNullEnums.map(v => String(v))
        node.type = 'string'
      }
    }
  }

  if (node.type === 'array') {
    if (isRecord(node.items)) {
      node.items = cleanNode(node.items, rootDoc, defs, seen, depth + 1)
    } else if (Array.isArray(node.items) && node.items.length > 0) {
      const firstRec = node.items.find(isRecord)
      node.items = firstRec ? cleanNode(firstRec, rootDoc, defs, seen, depth + 1) : { type: 'string' }
    } else {
      node.items = { type: 'string' }
    }
    delete node.properties
    delete node.required
  } else if (node.type === 'object' || isRecord(node.properties)) {
    node.type = 'object'
    delete node.items
    const props = {}
    const req = new Set(Array.isArray(node.required) ? node.required.filter(k => typeof k === 'string') : [])
    if (isRecord(node.properties)) {
      for (const [key, value] of Object.entries(node.properties)) {
        if (!isRecord(value)) continue
        if (value.required === true) req.add(key)
        const copy = { ...value }
        delete copy.required
        props[key] = cleanNode(copy, rootDoc, defs, seen, depth + 1)
      }
    }
    node.properties = props
    const validRequired = [...req].filter(k => Object.hasOwn(props, k))
    if (validRequired.length > 0) node.required = validRequired
    else delete node.required
  } else if (!node.type) {
    node.type = 'string'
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
  const looksLikeRootSchema = raw.type === 'object'
    || isRecord(raw.properties)
    || Array.isArray(raw.allOf)
    || Array.isArray(raw.anyOf)
    || Array.isArray(raw.oneOf)
    || typeof raw.$ref === 'string'

  const root = looksLikeRootSchema ? raw : { type: 'object', properties: raw }
  const cleaned = cleanNode(root, raw, defs, new Set(), 0)
  return {
    type: 'object',
    properties: isRecord(cleaned.properties) ? cleaned.properties : {},
    ...(Array.isArray(cleaned.required) && cleaned.required.length > 0 ? { required: cleaned.required } : {}),
  }
}
