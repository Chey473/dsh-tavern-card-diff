// 打包成可手动上传的 ZIP：只含运行文件，不含测试、脚本与历史数据。
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const RUNTIME_FILES = Object.freeze([
  'package.json',
  'cordis.patch.yml',
  'README.md',
  'LICENSE',
  'lib/index.mjs',
  'lib/card-diff-adapter.mjs',
  'lib/client.js',
  'lib/pointer.mjs',
  'lib/diff.mjs',
  'lib/entry-cards.mjs',
  'lib/working-compare.mjs',
  'lib/text.mjs',
  'lib/markdown.mjs',
  'lib/store.mjs',
  'lib/history-core.mjs',
  'lib/history-migration.mjs',
  'lib/history-resources.mjs',
  'lib/history-runtime.mjs',
  'lib/history-session.mjs',
  'lib/observation-cache.mjs',
  'lib/collect.mjs',
  'lib/restore.mjs',
])

/** store-only ZIP（method 0）；运行时文件很小，压缩不换来任何好处。 */
export function zipOf(entries) {
  const local = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
    const crc = zlib.crc32(data)

    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6)   // UTF-8 文件名
    header.writeUInt16LE(0, 8)        // store
    header.writeUInt16LE(0, 10)
    header.writeUInt16LE(0, 12)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    header.writeUInt16LE(0, 28)
    local.push(header, name, data)

    const row = Buffer.alloc(46)
    row.writeUInt32LE(0x02014b50, 0)
    row.writeUInt16LE(20, 4)
    row.writeUInt16LE(20, 6)
    row.writeUInt16LE(0x0800, 8)
    row.writeUInt16LE(0, 10)
    row.writeUInt16LE(0, 12)
    row.writeUInt16LE(0, 14)
    row.writeUInt32LE(crc, 16)
    row.writeUInt32LE(data.length, 20)
    row.writeUInt32LE(data.length, 24)
    row.writeUInt16LE(name.length, 28)
    row.writeUInt32LE(0, 42)          // 本地头偏移，下面统一回填
    row.localOffset = offset
    central.push({ row, name })

    offset += header.length + name.length + data.length
  }

  const body = Buffer.concat(local)
  const rows = central.map(({ row, name }) => {
    row.writeUInt32LE(row.localOffset, 42)
    return Buffer.concat([row, name])
  })
  const directory = Buffer.concat(rows)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length, 8)
  end.writeUInt16LE(central.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(body.length, 16)
  return Buffer.concat([body, directory, end])
}

export async function buildZip() {
  const entries = []
  for (const file of RUNTIME_FILES) entries.push({ path: file, data: await readFile(path.join(root, file)) })
  return zipOf(entries)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = path.join(root, 'dsh-tavern-card-diff.zip')
  await writeFile(file, await buildZip())
  console.log('已生成 ' + path.relative(root, file))
}