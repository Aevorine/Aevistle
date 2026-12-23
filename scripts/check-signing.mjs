/**
 * Is the latest published release actually signed, and does the signature hold?
 *
 * This is the check that keeps the feature from decaying. Signing is a step in
 * a release process, and a step in a release process is a step somebody skips
 * on the evening it is inconvenient — after which every later release is
 * unsigned too, and nothing anywhere says so. The absence of a signature is
 * invisible from the download page.
 *
 * It verifies the *published* signature against the *published* public key,
 * both fetched from the release, because that is the only thing a stranger can
 * do and therefore the only thing worth asserting. Verifying against the local
 * keyring would pass on a machine that holds the secret key and tell nobody
 * anything.
 *
 * Pass a release tag to require verification of that exact release.
 * Offline checks may be skipped only when no tag was requested.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { findGpg, toGpgPath, GPG_HINT } from './gpg-path.mjs'

const REPO = 'Aevorine/Aevistle'
// Release verification must never succeed on a skipped or unrelated release.
const requested = process.argv[2]
if (requested !== undefined && !/^v\d+\.\d+\.\d+$/.test(requested)) process.exit(2)

/** The useful line of a gpg failure: the last one, not the banner above it. */
const lastLine = (text) => (text ?? '').trim().split(/\r?\n/).pop() ?? ''

const processOptions = { encoding: 'utf8', shell: false, maxBuffer: 16 * 1024 * 1024 }
const github = (args) => spawnSync('gh', args, processOptions)
const gpg = (args, input) => spawnSync(GPG, args, { ...processOptions, input })

console.log('\n  Release signature')

/*
 * Resolved before anything else touches the network.
 *
 * It sat below the GitHub call in an earlier version, which hid a worse
 * mistake: the constant was never declared at all, so `gpg(…)` further
 * down was a ReferenceError waiting on the one code path that only runs once a
 * release *is* signed. It would have appeared the first time the feature
 * worked, which is the least useful moment for a defect to surface.
 */
const GPG = findGpg()
if (!GPG) {
  // Not a failure of the release — this machine simply cannot check it.
  console.log(`  ⚠ ${GPG_HINT}`)
  console.log('    The signature was NOT verified this run.\n')
  process.exit(requested ? 1 : 0)
}

const latest = github(['release', 'view', ...(requested ? [requested] : []), '--repo', REPO, '--json', 'tagName,assets'])
if (latest.status !== 0) {
  console.log('  ⚠ Could not reach GitHub. The release was NOT checked this run.')
  console.log(`    ${(latest.stderr || '').trim().split('\n').pop()}\n`)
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

const missing = ['SHA256SUMS.txt', 'SHA256SUMS.txt.asc', 'aevistle-public-key.asc'].filter(
  (n) => !names.has(n),
)
if (missing.length > 0) {
  console.log(`  ✗ ${tag} is missing: ${missing.join(', ')}`)
  console.log('    Run `npm run release:sign -- ' + tag + '` to sign and publish it.\n')
  process.exit(1)
}

// --- verify as a stranger would ---------------------------------------------

const dir = mkdtempSync(path.join(tmpdir(), 'aevistle-sig-'))
try {
  for (const asset of ['SHA256SUMS.txt', 'SHA256SUMS.txt.asc', 'aevistle-public-key.asc']) {
    const got = github(['release', 'download', tag, '--repo', REPO, '-p', asset, '-D', dir])
    if (got.status !== 0) {
      console.log('  ⚠ Could not download the release assets. Not checked this run.\n')
      process.exit(requested ? 1 : 0)
    }
  }

  /*
   * A throwaway home for the verification.
   *
   * Not the signing home and not the user's: this check exists to reproduce
   * what a stranger can do with nothing but the published files, and running
   * it against a keyring that already holds the key would confirm almost
   * nothing. The empty common.conf is what stops Git for Windows' gpg writing
   * `use-keyboxd` here and then failing to start the daemon.
   */
  writeFileSync(path.join(dir, 'common.conf'), '')
  const homeArgs = ['--homedir', toGpgPath(dir, GPG)]

  // Imported, not passed to `--keyring`: that option wants a binary keyring and
  // silently reads nothing from an armoured `.asc`, then reports "No public
  // key" — which is indistinguishable from a bad signature.
  const imported = gpg([
    ...homeArgs,
    '--batch',
    '--import',
    toGpgPath(path.join(dir, 'aevistle-public-key.asc'), GPG),
  ])
  if (imported.status !== 0) {
    console.log('  ✗ The published public key could not be imported.')
    console.log(`    ${lastLine(imported.stderr)}\n`)
    process.exit(1)
  }

  const verified = gpg([
    ...homeArgs,
    '--batch',
    '--status-fd', '1',
    '--verify',
    toGpgPath(path.join(dir, 'SHA256SUMS.txt.asc'), GPG),
    toGpgPath(path.join(dir, 'SHA256SUMS.txt'), GPG),
  ])
  const out = `${verified.stdout ?? ''}${verified.stderr ?? ''}`

  const valid = /^\[GNUPG:\] VALIDSIG ([A-F0-9]{40}) (.+)$/im.exec(verified.stdout ?? '')
  if (verified.status !== 0 || !valid) {
    console.log(`  ✗ ${tag}: the published signature does not verify.`)
    console.log(`    ${out.trim().split('\n').slice(-2).join(' / ')}\n`)
    process.exit(1)
  }

  // The docs have to name the key that actually signed it, or every reader who
  // follows the published instructions gets a failure.
  const fpr = /[A-F0-9]{40}$/i.exec(valid[2])?.[0] ?? valid[1]
  const documented = readFileSync('SECURITY.md', 'utf8')
    .split('<!-- AEVISTLE_GPG_FINGERPRINT -->')[1]?.trim().slice(0, 40)
  if (!documented || documented.toUpperCase() !== fpr.toUpperCase()) {
    throw new Error('Release signer does not match SECURITY.md')
  }

  console.log(`  ✓ ${tag} is signed, and the published signature verifies`)
  if (fpr) console.log(`    key ${fpr}`)
  console.log('\n  All clear.\n')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
