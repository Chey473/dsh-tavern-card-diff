import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { openHistoryStorage } from '../lib/history-migration.mjs'
import { resolveLegacyDir } from '../lib/card-diff-adapter.mjs'
import { createStore, shardOf, SCHEMA_VERSION } from '../lib/store.mjs'

const temp = await mkdtemp(path.join(os.tmpdir(), 'history-migration-'))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const oldIndexPath = root => path.join(root, 'plugin-data', 'dsh-tavern-card-diff.json')
const putOldIndex = async (root, index) => { await mkdir(path.dirname(oldIndexPath(root)), { recursive: true }); await writeFile(oldIndexPath(root), JSON.stringify(index)) }
const baseLine = card => JSON.stringify({ type: 'baseline', card, seq: 0, at: '2026-01-01T00:00:00.000Z', revision: 'r1', origin: 'startup', body: { name: 'A' } }) + String.fromCharCode(10)

try {
  // 默认探测会跳过 dataRoot 下的空 card-diff，找到其父目录的旧历史。
  {
    const dataRoot = path.join(temp, 'candidate', 'data')
    const nearest = path.join(dataRoot, 'card-diff'), legacyDir = path.join(path.dirname(dataRoot), 'card-diff')
    const card = '/cards/candidate.json', oldLog = path.join(legacyDir, 'history', shardOf(card), 'log.jsonl')
    await mkdir(nearest, { recursive: true }); await mkdir(path.dirname(oldLog), { recursive: true })
    const line = baseLine(card); await writeFile(oldLog, line)
    const opened = await openHistoryStorage({ dataRoot, legacyDir: await resolveLegacyDir(dataRoot) })
    assert.equal(opened.migration.status, 'done')
    assert.equal(await readFile(path.join(opened.dir, 'history', shardOf(card), 'log.jsonl'), 'utf8'), line)
    await assert.rejects(readFile(oldLog), { code: 'ENOENT' })
  }

  // Existing current index plus a history shard migrates, then store.load can replay it.
  {
    const dataRoot = path.join(temp, 'current-data'), legacyDir = path.join(temp, 'current-legacy')
    const card = '/cards/a.json', shard = shardOf(card), oldLog = path.join(legacyDir, 'history', shard, 'log.jsonl')
    await mkdir(path.dirname(oldLog), { recursive: true })
    const line = baseLine(card); await writeFile(oldLog, line)
    const oldIndex = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: { [card]: { name: 'A' } } }
    await putOldIndex(dataRoot, oldIndex)

    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.equal(opened.dir, path.join(dataRoot, 'card-history'))
    assert.deepEqual(await opened.host.readIndex(), oldIndex)
    assert.equal(await readFile(path.join(opened.dir, 'history', shard, 'log.jsonl'), 'utf8'), line)
    await assert.rejects(readFile(oldLog), { code: 'ENOENT' })
    await assert.rejects(readFile(oldIndexPath(dataRoot)), { code: 'ENOENT' })
    const store = createStore({ dir: opened.dir, host: opened.host })
    await store.load()
    assert.equal(store.frozen, false)
    assert.equal(store.timeline(card).total, 0)
    const again = await openHistoryStorage({ dataRoot, legacyDir })
    assert.deepEqual(await again.host.readIndex(), JSON.parse(await readFile(path.join(opened.dir, 'index.json'), 'utf8')))
  }

  // An already-published current index must still import legacy shards that arrived from an older layout.
  {
    const dataRoot = path.join(temp, 'late-data'), legacyDir = path.join(temp, 'late-legacy')
    const card = '/cards/late.json', shard = shardOf(card), oldLog = path.join(legacyDir, 'history', shard, 'log.jsonl')
    const line = baseLine(card)
    await mkdir(path.dirname(oldLog), { recursive: true }); await writeFile(oldLog, line)
    const dir = path.join(dataRoot, 'card-history')
    await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'index.json'), JSON.stringify({ schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.equal(await readFile(path.join(dir, 'history', shard, 'log.jsonl'), 'utf8'), line)
    await assert.rejects(readFile(oldLog), { code: 'ENOENT' })
    const store = createStore({ dir, host: opened.host })
    await store.load()
    assert.equal(store.timeline(card).total, 0)
    assert.ok(store.summary().cards.some(item => item.card === card), 'replayed legacy baseline is visible after load')
  }

  // A late conflict keeps its source while unrelated legacy shards still migrate.
  {
    const dataRoot = path.join(temp, 'late-conflict-data'), legacyDir = path.join(temp, 'late-conflict-legacy')
    const conflictCard = '/cards/late-conflict.json', conflictShard = shardOf(conflictCard)
    const cleanCard = '/cards/late-clean.json', cleanShard = shardOf(cleanCard)
    const conflictLog = path.join(legacyDir, 'history', conflictShard, 'log.jsonl'), cleanLog = path.join(legacyDir, 'history', cleanShard, 'log.jsonl')
    const conflictSource = baseLine(conflictCard), conflictTarget = baseLine(conflictCard).replace('"name":"A"', '"name":"B"')
    const cleanSource = baseLine(cleanCard)
    await mkdir(path.dirname(conflictLog), { recursive: true }); await mkdir(path.dirname(cleanLog), { recursive: true })
    await writeFile(conflictLog, conflictSource); await writeFile(cleanLog, cleanSource)
    const dir = path.join(dataRoot, 'card-history')
    await mkdir(path.join(dir, 'history', conflictShard), { recursive: true })
    await writeFile(path.join(dir, 'history', conflictShard, 'log.jsonl'), conflictTarget)
    await writeFile(path.join(dir, 'index.json'), JSON.stringify({ schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.match(opened.migration.message, /冲突保留源文件/)
    assert.equal(await readFile(conflictLog, 'utf8'), conflictSource)
    assert.equal(await readFile(path.join(dir, 'history', conflictShard, 'log.jsonl'), 'utf8'), conflictTarget)
    assert.equal(await readFile(path.join(dir, 'history', cleanShard, 'log.jsonl'), 'utf8'), cleanSource)
    await assert.rejects(readFile(cleanLog), { code: 'ENOENT' })
    const store = createStore({ dir, host: opened.host })
    await store.load()
    assert.ok(store.summary().cards.some(item => item.card === cleanCard), 'unconflicted late history is visible after load')
  }

  // A conflict without any safe shard keeps the current index usable and preserves the source.
  {
    const dataRoot = path.join(temp, 'late-only-conflict-data'), legacyDir = path.join(temp, 'late-only-conflict-legacy')
    const card = '/cards/late-only-conflict.json', shard = shardOf(card), oldLog = path.join(legacyDir, 'history', shard, 'log.jsonl')
    const source = baseLine(card), target = source.replace('\"name\":\"A\"', '\"name\":\"B\"')
    await mkdir(path.dirname(oldLog), { recursive: true }); await writeFile(oldLog, source)
    const dir = path.join(dataRoot, 'card-history'), index = { schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }
    await mkdir(path.join(dir, 'history', shard), { recursive: true })
    await writeFile(path.join(dir, 'history', shard, 'log.jsonl'), target)
    await writeFile(path.join(dir, 'index.json'), JSON.stringify(index))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'existing')
    assert.match(opened.migration.message, /内容冲突/)
    assert.deepEqual(await opened.host.readIndex(), index)
    assert.equal(await readFile(oldLog, 'utf8'), source)
    assert.equal(await readFile(path.join(dir, 'history', shard, 'log.jsonl'), 'utf8'), target)
  }

  // A late migration marker can resume after the target copy was interrupted.
  {
    const dataRoot = path.join(temp, 'late-resume-data'), legacyDir = path.join(temp, 'late-resume-legacy')
    const card = '/cards/late-resume.json', shard = shardOf(card), relative = 'history/' + shard + '/log.jsonl'
    const oldLog = path.join(legacyDir, ...relative.split('/')), line = baseLine(card)
    await mkdir(path.dirname(oldLog), { recursive: true }); await writeFile(oldLog, line)
    const dir = path.join(dataRoot, 'card-history'), index = { schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }
    await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'index.json'), JSON.stringify(index))
    const marker = { schemaVersion: 1, files: [{ relative, digest: hash(Buffer.from(line)) }], oldIndexDigest: null, settingsRecording: null, index }
    await writeFile(path.join(dir, 'migration.json'), JSON.stringify(marker))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.equal(await readFile(path.join(dir, relative), 'utf8'), line)
    await assert.rejects(readFile(oldLog), { code: 'ENOENT' })
    await assert.rejects(readFile(path.join(dir, 'migration.json')), { code: 'ENOENT' })
  }

  // 晚到迁移不应因未纳入清单的旧插件索引存在而阻断启动或删除旧索引。
  {
    const dataRoot = path.join(temp, 'late-with-old-index-data'), legacyDir = path.join(temp, 'late-with-old-index-legacy')
    const card = '/cards/late-with-old-index.json', relative = 'history/' + shardOf(card) + '/log.jsonl'
    const oldLog = path.join(legacyDir, ...relative.split('/')), line = baseLine(card)
    const oldIndex = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: { '/cards/legacy.json': { name: 'legacy' } } }
    const oldBytes = Buffer.from(JSON.stringify(oldIndex))
    await mkdir(path.dirname(oldLog), { recursive: true }); await writeFile(oldLog, line); await putOldIndex(dataRoot, oldIndex)
    const dir = path.join(dataRoot, 'card-history'), current = { schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }
    await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'index.json'), JSON.stringify(current))

    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.deepEqual(await opened.host.readIndex(), current)
    assert.equal(await readFile(path.join(dir, relative), 'utf8'), line)
    await assert.rejects(readFile(oldLog), { code: 'ENOENT' })
    assert.deepEqual(await readFile(oldIndexPath(dataRoot)), oldBytes, '未纳入晚到清单的旧索引必须保留')
    await assert.rejects(readFile(path.join(dir, 'migration.json')), { code: 'ENOENT' })
  }

  // A marker that owns an old index still rejects a changed old index before deleting any source.
  {
    const dataRoot = path.join(temp, 'owned-old-index-data'), legacyDir = path.join(temp, 'owned-old-index-legacy')
    const dir = path.join(dataRoot, 'card-history'), relative = 'settings.json'
    const mirror = JSON.stringify({ v: 1, recording: false })
    const index = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: {} }
    const oldIndex = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: { '/cards/old.json': { name: 'old' } } }
    const mismatchedDigest = hash(Buffer.from(JSON.stringify({ ...oldIndex, changed: true })))
    const marker = { schemaVersion: 1, files: [{ relative, digest: hash(Buffer.from(mirror)) }], oldIndexDigest: mismatchedDigest, settingsRecording: false, index }
    await putOldIndex(dataRoot, oldIndex); await mkdir(dir, { recursive: true }); await mkdir(legacyDir, { recursive: true })
    await writeFile(path.join(dir, 'index.json'), JSON.stringify(index)); await writeFile(path.join(dir, 'migration.json'), JSON.stringify(marker)); await writeFile(path.join(legacyDir, relative), mirror)

    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'failed')
    assert.match(opened.migration.message, /旧索引清理前复核失败/)
    assert.equal(await readFile(oldIndexPath(dataRoot), 'utf8'), JSON.stringify(oldIndex))
    assert.equal(await readFile(path.join(legacyDir, relative), 'utf8'), mirror)
    assert.equal(await readFile(path.join(dir, 'migration.json'), 'utf8'), JSON.stringify(marker))
  }

  // A schema 1 migration marker left before publication resumes; store.load owns v1 backup/upgrade.
  {
    const dataRoot = path.join(temp, 'v1-data'), legacyDir = path.join(temp, 'v1-legacy')
    const card = '/cards/v1.json', relative = 'history/' + shardOf(card) + '/log.jsonl'
    const oldLog = path.join(legacyDir, ...relative.split('/')), line = baseLine(card)
    await mkdir(path.dirname(oldLog), { recursive: true }); await writeFile(oldLog, line)
    const oldIndex = { schemaVersion: 1, settings: { recording: false }, cards: { [card]: { name: 'A' } } }
    const oldBytes = Buffer.from(JSON.stringify(oldIndex)); await putOldIndex(dataRoot, oldIndex)
    const dir = path.join(dataRoot, 'card-history')
    await mkdir(path.join(dir, 'history', shardOf(card)), { recursive: true })
    await writeFile(path.join(dir, relative), line)
    const marker = { schemaVersion: 1, files: [{ relative, digest: hash(Buffer.from(line)) }], oldIndexDigest: hash(oldBytes), settingsRecording: null, index: oldIndex }
    await writeFile(path.join(dir, 'migration.json'), JSON.stringify(marker))

    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.deepEqual(await opened.host.readIndex(), oldIndex)
    await assert.rejects(readFile(path.join(dir, 'migration.json')), { code: 'ENOENT' })
    const store = createStore({ dir: opened.dir, host: opened.host })
    await store.load()
    assert.equal(store.frozen, false)
    const upgraded = JSON.parse(await readFile(path.join(dir, 'index.json'), 'utf8'))
    assert.equal(upgraded.schemaVersion, SCHEMA_VERSION)
    assert.equal(upgraded.migratedFrom.from, 1)
    assert.equal(upgraded.migratedFrom.backup, 'backups/index-v1.json')
    assert.equal(JSON.parse(await readFile(path.join(dir, 'backups', 'index-v1.json'), 'utf8')).schemaVersion, 1)
  }

  // 已发布索引，清理第一份旧文件后中断。重启须先核对所有目标，不能提前删除旧索引。
  for (const corrupt of [true, false]) {
    const dataRoot = path.join(temp, 'resume-' + corrupt), legacyDir = path.join(temp, 'resume-legacy-' + corrupt)
    const index = { schemaVersion: SCHEMA_VERSION, settings: { recording: false }, cards: {} }
    const dir = path.join(dataRoot, 'card-history')
    const mirror = JSON.stringify({ v: 1, recording: false })
    const marker = { schemaVersion: 1, files: [{ relative: 'settings.json', digest: hash(mirror) }],
      oldIndexDigest: hash(JSON.stringify(index)), settingsRecording: false, index }
    await putOldIndex(dataRoot, index)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'migration.json'), JSON.stringify(marker))
    await writeFile(path.join(dir, 'index.json'), JSON.stringify(index))
    await writeFile(path.join(dir, 'settings.json'), corrupt ? '{}' : mirror)
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    if (corrupt) {
      assert.equal(opened.migration.status, 'failed')
      assert.equal(await readFile(oldIndexPath(dataRoot), 'utf8'), JSON.stringify(index))
    } else {
      assert.equal(opened.migration.status, 'done')
      await assert.rejects(readFile(oldIndexPath(dataRoot)), { code: 'ENOENT' })
      await assert.rejects(readFile(path.join(dir, 'migration.json')), { code: 'ENOENT' })
    }
  }

  // A lone old mirror carries its false setting into the new index and is retired.
  {
    const dataRoot = path.join(temp, 'mirror-data'), legacyDir = path.join(temp, 'mirror-legacy')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(path.join(legacyDir, 'settings.json'), JSON.stringify({ v: 1, recording: false, at: '2026-01-01T00:00:00.000Z' }))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.equal((await opened.host.readIndex()).settings.recording, false)
    const mirror = JSON.stringify({ v: 1, recording: false, at: '2026-01-01T00:00:00.000Z' })
    assert.equal(await readFile(path.join(opened.dir, 'settings.json'), 'utf8'), mirror)
    const resumed = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(resumed.migration.status, 'existing')
    assert.equal(await readFile(path.join(resumed.dir, 'settings.json'), 'utf8'), mirror)
    await assert.rejects(readFile(path.join(legacyDir, 'settings.json')), { code: 'ENOENT' })
    await assert.rejects(readFile(legacyDir), { code: 'ENOENT' })
  }

  // A mirror still protects recording=false when the old index is missing.
  {
    const dataRoot = path.join(temp, 'mirror-history-data'), legacyDir = path.join(temp, 'mirror-history-legacy')
    const card = '/cards/mirror-history.json', shard = shardOf(card), oldLog = path.join(legacyDir, 'history', shard, 'log.jsonl')
    const mirror = { v: 1, recording: false, at: '2026-01-02T00:00:00.000Z' }
    await mkdir(path.dirname(oldLog), { recursive: true })
    const line = baseLine(card); await writeFile(oldLog, line); await writeFile(path.join(legacyDir, 'settings.json'), JSON.stringify(mirror))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done')
    assert.equal((await opened.host.readIndex()).settings.recording, false)
    assert.equal(await readFile(path.join(opened.dir, 'settings.json'), 'utf8'), JSON.stringify(mirror))
  }

  // An old index without recording inherits the mirror instead of enabling collection.
  {
    const dataRoot = path.join(temp, 'index-mirror-data'), legacyDir = path.join(temp, 'index-mirror-legacy')
    const oldIndex = { schemaVersion: SCHEMA_VERSION, cards: {} }
    const mirror = { v: 1, recording: false, at: '2026-01-03T00:00:00.000Z' }
    await putOldIndex(dataRoot, oldIndex); await mkdir(legacyDir, { recursive: true })
    await writeFile(path.join(legacyDir, 'settings.json'), JSON.stringify(mirror))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal((await opened.host.readIndex()).settings.recording, false)
    assert.equal(await readFile(path.join(opened.dir, 'settings.json'), 'utf8'), JSON.stringify(mirror))
  }

  // Existing index settings override the old mirror when both explicitly exist.
  {
    const dataRoot = path.join(temp, 'index-priority-data'), legacyDir = path.join(temp, 'index-priority-legacy')
    const oldIndex = { schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} }
    const mirror = { v: 1, recording: false, at: '2026-01-05T00:00:00.000Z' }
    await putOldIndex(dataRoot, oldIndex); await mkdir(legacyDir, { recursive: true })
    await writeFile(path.join(legacyDir, 'settings.json'), JSON.stringify(mirror))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal((await opened.host.readIndex()).settings.recording, true)
    assert.equal(await readFile(path.join(opened.dir, 'settings.json'), 'utf8'), JSON.stringify(mirror))
  }

  // Empty startup neither creates an index nor turns into an implicit migration.
  {
    const dataRoot = path.join(temp, 'empty-data'), legacyDir = path.join(temp, 'empty-legacy')
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'none')
    assert.equal(await opened.host.readIndex(), null)
    await assert.rejects(readFile(path.join(dataRoot, 'card-history', 'index.json')), { code: 'ENOENT' })
    await opened.host.saveIndex({ schemaVersion: SCHEMA_VERSION, settings: { recording: true }, cards: {} })
    assert.equal((await opened.host.readIndex()).schemaVersion, SCHEMA_VERSION)
  }

  // An existing empty legacy directory without an index is safely reclaimed.
  {
    const dataRoot = path.join(temp, 'empty-legacy-data'), legacyDir = path.join(temp, 'empty-legacy-only')
    await mkdir(legacyDir, { recursive: true })
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'none')
    assert.equal(await opened.host.readIndex(), null)
    await assert.rejects(import('node:fs/promises').then(fs => fs.readdir(legacyDir)), { code: 'ENOENT' })
    await assert.rejects(readFile(path.join(dataRoot, 'card-history', 'index.json')), { code: 'ENOENT' })
  }

  // A conflicting mirror target blocks migration and preserves both copies.
  {
    const dataRoot = path.join(temp, 'mirror-conflict-data'), legacyDir = path.join(temp, 'mirror-conflict-legacy')
    const sourceMirror = JSON.stringify({ v: 1, recording: false, at: '2026-01-04T00:00:00.000Z' })
    await mkdir(legacyDir, { recursive: true }); await writeFile(path.join(legacyDir, 'settings.json'), sourceMirror)
    const dir = path.join(dataRoot, 'card-history'), targetMirror = JSON.stringify({ v: 1, recording: true, at: 'older' })
    await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'settings.json'), targetMirror)
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'failed')
    assert.equal(await readFile(path.join(legacyDir, 'settings.json'), 'utf8'), sourceMirror)
    assert.equal(await readFile(path.join(dir, 'settings.json'), 'utf8'), targetMirror)
    await assert.rejects(readFile(path.join(dir, 'index.json')), { code: 'ENOENT' })
  }

  // 旧索引没有开关且没有镜像时保留原字段，不能因凭空增加空 settings 而拒绝迁移。
  {
    const dataRoot = path.join(temp, 'unset-data'), legacyDir = path.join(temp, 'unset-legacy')
    const index = { schemaVersion: SCHEMA_VERSION, cards: {} }
    await putOldIndex(dataRoot, index)
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'done', opened.migration.message)
    assert.deepEqual(await opened.host.readIndex(), index)
  }

  // Future old index remains byte-for-byte intact and is exposed read-only.
  {
    const dataRoot = path.join(temp, 'future-data'), legacyDir = path.join(temp, 'future-legacy')
    const future = { schemaVersion: SCHEMA_VERSION + 1, privateFutureField: { untouched: true } }
    await putOldIndex(dataRoot, future)
    const oldBytes = await readFile(oldIndexPath(dataRoot))
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'readonly')
    assert.deepEqual(await opened.host.readIndex(), future)
    await assert.rejects(opened.host.saveIndex({ schemaVersion: SCHEMA_VERSION }))
    assert.deepEqual(await readFile(oldIndexPath(dataRoot)), oldBytes)
    await assert.rejects(readFile(path.join(dataRoot, 'card-history', 'index.json')), { code: 'ENOENT' })
  }

  // An in-progress move artifact is not treated as a completed history log.
  {
    const dataRoot = path.join(temp, 'move-data'), legacyDir = path.join(temp, 'move-legacy')
    const markerPath = path.join(legacyDir, 'history', 'move.json')
    await mkdir(path.dirname(markerPath), { recursive: true })
    await writeFile(markerPath, '{}')
    const opened = await openHistoryStorage({ dataRoot, legacyDir })
    assert.equal(opened.migration.status, 'failed')
    assert.match(opened.migration.message, /未识别文件/)
    assert.equal(await readFile(markerPath, 'utf8'), '{}')
    await assert.rejects(opened.host.readIndex())
    await assert.rejects(readFile(path.join(dataRoot, 'card-history', 'index.json')), { code: 'ENOENT' })
  }

  console.log('migration fixtures passed')
} finally { await rm(temp, { recursive: true, force: true }) }
