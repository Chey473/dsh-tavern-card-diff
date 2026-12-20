import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { openHistoryStorage } from '../lib/history-migration.mjs'
import { SCHEMA_VERSION, shardOf } from '../lib/store.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const oldIndexPath = root => path.join(root, 'plugin-data', 'dsh-tavern-card-diff.json')
const putOldIndex = async (root, index) => {
  await mkdir(path.dirname(oldIndexPath(root)), { recursive: true })
  await writeFile(oldIndexPath(root), JSON.stringify(index))
}
const baseLine = card => JSON.stringify({
  type: 'baseline', card, seq: 0, at: '2026-01-01T00:00:00.000Z', revision: 'r1', origin: 'startup', body: { name: 'A' },
}) + '\n'

test('晚到迁移不接管旧插件索引，已发布共享索引仍可启动', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workshop-late-index-'))
  const dataRoot = path.join(root, 'data'), legacyDir = path.join(root, 'legacy')
  const card = '/cards/late-with-old-index.json'
  const relative = 'history/' + shardOf(card) + '/log.jsonl'
  const oldLog = path.join(legacyDir, ...relative.split('/'))
  const line = baseLine(card)
  const oldIndex = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: { '/cards/legacy.json': { name: 'legacy' } } }
  const oldBytes = Buffer.from(JSON.stringify(oldIndex))
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(path.dirname(oldLog), { recursive: true })
  await writeFile(oldLog, line)
  await putOldIndex(dataRoot, oldIndex)
  const dir = path.join(dataRoot, 'card-history')
  const current = { schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'index.json'), JSON.stringify(current))

  const opened = await openHistoryStorage({ dataRoot, legacyDir })
  assert.equal(opened.migration.status, 'done')
  assert.deepEqual(await opened.host.readIndex(), current)
  assert.equal(await readFile(path.join(dir, relative), 'utf8'), line)
  await assert.rejects(readFile(oldLog), { code: 'ENOENT' })
  assert.deepEqual(await readFile(oldIndexPath(dataRoot)), oldBytes, '未纳入 marker 的旧索引必须保留')
  await assert.rejects(readFile(path.join(dir, 'migration.json')), { code: 'ENOENT' })
})

test('marker 接管旧索引时逐字节复核，摘要变化保留源、目标和 marker', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workshop-owned-index-'))
  const dataRoot = path.join(root, 'data'), legacyDir = path.join(root, 'legacy')
  const dir = path.join(dataRoot, 'card-history'), relative = 'settings.json'
  const mirror = JSON.stringify({ v: 1, recording: false })
  const index = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: {} }
  const oldIndex = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: { '/cards/old.json': { name: 'old' } } }
  const marker = {
    schemaVersion: 1,
    files: [{ relative, digest: hash(Buffer.from(mirror)) }],
    oldIndexDigest: hash(Buffer.from(JSON.stringify({ ...oldIndex, changed: true }))),
    settingsRecording: false,
    index,
  }
  t.after(() => rm(root, { recursive: true, force: true }))

  await putOldIndex(dataRoot, oldIndex)
  await mkdir(dir, { recursive: true })
  await mkdir(legacyDir, { recursive: true })
  await writeFile(path.join(dir, 'index.json'), JSON.stringify(index))
  await writeFile(path.join(dir, 'migration.json'), JSON.stringify(marker))
  await writeFile(path.join(legacyDir, relative), mirror)

  const opened = await openHistoryStorage({ dataRoot, legacyDir })
  assert.equal(opened.migration.status, 'failed')
  assert.match(opened.migration.message, /旧索引清理前复核失败/)
  assert.equal(await readFile(oldIndexPath(dataRoot), 'utf8'), JSON.stringify(oldIndex))
  assert.equal(await readFile(path.join(legacyDir, relative), 'utf8'), mirror)
  assert.equal(await readFile(path.join(dir, relative), 'utf8'), mirror)
  assert.equal(await readFile(path.join(dir, 'migration.json'), 'utf8'), JSON.stringify(marker))
})

test('旧目录只有空历史目录时自动回收目录，不创建迁移阻断', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workshop-empty-legacy-'))
  const dataRoot = path.join(root, 'data'), legacyDir = path.join(root, 'legacy')
  const dir = path.join(dataRoot, 'card-history')
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(path.join(dir), { recursive: true })
  await writeFile(path.join(dir, 'index.json'), JSON.stringify({ schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }))
  await mkdir(path.join(legacyDir, 'history', 'empty-shard'), { recursive: true })
  await mkdir(path.join(legacyDir, 'backups', 'empty'), { recursive: true })

  const opened = await openHistoryStorage({ dataRoot, legacyDir })
  assert.equal(opened.migration.status, 'existing')
  await assert.rejects(readFile(legacyDir), { code: 'ENOENT' })
})

test('旧目录兼容探测跳过空的首候选并接管有内容的同级候选', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workshop-legacy-probe-'))
  const dataRoot = path.join(root, 'profile-data', 'tavern', 'data')
  const emptyCandidate = path.join(dataRoot, 'card-diff')
  const legacyDir = path.join(path.dirname(dataRoot), 'card-diff')
  const card = '/cards/probe.json'
  const relative = 'history/' + shardOf(card) + '/log.jsonl'
  const line = baseLine(card)
  t.after(() => rm(root, { recursive: true, force: true }))

  await mkdir(emptyCandidate, { recursive: true })
  await mkdir(path.dirname(path.join(legacyDir, relative)), { recursive: true })
  await writeFile(path.join(legacyDir, relative), line)

  const opened = await openHistoryStorage({ dataRoot })
  assert.equal(opened.migration.status, 'done')
  assert.equal(await readFile(path.join(dataRoot, 'card-history', relative), 'utf8'), line)
  await assert.rejects(readFile(path.join(legacyDir, relative)), { code: 'ENOENT' })
})
