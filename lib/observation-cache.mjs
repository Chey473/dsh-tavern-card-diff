import { gzip, gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

export const OBSERVATION_SCHEMA_VERSION = 1

const clone = value => (value === undefined ? undefined : structuredClone(value))
const keyDigest = key => createHash('sha256').update(String(key)).digest('hex')
const fileOf = (dir, key) => path.join(dir, keyDigest(key) + '.json.gz')
const valid = value => value && typeof value === 'object' && !Array.isArray(value)
  && value.schemaVersion === OBSERVATION_SCHEMA_VERSION && typeof value.resourceKey === 'string'
  && typeof value.hash === 'string' && Object.hasOwn(value, 'snapshot')

/**
 * 可重建的工作版观测旁路。它只保存最近确认的正文，永远不参与历史预算、索引摘要或恢复版本。
 * 文件写入采用临时文件 + rename，损坏和缺失都按缓存未命中处理。
 */
export function createObservationCache({ dir, maxEntries = 32, now = () => new Date().toISOString() } = {}) {
  if (typeof dir !== 'string' || !dir) throw new TypeError('观测缓存需要目录')
  const memory = new Map()
  const writes = new Map()
  const limit = Math.max(1, Math.floor(Number(maxEntries) || 32))

  function remember(key, value) {
    if (memory.has(key)) memory.delete(key)
    memory.set(key, clone(value))
    while (memory.size > limit) memory.delete(memory.keys().next().value)
  }

  async function read(key) {
    const cached = memory.get(key)
    if (cached) {
      memory.delete(key)
      memory.set(key, cached)
      return clone(cached)
    }
    let bytes
    try { bytes = await readFile(fileOf(dir, key)) } catch (error) {
      if (error?.code === 'ENOENT') return null
      return null
    }
    try {
      const parsed = JSON.parse((await gunzipAsync(bytes)).toString('utf8'))
      if (!valid(parsed) || parsed.resourceKey !== key) return null
      const result = {
        resourceKey: parsed.resourceKey,
        hash: parsed.hash,
        revision: parsed.revision ?? null,
        snapshot: clone(parsed.snapshot),
      }
      remember(key, result)
      return clone(result)
    } catch { return null }
  }

  async function write(key, value) {
    if (typeof key !== 'string' || !key || !valid({ ...value, schemaVersion: OBSERVATION_SCHEMA_VERSION, resourceKey: key })) {
      throw new TypeError('无效观测缓存条目')
    }
    const item = {
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      resourceKey: key,
      hash: value.hash,
      revision: value.revision ?? null,
      snapshot: clone(value.snapshot),
      updatedAt: now(),
    }
    const previous = writes.get(key) || Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      await mkdir(dir, { recursive: true })
      const target = fileOf(dir, key)
      const temp = target + '.' + randomUUID() + '.tmp'
      try {
        const bytes = await gzipAsync(Buffer.from(JSON.stringify(item), 'utf8'))
        await writeFile(temp, bytes, { flag: 'wx' })
        await rename(temp, target)
        remember(key, { resourceKey: key, hash: item.hash, revision: item.revision, snapshot: item.snapshot })
      } finally { await unlink(temp).catch(() => {}) }
      return { ok: true, bytes: (await readFile(target)).byteLength }
    })
    const queued = next.catch(() => {})
    writes.set(key, queued)
    try { return await next } finally {
      if (writes.get(key) === queued) writes.delete(key)
    }
  }

  async function flush() {
    await Promise.all([...writes.values()])
  }

  function clearMemory() { memory.clear() }

  return {
    read,
    write,
    flush,
    clearMemory,
    pathOf: key => fileOf(dir, key),
    stats: () => ({ entries: memory.size, limit, directory: dir }),
  }
}
