import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const cargoHome = path.resolve(root, process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo'))
const inheritedFlags = process.env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ??
  (process.env.RUSTFLAGS ?? '').split(/\s+/)
const target = 'wasm32-unknown-unknown'
const variants = [
  { name: 'simd', feature: '+simd128' },
  { name: 'standard', feature: '-simd128' },
]

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} exited with ${code}`))
    })
  })
}

const clean = process.argv[2] === '--clean'
const requested = clean ? undefined : process.argv[2]
if (requested && !variants.some(({ name }) => name === requested)) {
  throw new Error('Expected simd or standard')
}

if (clean) await rm(path.join(root, 'dist'), { recursive: true, force: true })

for (const variant of variants) {
  if (requested && requested !== variant.name) continue
  const buildDir = path.join('target', `wasm-${variant.name}`)
  const output = path.join('dist', 'wasm', variant.name)
  const env = {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: [
      ...inheritedFlags,
      '-C', 'target-feature=' + variant.feature,
      '--remap-path-prefix', `${root}=/src/hayro-js/`,
      '--remap-path-prefix', `${cargoHome}=/cargo`,
    ].filter(Boolean).join('\x1f'),
  }
  await run('cargo', [
    'build', '--release', '--locked', '--target', target, '--target-dir', buildDir,
  ], env)
  await run('wasm-bindgen', [
    '--target', 'web', '--no-typescript', '--out-dir', output,
    path.join(buildDir, target, 'release', 'hayro_js.wasm'),
  ], env)
}
