/**
 * Is the latest published release's `SHA256SUMS.txt` actually signed with
 * the update-signing key, and does the signature hold? — `npm run check:update-signing`.
 *
 * Missing and invalid signatures both fail.
 *
 * Verifies against the *embedded* public key (the same file
 * `electron/updater.ts` imports), not a local secret, because that is the
 * only thing a stranger — or the shipped app — can do.
 *
 * Pass a release tag to require verification of that exact release.
 * Offline checks may be skipped only when no tag was requested.
 */

import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createPublicKey, verify } from 'node:crypto'

const REPO = 'Aevorine/Aevistle'
// Release verification must never succeed on a skipped or unrelated release.
const requested = process.argv[2]
if (requested !== undefined && !/^v\d+\.\d+\.\d+$/.test(requested)) process.exit(2)

const processOptions = { encoding: 'utf8', shell: false, maxBuffer: 16 * 1024 * 1024 }
const github = (args) => spawnSync('gh', args, processOptions)

console.log('\n  Update-manifest signature (Ed25519)')

const latest = github(['release', 'view', ...(requested ? [requested] : []), '--repo', REPO, '--json', 'tagName,assets'])
if (latest.status !== 0) {
  console.log('  ⚠ Could not reach GitHub. Not checked this run.\n')
  process.exit(requested ? 1 : 0)
}

let release
try {
  release = JSON.parse(latest.stdout)
} catch {
  console.log('  ⚠ Could not read the release listing. Not checked this run.\n')
  process.exit(requested ? 1 : 0)
}

const names = new Set((release.assets ?? []).map((a) => a.name))
const tag = release.tagName
if (!/^v\d+\.\d+\.\d+$/.test(tag) || (requested && tag !== requested)) {
  throw new Error('Unexpected release tag')
}

if (!names.has('SHA256SUMS.txt.ed25519')) {
  // Hard since 2026-08-25 (audit P1-1): the in-app updater now refuses to
  // install a release without a signature, so a release missing this asset
  // is a release nobody can auto-update to — that has to be red here, not a
  // shrug. The soft pass existed for the rollout window, which is over.
  console.log(`  ✗ ${tag} does not publish SHA256SUMS.txt.ed25519.`)
  console.log('    The updater refuses unsigned releases. Run `npm run release:sign-update` and re-upload.\n')
  process.exit(1)
}
if (!names.has('SHA256SUMS.txt')) {
  console.log(`  ✗ ${tag} has a signature but no SHA256SUMS.txt for it to cover.\n`)
  process.exit(1)
}

const dir = mkdtempSync(path.join(tmpdir(), 'aevistle-updsig-'))
try {
  for (const asset of ['SHA256SUMS.txt', 'SHA256SUMS.txt.ed25519']) {
    const got = github(['release', 'download', tag, '--repo', REPO, '-p', asset, '-D', dir])
    if (got.status !== 0) {
      console.log('  ⚠ Could not download the release assets. Not checked this run.\n')
      process.exit(requested ? 1 : 0)
    }
  }

  const data = readFileSync(path.join(dir, 'SHA256SUMS.txt'))
  const signature = Buffer.from(readFileSync(path.join(dir, 'SHA256SUMS.txt.ed25519'), 'utf8').trim(), 'base64')

  const root = fileURLToPath(new URL('..', import.meta.url))
  const keyOut = mkdtempSync(path.join(tmpdir(), 'aevistle-updkey-'))
  let UPDATE_SIGNING_PUBLIC_KEY_SPKI_BASE64
  try {
    await build({
      entryPoints: [path.join(root, 'electron/updateSigningKey.ts')],
      bundle: true,
      format: 'esm',
      outfile: path.join(keyOut, 'key.mjs'),
      logLevel: 'warning',
    })
    ;({ UPDATE_SIGNING_PUBLIC_KEY_SPKI_BASE64 } = await import(pathToFileURL(path.join(keyOut, 'key.mjs')).href))
  } finally {
    rmSync(keyOut, { recursive: true, force: true })
  }

  const publicKey = createPublicKey({
    key: Buffer.from(UPDATE_SIGNING_PUBLIC_KEY_SPKI_BASE64, 'base64'),
    format: 'der',
    type: 'spki',
  })

  if (!verify(null, data, publicKey, signature)) {
    console.log(`  ✗ ${tag}: SHA256SUMS.txt.ed25519 does not verify against the embedded public key.\n`)
    process.exit(1)
  }

  console.log(`  ✓ ${tag} is signed, and the signature verifies against the embedded public key`)
  console.log('\n  All clear.\n')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
