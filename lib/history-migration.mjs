import { link, lstat, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { SCHEMA_VERSION } from './store.mjs'

const exists = async file => { try { await lstat(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
const inside = (root, target) => { const rel = path.relative(root, target); return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) }
const hash = data => createHash('sha256').update(data).digest('hex')
const digestPattern = /^[a-f0-9]{64}$/

const hasEntry = async folder => {
  try {
    const info = await lstat(folder)
    return info.isDirectory() && (await readdir(folder)).length > 0
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

// Keep the legacy layout probe identical to the optional card-diff adapter.
// An empty first candidate is not evidence that the old store is absent.
export async function resolveLegacyDir(dataRoot, explicit) {
  if (explicit !== undefined) return explicit
  const root = path.resolve(dataRoot)
  const candidates = [
    path.join(root, 'card-diff'),
    path.join(path.dirname(root), 'card-diff'),
    path.join(path.dirname(path.dirname(root)), 'card-diff'),
  ]
  for (const candidate of candidates) {
    try {
      const info = await lstat(candidate)
      if (!info.isDirectory()) continue
      const settings = await lstat(path.join(candidate, 'settings.json')).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (settings?.isFile() || await hasEntry(path.join(candidate, 'history')) || await hasEntry(path.join(candidate, 'backups'))) return candidate
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return candidates[0]
}

async function safePath(target) {
  const resolved = path.resolve(target), parsed = path.parse(resolved)
  let current = parsed.root
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error('拒绝符号链接路径：' + current) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return resolved
}

async function ordinaryFile(file) {
  const info = await lstat(file)
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('拒绝迁移非普通文件：' + file)
  return readFile(file)
}

async function atomicWrite(file, data, exclusive = false) {
  const temp = file + '.tmp-' + randomUUID()
  await writeFile(temp, data, { flag: 'wx' })
  try {
    if (exclusive) { await link(temp, file); await unlink(temp) }
    else await rename(temp, file)
  } catch (error) { await unlink(temp).catch(() => {}); throw error }
}

export async function openHistoryStorage({ dataRoot, legacyDir } = {}) {
  if (!dataRoot) throw new TypeError('dataRoot is required')
  const root = await safePath(dataRoot), dir = path.resolve(root, 'card-history'), legacy = await safePath(await resolveLegacyDir(dataRoot, legacyDir))
  if (inside(dir, legacy) || inside(legacy, dir)) throw new Error('历史目录路径重叠')
  const indexPath = path.join(dir, 'index.json'), markerPath = path.join(dir, 'migration.json')
  const oldIndexPath = path.resolve(root, 'plugin-data', 'dsh-tavern-card-diff.json')
  await safePath(path.dirname(oldIndexPath)); await safePath(dir)

  let index = null, readonly = false, failure = ''
  const migration = { status: 'none', message: '' }
  const host = {
    async readIndex() {
      if (failure) throw new Error(failure)
      if (readonly) return index
      try { return JSON.parse(await ordinaryFile(indexPath)) }
      catch (error) { if (error.code === 'ENOENT') return null; throw error }
    },
    async saveIndex(data) {
      const current = await host.readIndex()
      if (readonly || current?.schemaVersion > SCHEMA_VERSION) throw new Error('历史处于只读状态，不写入索引')
      if (!data || !Number.isInteger(data.schemaVersion) || data.schemaVersion < 1 || data.schemaVersion > SCHEMA_VERSION) throw new Error('拒绝写入未知 schema')
      await safePath(indexPath); await mkdir(dir, { recursive: true }); await safePath(dir)
      await atomicWrite(indexPath, JSON.stringify(data))
    },
  }
  const sourceFor = relative => path.resolve(legacy, ...relative.split('/'))
  const targetFor = relative => path.resolve(dir, ...relative.split('/'))
  const allowedRelative = relative => new RegExp('^history/[A-Za-z0-9_.-]+-[a-f0-9]{8}/log[.]jsonl$').test(relative)
    || new RegExp('^backups/index-v[1-9][0-9]*[.]json$').test(relative)
    || relative === 'settings.json'
  const validateMarker = marker => {
    if (!marker || marker.schemaVersion !== 1 || !Array.isArray(marker.files) || !marker.index
      || !Number.isInteger(marker.index.schemaVersion) || marker.index.schemaVersion < 1 || marker.index.schemaVersion > SCHEMA_VERSION
      || !(marker.oldIndexDigest === null || digestPattern.test(marker.oldIndexDigest))
      || !(marker.settingsRecording === null || typeof marker.settingsRecording === 'boolean')) throw new Error('迁移清单格式无效')
    const seen = new Set()
    for (const file of marker.files) {
      if (!file || typeof file.relative !== 'string' || !allowedRelative(file.relative) || !digestPattern.test(file.digest) || seen.has(file.relative)) throw new Error('迁移清单路径、摘要或重复项无效')
      seen.add(file.relative)
    }
    const hasSettings = seen.has('settings.json')
    if (hasSettings !== (marker.settingsRecording !== null)) throw new Error('迁移清单设置镜像不匹配')
  }
  const verifyFile = async (file, marker, allowMissingSource) => {
    const source = sourceFor(file.relative), target = targetFor(file.relative)
    if (!inside(legacy, source) || !inside(dir, target)) throw new Error('迁移清单路径越界')
    await safePath(path.dirname(source)); await safePath(path.dirname(target))
    if (!await exists(target) || hash(await ordinaryFile(target)) !== file.digest) throw new Error('迁移目标校验失败：' + file.relative)
    if (await exists(source)) {
      const bytes = await ordinaryFile(source)
      if (hash(bytes) !== file.digest) throw new Error('迁移源校验失败：' + file.relative)
      if (file.relative === 'settings.json') {
        const settings = JSON.parse(bytes)
        if (settings?.v !== 1 || settings.recording !== marker.settingsRecording) throw new Error('旧设置镜像在迁移中发生变化')
      }
    } else if (!allowMissingSource || !await exists(target)) throw new Error('迁移源缺失：' + file.relative)
  }
  const pruneEmptyTree = async folder => {
    const info = await lstat(folder).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!info?.isDirectory()) return
    for (const name of await readdir(folder)) {
      const child = path.join(folder, name)
      const childInfo = await lstat(child)
      if (childInfo.isDirectory()) await pruneEmptyTree(child)
    }
    await rmdir(folder).catch(error => { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error })
  }
  const pruneEmptyLegacy = async () => {
    await pruneEmptyTree(path.join(legacy, 'history'))
    await pruneEmptyTree(path.join(legacy, 'backups'))
    await rmdir(legacy).catch(error => { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error })
  }

  const cleanCommitted = async marker => {
    validateMarker(marker)
    const published = JSON.parse(await ordinaryFile(indexPath))
    if (JSON.stringify(published) !== JSON.stringify(marker.index)) throw new Error('迁移清单与已发布索引不匹配')
    for (const file of marker.files) await verifyFile(file, marker, true)
    // 晚到迁移的 marker 没有接管旧索引摘要。旧索引可能来自仍在保留的旧安装，
    // 未纳入本次清单就不能删除，也不应阻断已经发布的新索引。
    if (marker.oldIndexDigest && await exists(oldIndexPath)) {
      const bytes = await ordinaryFile(oldIndexPath)
      if (hash(bytes) !== marker.oldIndexDigest) throw new Error('旧索引清理前复核失败')
    }
    for (const file of marker.files) {
      const source = sourceFor(file.relative)
      if (await exists(source)) await unlink(source)
    }
    if (marker.oldIndexDigest && await exists(oldIndexPath)) {
      if (hash(await ordinaryFile(oldIndexPath)) !== marker.oldIndexDigest) throw new Error('旧索引清理前复核失败')
      await unlink(oldIndexPath)
    }
    const folders = marker.files.filter(file => file.relative.startsWith('history/') || file.relative.startsWith('backups/')).map(file => path.dirname(sourceFor(file.relative)))
    for (const folder of [...new Set(folders)].sort((a, b) => b.length - a.length)) await rmdir(folder).catch(error => { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error })
    for (const folder of ['history', 'backups']) await pruneEmptyTree(path.join(legacy, folder))
    await unlink(markerPath)
    await rmdir(legacy).catch(error => { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error })
  }

  const copyExistingMigration = async marker => {
    validateMarker(marker)
    for (const file of marker.files) {
      const source = sourceFor(file.relative), target = targetFor(file.relative)
      if (!await exists(target)) {
        if (!await exists(source)) throw new Error('迁移源缺失：' + file.relative)
        if (hash(await ordinaryFile(source)) !== file.digest) throw new Error('迁移源校验失败：' + file.relative)
      }
      if (await exists(target) && hash(await ordinaryFile(target)) !== file.digest) throw new Error('迁移目标内容冲突：' + file.relative)
    }
    for (const file of marker.files) {
      const source = sourceFor(file.relative), target = targetFor(file.relative)
      if (await exists(target)) continue
      await mkdir(path.dirname(target), { recursive: true }); await safePath(path.dirname(target))
      const temp = target + '.migration-' + randomUUID()
      await writeFile(temp, await ordinaryFile(source), { flag: 'wx' })
      if (hash(await ordinaryFile(temp)) !== file.digest) { await unlink(temp); throw new Error('复制校验失败：' + file.relative) }
      try { await link(temp, target) } finally { await unlink(temp).catch(() => {}) }
    }
    await cleanCommitted(marker)
  }

  const migrateLateHistory = async () => {
    const files = [], conflicts = [], historyRoot = path.join(legacy, 'history')
    if (!await exists(historyRoot)) return false
    const walk = async (folder, relative) => {
      const info = await lstat(folder)
      if (info.isSymbolicLink()) throw new Error('拒绝迁移符号链接：' + relative)
      if (info.isDirectory()) { for (const name of await readdir(folder)) await walk(path.join(folder, name), relative + '/' + name); return }
      if (!info.isFile() || !allowedRelative(relative) || relative === 'settings.json') throw new Error('旧历史含未识别文件，保留原数据：' + relative)
      const file = { relative, digest: hash(await ordinaryFile(folder)) }
      const target = targetFor(relative)
      if (await exists(target)) {
        if (hash(await ordinaryFile(target)) === file.digest) files.push(file)
        else conflicts.push(relative)
      } else files.push(file)
    }
    await walk(historyRoot, 'history')
    if (!files.length) {
      if (conflicts.length) migration.message = '旧历史存在内容冲突，已保留源文件：' + conflicts.join(', ')
      else await pruneEmptyLegacy()
      return false
    }
    const marker = { schemaVersion: 1, files, oldIndexDigest: null, settingsRecording: null, index }
    validateMarker(marker)
    for (const file of marker.files) {
      const source = sourceFor(file.relative), target = targetFor(file.relative)
      if (!await exists(source)) throw new Error('迁移源在发布前缺失：' + file.relative)
      if (await exists(target) && hash(await ordinaryFile(target)) !== file.digest) throw new Error('迁移目标内容冲突：' + file.relative)
    }
    await mkdir(dir, { recursive: true }); await safePath(dir)
    await atomicWrite(markerPath, JSON.stringify(marker), true)
    await copyExistingMigration(marker)
    if (conflicts.length) migration.message = '部分旧历史因同名内容冲突保留源文件：' + conflicts.join(', ')
    return true
  }

  try {
    if (await exists(indexPath)) {
      index = JSON.parse(await ordinaryFile(indexPath))
      if (!Number.isInteger(index?.schemaVersion) || index.schemaVersion < 1) throw new Error('共享索引格式无法解释')
      if (index.schemaVersion > SCHEMA_VERSION) { readonly = true; migration.status = 'readonly'; migration.message = '发现未来 schema，已冻结只读' }
      else if (await exists(markerPath)) { await copyExistingMigration(JSON.parse(await ordinaryFile(markerPath))); migration.status = 'done' }
      else if (await migrateLateHistory()) migration.status = 'done'
      else migration.status = 'existing'
    } else {
      const oldIndexBytes = await exists(oldIndexPath) ? await ordinaryFile(oldIndexPath) : null
      const oldIndex = oldIndexBytes ? JSON.parse(oldIndexBytes) : null
      if (oldIndex && (!Number.isInteger(oldIndex.schemaVersion) || oldIndex.schemaVersion < 1)) throw new Error('旧索引格式无法解释')
      if (oldIndex?.schemaVersion > SCHEMA_VERSION) {
        index = oldIndex; readonly = true; migration.status = 'readonly'; migration.message = '旧索引属于未来 schema，保留原数据并冻结只读'
      } else {
        let marker
        if (await exists(markerPath)) marker = JSON.parse(await ordinaryFile(markerPath))
        else {
          const files = [], historyRoot = path.join(legacy, 'history')
          if (await exists(historyRoot)) {
            const walk = async (folder, relative) => {
              const info = await lstat(folder)
              if (info.isSymbolicLink()) throw new Error('拒绝迁移符号链接：' + relative)
              if (info.isDirectory()) { for (const name of await readdir(folder)) await walk(path.join(folder, name), relative + '/' + name); return }
              if (!info.isFile() || !allowedRelative(relative) || relative === 'settings.json') throw new Error('旧历史含未识别文件，保留原数据：' + relative)
              files.push({ relative, digest: hash(await ordinaryFile(folder)) })
            }
            await walk(historyRoot, 'history')
          }
          const backupsRoot = path.join(legacy, 'backups')
          if (await exists(backupsRoot)) {
            await safePath(backupsRoot)
            for (const name of await readdir(backupsRoot)) {
              const match = /^index-v([1-9][0-9]*)[.]json$/.exec(name)
              if (!match) continue
              const relative = 'backups/' + name, bytes = await ordinaryFile(path.join(backupsRoot, name))
              const backup = JSON.parse(bytes), version = Number(match[1])
              if (backup?.schemaVersion !== version || version > SCHEMA_VERSION) throw new Error('旧索引备份格式无法安全迁移：' + relative)
              files.push({ relative, digest: hash(bytes) })
            }
          }
          const mirrorPath = path.join(legacy, 'settings.json')
          let mirror = null
          if (await exists(mirrorPath)) {
            const bytes = await ordinaryFile(mirrorPath); mirror = JSON.parse(bytes)
            if (mirror?.v !== 1 || typeof mirror.recording !== 'boolean') throw new Error('旧设置镜像格式无法解释')
            files.push({ relative: 'settings.json', digest: hash(bytes) })
          }
          if (!oldIndexBytes && !files.length) {
            await pruneEmptyLegacy()
            migration.status = 'none'
          }
          else {
            const migratedIndex = oldIndex ? { ...oldIndex } : { schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }
            if (mirror && oldIndex?.settings?.recording === undefined) {
              migratedIndex.settings = { ...migratedIndex.settings, recording: mirror.recording }
            }
            marker = { schemaVersion: 1, files, oldIndexDigest: oldIndexBytes ? hash(oldIndexBytes) : null, settingsRecording: mirror?.recording ?? null, index: migratedIndex }
            validateMarker(marker)
            await mkdir(dir, { recursive: true }); await safePath(dir)
            await atomicWrite(markerPath, JSON.stringify(marker), true)
          }
        }
        if (marker) {
          validateMarker(marker)
          if (oldIndexBytes) {
            const expectedIndex = marker.settingsRecording !== null && oldIndex.settings?.recording === undefined
              ? { ...oldIndex, settings: { ...oldIndex.settings, recording: marker.settingsRecording } } : oldIndex
            if (marker.oldIndexDigest !== hash(oldIndexBytes) || JSON.stringify(expectedIndex) !== JSON.stringify(marker.index)) throw new Error('旧索引与迁移清单不一致')
          } else if (marker.oldIndexDigest !== null) throw new Error('迁移清单引用的旧索引缺失')
          for (const file of marker.files) {
            const source = sourceFor(file.relative), target = targetFor(file.relative)
            await safePath(path.dirname(source)); await safePath(path.dirname(target))
            if (!await exists(source)) throw new Error('迁移源在索引发布前缺失：' + file.relative)
            if (hash(await ordinaryFile(source)) !== file.digest) throw new Error('迁移源在复制前发生变化：' + file.relative)
            if (file.relative === 'settings.json') {
              const settings = JSON.parse(await ordinaryFile(source))
              if (settings?.v !== 1 || settings.recording !== marker.settingsRecording) throw new Error('旧设置镜像在迁移中发生变化')
            }
            await mkdir(path.dirname(target), { recursive: true }); await safePath(path.dirname(target))
            if (await exists(target)) {
              if (hash(await ordinaryFile(target)) !== file.digest) throw new Error('目标内容冲突：' + file.relative)
            } else {
              const temp = target + '.migration-' + randomUUID()
              await writeFile(temp, await ordinaryFile(source), { flag: 'wx' })
              if (hash(await ordinaryFile(temp)) !== file.digest) { await unlink(temp); throw new Error('复制校验失败：' + file.relative) }
              try { await link(temp, target) } finally { await unlink(temp).catch(() => {}) }
            }
          }
          for (const file of marker.files) await verifyFile(file, marker, false)
          if (marker.oldIndexDigest) {
            if (!await exists(oldIndexPath) || hash(await ordinaryFile(oldIndexPath)) !== marker.oldIndexDigest) throw new Error('旧索引在迁移中发生变化')
          } else if (await exists(oldIndexPath)) throw new Error('迁移期间出现了新的旧索引')
          await safePath(indexPath)
          if (!await exists(indexPath)) await atomicWrite(indexPath, JSON.stringify(marker.index), true)
          else if (JSON.stringify(JSON.parse(await readFile(indexPath, 'utf8'))) !== JSON.stringify(marker.index)) throw new Error('已有共享索引与迁移清单冲突')
          index = marker.index
          await cleanCommitted(marker)
          migration.status = 'done'
        }
      }
    }
  } catch (error) {
    failure = String(error?.message || error); migration.status = 'failed'; migration.message = failure; readonly = true; index = null
  }
  return { dir, host, migration }
}
