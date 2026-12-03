import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const exec = promisify(execFile)
const { stdout } = await exec('cargo', [
  'metadata', '--locked', '--format-version', '1', '--filter-platform', 'wasm32-unknown-unknown',
], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
const { packages, resolve } = JSON.parse(stdout)
const resolved = new Set(resolve.nodes.map((node) => node.id))
const workspaces = new Map()
const licenses = new Map()
const crates = []
for (const crate of packages.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))) {
  if (!resolved.has(crate.id) || crate.id === resolve.root) continue
  const directory = path.dirname(crate.manifest_path)
  const folders = [directory, path.join(directory, 'assets')]
  if (crate.source?.startsWith('git+')) {
    if (!workspaces.has(crate.source)) {
      const { stdout: manifest } = await exec('cargo', [
        'locate-project', '--workspace', '--message-format', 'plain', '--manifest-path', crate.manifest_path,
      ], { cwd: root })
      workspaces.set(crate.source, path.dirname(manifest.trim()))
    }
    folders.push(workspaces.get(crate.source))
  }
  const legalFiles = new Set()
  if (crate.license_file) legalFiles.add(path.resolve(directory, crate.license_file))
  for (const folder of folders) {
    const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      const isNotice = /^(license|notice|copying|ofl)([_.-]|$)/i.test(entry.name) || entry.name === 'CGATS_LICENSE.txt'
      if (entry.isFile() && isNotice) {
        legalFiles.add(path.join(folder, entry.name))
      }
    }
  }
  const label = `${crate.name} ${crate.version}`
  crates.push(`${label} (${crate.license ?? 'see license text'})`)
  for (const file of [...legalFiles].sort()) {
    const text = (await readFile(file, 'utf8')).trim()
    if (!licenses.has(text)) licenses.set(text, new Set())
    licenses.get(text).add(label)
  }
}

const sections = [
  'hayro-js dependency notices',
  crates.join('\n'),
  ...Array.from(licenses, ([text, owners]) => [[...owners].join(', '), text].join('\n\n')),
]
await mkdir(path.join(root, 'dist'), { recursive: true })
await writeFile(path.join(root, 'dist', 'THIRD-PARTY-NOTICES.txt'), sections.join('\n\n' + '─'.repeat(64) + '\n\n') + '\n')
