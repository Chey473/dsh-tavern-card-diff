import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { createStore } from './store.mjs'
import { createResourceTracker } from './history-resources.mjs'

export async function openHistoryRuntime({ dataRoot, legacyDir, tavern, config = {}, isolated = false }) {
  const storage = isolated ? {
    dir: legacyDir,
    host: {
      readIndex: () => tavern.readPluginData(),
      saveIndex: data => tavern.savePluginData({ data }),
    },
  } : await (await import('./history-migration.mjs')).openHistoryStorage({ dataRoot, legacyDir })
  if (storage.migration?.status === 'failed') throw new Error('历史迁移未完成，已停止写入。' + storage.migration.message)
  const ids = new Map()
  // ponytail: 检查索引替换或原地改写。多进程强一致需由宿主提供排他锁。
  let lastStamp
  let indexTail = Promise.resolve()
  function serial(fn) {
    const next = indexTail.then(fn)
    indexTail = next.catch(() => {})
    return next
  }
  async function stamp() {
    try {
      const stat = await lstat(path.join(storage.dir, 'index.json'), { bigint: true })
      if (!stat.isFile()) throw new Error('历史索引不是普通文件')
      return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }
  async function checkStamp() {
    if (lastStamp !== undefined && lastStamp !== await stamp()) {
      throw new Error('其他程序改写了历史索引，已停止写入，请退出其他实例并重启')
    }
  }
  const verifyWrite = () => serial(checkStamp)
  const store = createStore({
    dir: storage.dir,
    host: isolated ? storage.host : {
      verifyWrite,
      readIndex: () => serial(async () => {
        const before = await stamp()
        const index = await storage.host.readIndex()
        if (lastStamp === undefined) lastStamp = before
        await checkStamp()
        for (const [card, id] of Object.entries(index?.cardIdentities ?? {})) {
          if (typeof id === 'string' && id && !ids.has(card)) ids.set(card, id)
        }
        return index
      }),
      saveIndex: index => serial(async () => {
        await checkStamp()
        const cardIdentities = Object.fromEntries([...ids].filter(([card]) => Object.hasOwn(index.cards, card)))
        await storage.host.saveIndex({ ...index, cardIdentities })
        lastStamp = await stamp()
      }),
    },
    checkpointEvery: config.checkpointEvery ?? 20,
    budgetBytes: config.historyBudgetBytes,
    deferBodies: config.historyLazyRead !== false,
    keepPerCard: config.keepPerCard,
    ...(typeof config.now === 'function' ? { now: config.now } : {}),
  })
  await store.load()
  const tracker = isolated ? null : createResourceTracker({ dataRoot, store, tavern, ids })
  return { store, tracker, migration: storage.migration, observationCacheDir: path.join(storage.dir, '.observations') }
}
