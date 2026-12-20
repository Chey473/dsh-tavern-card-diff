// 用宿主真实安装器代码校验打包结果（只读，不安装）。
// 用法：node scripts/pack.mjs && node scripts/verify-zip.mjs
// 需要 Tavern 已安装；宿主路径可用 TAVERN_PLUGIN_DIR 覆盖。
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const pluginDir = process.env.TAVERN_PLUGIN_DIR || path.join(home, 'profiles', 'tavern', 'node_modules', 'dsh-tavern-plugin', 'lib', 'domain')
const zipFile = path.join(root, 'dsh-tavern-card-diff.zip')

const load = async name => await import(pathToFileURL(path.join(pluginDir, name)).href)
const { readZipEntries } = await load('zip-entries.js')
const { readPluginFiles } = await load('user-plugin-install.js')
const { pluginManifestProblem } = await load('plugin-manifest.js')
const { scanUserPlugins } = await load('user-plugins.js')

const bytes = await readFile(zipFile)
const entries = readZipEntries(bytes, { label: '插件 ZIP' })
const { pkg, files } = readPluginFiles(entries)
const problem = pluginManifestProblem(pkg)
if (problem) throw new Error('manifest 不合格：' + problem)

const exportsField = pkg.exports
const hostEntry = typeof exportsField === 'string' ? exportsField
  : typeof exportsField?.['.'] === 'string' ? exportsField['.']
    : exportsField?.['.']?.import || exportsField?.['.']?.default || pkg.main
const clientEntry = exportsField?.['./client']
if (!clientEntry) throw new Error('package.json 没有 exports["./client"]：宿主认不出浏览器半边')
if (pkg.dsh?.client?.platform !== 'web') throw new Error('dsh.client.platform 必须是 web')

const stage = await mkdtemp(path.join(os.tmpdir(), 'card-diff-zip-'))
try {
  for (const [name, data] of files) {
    const target = path.join(stage, pkg.name, name)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, data)
  }
  const installedRoot = path.join(stage, pkg.name)
  const host = await import(pathToFileURL(path.join(installedRoot, hostEntry)).href)
  if (typeof host.apply !== 'function') throw new Error('ZIP 宿主入口缺少 apply')
  await import(pathToFileURL(path.join(installedRoot, 'lib/history-migration.mjs')).href)
  const scanned = await scanUserPlugins(stage, { installed: () => false })
  const found = scanned.plugins.find(item => item.name === pkg.name)
  if (!found) throw new Error('scanUserPlugins 没有认出插件：' + JSON.stringify(scanned.problems))
  if (scanned.problems.length) throw new Error('scanUserPlugins 报告问题：' + JSON.stringify(scanned.problems))
  console.log('ZIP 可被宿主识别：' + pkg.name + '@' + pkg.version)
  console.log('  条目 ' + entries.size + ' 个，宿主入口 ' + hostEntry + '，浏览器入口 ' + clientEntry)
} finally {
  await rm(stage, { recursive: true, force: true })
}
