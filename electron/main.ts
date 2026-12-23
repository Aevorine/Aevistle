/**
 * Electron main process.
 *
 * Security posture, in one place so it can be audited at a glance:
 *   - contextIsolation on, nodeIntegration off, sandbox on
 *   - the renderer is loaded from disk; no remote content ever
 *   - every `window.open` and in-page navigation to an external origin is
 *     refused and handed to the OS browser instead
 *   - `openExternal` only accepts http/https, so a crafted settings import
 *     cannot make the app run `file://` or a custom protocol handler
 *   - and underneath all of that, `hardenSession` cancels any renderer request
 *     that leaves this machine and refuses every permission the app does not
 *     use — the layer that holds even if the sanitizer or the CSP is one day
 *     wrong
 */

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain as electronIpc,
  Menu,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  session,
  shell,
  Tray,
} from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promises as fs, readFileSync, statSync, writeFileSync } from 'node:fs'
import { IPC, type BadgeCounts, type DesktopPrefs, type TrayCommand } from '../src/core/platform/ipc-contract'
import {
  applyBackgroundMailCheck,
  backgroundMailCheckProblems,
  backgroundMailCheckRegistered,
  REMOVE_HINT,
} from './backgroundMailTask'
import {
  applyToggleShortcut,
  DEFAULT_TOGGLE_SHORTCUT,
  releaseToggleShortcut,
  toggleShortcutState,
} from './toggleShortcut'
import type {
  Attachment,
  ControlScope,
  InboxAccountState,
  InboxTag,
  LocaleId,
  MailAccount,
  MessageDraft,
  ScheduledJob,
  SecretKind,
  SendResult,
  SharePayload,
} from '../src/core/types'
import { DEFAULT_SETTINGS } from '../src/core/types'
import type { DataFolder, DataFolderChange } from '../src/core/platform/bridge'
// The translation tables, not the i18n module: that one pulls in React for the
// context helper, and the main process has no business bundling React.
import { en } from '../src/i18n/en'
import { zhCN } from '../src/i18n/zh-CN'
import { fr } from '../src/i18n/fr'
import { es } from '../src/i18n/es'
import { ru } from '../src/i18n/ru'
import { ar } from '../src/i18n/ar'
import { fetchLatest, type UpdateAsset, type UpdateInfo } from '../src/core/platform/update'
import {
  closeAllConnections,
  invalidateConnection,
  prewarm,
  sendMail,
  testConnection,
} from './mailer'
import { downloadUpdate, verifyInstaller } from './updater'
import { isInside } from './fsUtil'
import { Scheduler } from './scheduler'
import { ControlServer } from './controlServer'
import {
  CONTROL_DIR,
  ENDPOINT_FILE,
  effectiveControlScopes,
  type ControlAuditEntry,
  type ControlEndpoint,
  type ControlResponse,
} from '../src/core/sync/control'
import { listLanIPv4, PairingServer } from './pairingServer'
import type { PairingPayload, PairMode } from '../src/core/sync/pairing'
import { SyncServer } from './syncServer'
import type {
  SealedAccountSecrets,
  SyncListenerStatus,
  SyncServerResponse,
} from '../src/core/sync/syncLoop'
import type { PairingEnvelope } from '../src/core/sync/pairingCrypto'
import {
  openAccountSecrets as openAccountSecretBundle,
  sealAccountSecrets as sealAccountSecretBundle,
  type AccountSecret,
} from '../src/core/sync/secretTransport'
import {
  appendControlAudit,
  dataFolderSize,
  dataLocation,
  defaultDataRoot,
  deleteSecret,
  getSecret,
  hasSecret,
  initDataRoot,
  isDefaultLocation,
  flushState,
  loadControlAudit,
  loadDispatchLedger,
  loadState,
  pruneSnapshots,
  recoveredFrom,
  saveState,
  stateWritePending,
  setDataRoot,
  setSecret,
  withDataDir,
  snapshotDir,
  pastedDir,
} from './store'
import {
  forgetOAuthAccount,
  hasOAuthGrant,
  invalidateOAuthToken,
  oauthStatusFor,
  runConsent,
  useOAuthSecretStore,
} from './oauth'
import type { OAuthAccountStatus, OAuthConsentResult } from '../src/core/mail/oauth'
import {
  fetchMessageBody,
  purgeMessages,
  setServerSeenFlag,
  syncInbox,
  testInbox,
  type SeenFlagResult,
} from './imap'
import { stopAllInboxWatchers, watchInboxes } from './imapIdle'
import {
  cachedAttachmentMime,
  deleteAccountInboxCache,
  deleteMessageCache,
  pruneInboxCache,
  searchBodies,
} from './inboxStore'
import { clearImageCache, downloadRemoteImage } from './remoteImage'
import { resumeImagePrefetch, stopImagePrefetch } from './imagePrefetch'
import { sanitizeMessageHtml } from './sanitizeHtml'
import { fetchFeed } from './feedFetch'
import { buildIcs, calendarToEvents } from '../src/core/schedule/ics'
import { DEFAULT_WORK_CALENDAR, type WorkCalendar } from '../src/core/schedule/workCalendar'

// Bundled to CommonJS by scripts/build-electron.mjs, so __dirname is real.
const DIRNAME = __dirname
const INDEX_FILE = path.join(DIRNAME, '..', 'dist', 'index.html')
const DEV_SERVER = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL
const ENTRY = DEV_SERVER ? new URL(DEV_SERVER) : pathToFileURL(INDEX_FILE)
if (DEV_SERVER && (!['http:', 'https:'].includes(ENTRY.protocol) || ENTRY.username || ENTRY.password)) {
  throw new Error('Invalid development server URL')
}

// file: documents have opaque origins. Compare the actual entry point, allowing
// hash navigation and Vite's cache-busting query string only.
function isAppPage(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === ENTRY.protocol && url.host === ENTRY.host &&
      !url.username && !url.password && url.pathname === ENTRY.pathname
  } catch {
    return false
  }
}

const TABLES = { en, 'zh-CN': zhCN, fr, es, ru, ar } as const
const SUPPORTED_LOCALES = Object.keys(TABLES) as LocaleId[]

/** Look up a tray label, falling back to English rather than to a raw key. */
function tr(locale: LocaleId, key: keyof typeof en): string {
  return TABLES[locale]?.[key] ?? en[key]
}

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
/** The undecorated tray image, kept so the unread badge can be drawn onto — and cleared from — a clean copy without re-reading the file. */
let trayBaseIcon: Electron.NativeImage | null = null
/**
 * The language the tray menu is drawn in.
 *
 * Seeded from the OS display language once the app is ready — `app.getLocale()`
 * returns an empty string before that, which would silently pin every machine
 * to English. The renderer overrides it through `IPC.setUiLocale` once it knows
 * what the user actually picked.
 */
let uiLocale: LocaleId = 'en'
/**
 * Mirrors the two settings-screen switches whose effect is out here.
 *
 * The defaults match `DEFAULT_SETTINGS` so behaviour before the renderer has
 * booted is the behaviour the settings screen will claim. The renderer pushes
 * the real values through `IPC.setDesktopPrefs`.
 */
let desktopPrefs: DesktopPrefs = {
  minimiseToTray: true,
  launchAtLogin: false,
  notifyOnSuccess: true,
  notifyOnFailure: true,
  keepReceivingWhenClosed: false,
  toggleShortcut: DEFAULT_TOGGLE_SHORTCUT,
}
/**
 * Whether this session has re-applied the scheduled task yet.
 *
 * The task is otherwise only written when the *value* changes, and a value that
 * has been on for weeks never changes — so a task registered by an older build
 * would keep its old definition forever. That is not hypothetical: every task
 * 0.3.24 and 0.3.25 created carries Task Scheduler's battery defaults and does
 * nothing on an unplugged laptop (see `backgroundMailTask.ts`), and no amount
 * of using the app would have replaced it. Re-applying once per session is what
 * repairs those installs, and it costs two `schtasks` calls at startup.
 */
let backgroundMailApplied = false
/**
 * The last counts `IPC.setBadgeCounts` reported, reapplied whenever
 * `mainWindow` is (re)created.
 *
 * A fresh window otherwise starts with no overlay even while unread mail or
 * an armed reminder already exist — the renderer only pushes on *change*
 * (see the effect in `App.tsx`), so a window that did not exist yet when
 * that last push happened would never be told.
 */
let lastBadgeCounts: BadgeCounts = { unread: 0, armed: 0 }
/**
 * Started by the OS at login, so the first window should stay out of the way.
 * Consumed once — see `ready-to-show`.
 *
 * The other thing `process.argv` can carry is a share — a `mailto:` link or a
 * file from Explorer's Send To menu. That read is down in "Sharing in" rather
 * than here, because it has to sit after the buffer it fills.
 */
let launchedHidden = process.argv.includes('--hidden')
let quitting = false
let dataFolderFellBack = false
const scheduler = new Scheduler()

// ---------------------------------------------------------------------------
// Control interface
//
// The server accepts requests; the renderer answers them. This map is the join
// between the two, and the timeout is what stops a hung window turning into a
// hung HTTP client — 30s is far longer than any of these operations, so firing
// it means something is actually wrong.
// ---------------------------------------------------------------------------

/**
 * `scopes` is already resolved through `effectiveControlScopes` at the one
 * place it is set (`IPC.applyControl`'s handler below) — nothing that reads
 * `controlSettings.scopes` has to know `send.immediate` comes from
 * `allowSending` rather than from the settings screen's checkboxes.
 */
let controlSettings: {
  enabled: boolean
  allowSending: boolean
  calendarSubscribeEnabled: boolean
  scopes: ControlScope[]
} = { enabled: false, allowSending: false, calendarSubscribeEnabled: false, scopes: [] }
const pendingControl = new Map<string, (response: ControlResponse) => void>()

/**
 * The working calendar as an `.ics` file, for `GET /calendar.ics`.
 *
 * Read straight off `state.json` via `loadState` rather than round-tripped
 * through the renderer the way `/control` is: that round trip exists because
 * `/control` can *change* state, and every write has to go through the one
 * reducer that owns it. This route only ever reads, and `loadState` already
 * reads exactly what the renderer last saved — the same 350ms-debounced file
 * `saveState` writes to. No i18n reaches the main process, so the two labels
 * below are plain English rather than `t('workcal.dayOff')` and
 * `t('workcal.makeupDays')` — a small, stated gap next to a live subscribe
 * feed beats blocking it on wiring a translation table into this process.
 */
async function buildCalendarIcsText(): Promise<string | null> {
  const state = await loadState<{ settings?: { workCalendar?: WorkCalendar } }>().catch(() => null)
  const calendar = state?.settings?.workCalendar ?? DEFAULT_WORK_CALENDAR
  const events = calendarToEvents(calendar, {
    holidayLabel: 'Day off',
    workdayLabel: 'Make-up working day',
  })
  return buildIcs(events, { name: 'Aevistle working calendar' })
}

const controlServer = new ControlServer({
  permissions: () => controlSettings,
  audit: (entry) => appendControlAudit(entry),
  dataRoot: () => dataLocation(),
  log: (level, message, detail) => {
    // eslint-disable-next-line no-console
    console[level === 'error' ? 'error' : 'log'](`[control] ${message}`, detail ?? '')
  },
  calendarSubscribeEnabled: () => controlSettings.calendarSubscribeEnabled,
  buildCalendarIcs: () => buildCalendarIcsText(),
  /*
   * Same source `buildCalendarIcsText` above reads: `state.json` off disk,
   * not `controlSettings` — that cache only ever holds the fields
   * `IPC.applyControl` was given, which are the control toggles, not the
   * activity log's retention policy. Falling back to `DEFAULT_SETTINGS`
   * covers a state file written before this account existed, or a read that
   * failed outright, the same way every other reader of `Settings` in this
   * process does.
   */
  retentionPolicy: async () => {
    const state = await loadState<{
      settings?: { logRetentionDays?: number; logMaxEntries?: number }
    }>().catch(() => null)
    return {
      days: state?.settings?.logRetentionDays ?? DEFAULT_SETTINGS.logRetentionDays,
      maxEntries: state?.settings?.logMaxEntries ?? DEFAULT_SETTINGS.logMaxEntries,
    }
  },
  execute: (request) =>
    new Promise<ControlResponse>((resolve) => {
      const window = mainWindow
      if (!window || window.webContents.isDestroyed()) {
        resolve({ id: request.id, ok: false, error: 'Aevistle window is not available' })
        return
      }
      const timer = setTimeout(() => {
        pendingControl.delete(request.id)
        resolve({ id: request.id, ok: false, error: 'timed out waiting for the app to answer' })
      }, 30_000)
      pendingControl.set(request.id, (response) => {
        clearTimeout(timer)
        pendingControl.delete(request.id)
        resolve(response)
      })
      window.webContents.send(IPC.controlRequest, request)
    }),
})

const pairingServer = new PairingServer({
  log: (level, message, detail) => {
    // eslint-disable-next-line no-console
    console[level === 'error' ? 'error' : 'log'](`[pairing] ${message}`, detail ?? '')
  },
})
pairingServer.onEvent((event) => {
  mainWindow?.webContents.send(IPC.pairingEvent, event)
})

/**
 * The accepting side of ongoing sync — see `syncServer.ts`'s module doc.
 *
 * Never started here. Like `pairingServer`, it opens a socket only once the
 * renderer asks for one (`IPC.applySyncListener`), because the renderer is
 * the side that knows whether `state.pairedDevices` holds an 'ongoing' entry
 * — and binding a LAN interface for a user who has never paired anything buys
 * a firewall prompt and nothing else.
 */
const pendingSync = new Map<string, (response: SyncServerResponse) => void>()
const syncServer = new SyncServer({
  log: (level, message, detail) => {
    // eslint-disable-next-line no-console
    console[level === 'error' ? 'error' : 'log'](`[sync] ${message}`, detail ?? '')
  },
  hasDevice: (pairId) => hasSecret(pairId, 'sync'),
  execute: (request) =>
    new Promise<SyncServerResponse | null>((resolve) => {
      const window = mainWindow
      if (!window || window.webContents.isDestroyed()) {
        resolve(null)
        return
      }
      const timer = setTimeout(() => {
        pendingSync.delete(request.id)
        resolve({ id: request.id, ok: false, error: 'timed out waiting for the app to answer' })
      }, 30_000)
      pendingSync.set(request.id, (response) => {
        clearTimeout(timer)
        pendingSync.delete(request.id)
        resolve(response)
      })
      window.webContents.send(IPC.syncServerRequest, request)
    }),
})

/**
 * Is this a URL a LAN relay is willing to touch?
 *
 * `pairingJoinRequest` and `syncRequest` both exist so the renderer's own
 * `connect-src 'self'` does not stop it reaching a LAN host (see `feeds.ts`
 * for the same problem with two public hosts). Without this check either
 * would instead be a generic SSRF proxy: anything in the renderer could ask
 * the main process to fetch an arbitrary URL on its behalf. So both the
 * scheme (`http:` — no TLS cert exists for a self-picked LAN address) and the
 * path (the one route the matching server actually serves) are pinned, and
 * the host has to be a private IPv4 address, never a public one and never a
 * hostname that could resolve to one. `expectedPath` is the one difference
 * between the two callers — `/pair` for `pairingServer.ts`'s one-shot
 * handshake, `/sync` for `syncServer.ts`'s ongoing listener.
 */
function isLanRelayUrl(raw: string, expectedPath: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' || url.pathname !== expectedPath) return false
  const octets = url.hostname.split('.').map(Number)
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false
  }
  const [a, b] = octets
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local — some hotspot configurations hand these out
    a === 127 // same-machine, for development
  )
}

async function pairingJoinRequest(url: string, body: unknown): Promise<unknown> {
  if (!isLanRelayUrl(url, '/pair')) {
    throw new Error('Pairing only talks to a private LAN address.')
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('The other device sent back something unexpected.')
  }
}

/** The initiating half of `core/syncLoop.ts` reaching a peer — see `isLanRelayUrl`'s doc. */
async function syncRequest(url: string, body: unknown): Promise<unknown> {
  if (!isLanRelayUrl(url, '/sync')) {
    throw new Error('Sync only talks to a private LAN address.')
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('The other device sent back something unexpected.')
  }
}

/**
 * Where the server ended up, for the settings screen to show. Read back from
 * the file the server wrote rather than kept in a second variable, so what the
 * user is told and what a caller will find cannot disagree.
 */
async function readEndpoint(): Promise<ControlEndpoint | null> {
  try {
    const raw = await fs.readFile(
      path.join(dataLocation(), CONTROL_DIR, ENDPOINT_FILE),
      'utf8',
    )
    return JSON.parse(raw) as ControlEndpoint
  } catch {
    return null
  }
}

/**
 * Keep a main-process error from becoming Electron's raw crash dialog.
 *
 * Without a handler here, anything that throws outside a request — a keystore
 * call, a timer callback, a rejected promise nobody awaited — reaches Electron's
 * default reporter, which shows the user a modal titled "A JavaScript error
 * occurred in the main process" containing a BoringSSL stack trace. That dialog
 * is unactionable and, worse, it is the *only* thing they see: the app is often
 * still perfectly usable underneath it.
 *
 * So: name the cause where we recognise it, keep running where it is safe to,
 * and never show a stack trace to someone who just wanted to send an email.
 */
/**
 * Errors the keystore raises when the saved passwords are not ours to read.
 *
 * Chromium keeps the key that encrypts saved passwords in its own `Local
 * State`, wrapped by the OS. When that wrapping no longer matches this machine
 * or this OS account — a restored backup, a copied profile folder, a rebuilt
 * Windows user — the unwrap fails deep in BoringSSL and surfaces as
 * `error:1e000065 ... BAD_DECRYPT`.
 */
function isKeystoreError(message: string): boolean {
  return /BAD_DECRYPT|Cipher functions|bad decrypt|keystore/i.test(message)
}

/**
 * A remote end went away. Expected, not exceptional.
 *
 * This application exists to talk to mail servers over the internet. Sockets
 * get reset by servers reclaiming idle connections, by NAT tables expiring, by
 * a laptop moving between access points, by a VPN reconnecting. Every one of
 * those is a normal Tuesday, and every one of them is handled where it happens:
 * a send retries on a fresh connection, a sync reports itself in the health
 * strip, a warm connection is dropped and reopened on demand.
 *
 * What was not handled was the case where the error belongs to *no* call —
 * a pooled connection dying while nothing was being sent. Those reached the
 * crash reporter and produced "Aevistle hit an unexpected problem — read
 * ECONNRESET" over an app in which nothing had gone wrong. The listeners in
 * `mailer.ts` and `imap.ts` stop that at the source; this is the backstop for
 * whatever socket nobody has thought of yet, because the right answer for a
 * network error is never a modal.
 */
function isNetworkError(err: unknown, message: string): boolean {
  const code = (err as { code?: unknown } | null)?.code
  if (
    typeof code === 'string' &&
    /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN|ERR_STREAM_PREMATURE_CLOSE)$/.test(
      code,
    )
  ) {
    return true
  }
  // Some layers stringify the code into the message and lose the property.
  return /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN)\b|socket hang up|premature close/i.test(
    message,
  )
}

function describeMainProcessError(err: unknown): { title: string; detail: string } {
  const message = err instanceof Error ? err.message : String(err)

  return {
    title: 'Aevistle hit an unexpected problem',
    detail: `${message}\n\nThe app is still running. If this keeps happening, please report it.`,
  }
}

/**
 * One modal per process, ever.
 *
 * A failing timer or a retrying connection raises the *same* error on every
 * tick. `showErrorBox` is modal and blocking, so the second one queues behind
 * the first and the user ends up dismissing a dialog that reappears until they
 * kill the app. Reporting a repeat is worth nothing anyway: the console line
 * below is still written every time.
 */
let modalShown = false

function reportMainProcessError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  console.error('[aevistle] main process error:', err)

  /*
   * An unreadable keystore is not a crash and must never open a modal.
   *
   * It used to. The app was still perfectly usable underneath — mail could be
   * read, jobs could be edited, and every account whose password had become
   * unreadable was *already* being reported inside the app, because
   * `hasSecret` decrypts rather than checking for the presence of a blob (see
   * `store.ts`) and `health.noSecret` counts exactly those accounts. So the
   * dialog said, modally and in English regardless of the interface language,
   * something the interface behind it was already saying in place, next to the
   * account it was true of, with a button that fixed it.
   *
   * So it is logged and dropped here, and the account list is left to say it.
   */
  if (isKeystoreError(message)) return

  // Likewise a dead socket: logged, never modal. See `isNetworkError`.
  if (isNetworkError(err, message)) return

  if (modalShown) return
  modalShown = true
  const { title, detail } = describeMainProcessError(err)
  // `showErrorBox` works before the app is ready, which `dialog.showMessageBox`
  // does not — and the errors worth catching here happen at startup.
  try {
    dialog.showErrorBox(title, detail)
  } catch {
    // A failure to report a failure is not worth crashing over.
  }
}

process.on('uncaughtException', reportMainProcessError)
process.on('unhandledRejection', reportMainProcessError)

/*
 * Windows decides which taskbar button a running window belongs to by its
 * AppUserModelID, and ours has to be the same string the installer stamped on
 * the shortcut. electron-builder's NSIS template calls
 * `WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"`, and `APP_ID` is the
 * `appId` from electron-builder.yml — so this literal and `dev.aevistle.app`
 * there are one value written twice, and must be changed together.
 *
 * Without the call the process keeps the default ID Windows derives from the
 * executable path, which matches nothing. The window then gets its own taskbar
 * button instead of merging into the pinned one, "Pin to taskbar" produces a
 * second entry that launches a second copy, and toast notifications — the
 * thing a scheduler exists to produce — are attributed to an unregistered app.
 * Verified on the 0.1.17 install: the Start-menu shortcut at
 * %APPDATA%\Microsoft\Windows\Start Menu\Programs\Aevistle.lnk carries
 * System.AppUserModel.ID = "dev.aevistle.app" in its property store, and the
 * running process was claiming something else entirely.
 *
 * Called at module scope rather than inside `whenReady`, because it has to be
 * in place before the first window or Notification exists.
 */
if (process.platform === 'win32') app.setAppUserModelId('dev.aevistle.app')

/*
 * Offer this app as a handler for `mailto:` links.
 *
 * This is the Windows half of "share to Aevistle": a mail app that cannot be
 * reached from an address on a web page is a mail app you have to copy and
 * paste into. The registration is per-user — it writes under
 * HKCU\Software\Classes, never HKLM — and it is an *offer*, not a seizure:
 * Windows 10 and 11 protect the actual default-app choice behind a signed
 * UserChoice hash that no application can write, so what this does is make
 * Aevistle appear in Settings → Default apps and in the "how do you want to
 * open this" chooser. The user still picks.
 *
 * Windows only, and deliberately. On Linux the equivalent is a .desktop file
 * the package manager installs, and calling this would write a stray entry
 * into the user's home directory from a portable AppImage; on macOS it is
 * declared in the bundle's Info.plist by electron-builder's `protocols`.
 */
if (process.platform === 'win32') app.setAsDefaultProtocolClient('mailto')

// A second copy would run the schedule twice and send everything in duplicate.
if (!app.requestSingleInstanceLock()) {
  app.quit()
}

/*
 * The second copy's command line, rather than the fact that there was one.
 *
 * This handler used to take no arguments at all, which meant a `mailto:` link
 * followed while Aevistle was already running raised the window and threw the
 * address away — the single-instance lock had quit the second process, and with
 * it the only copy of what the user had asked for. `argv` here is that dead
 * process's command line, handed over for exactly this purpose.
 *
 * Reveal first, dispatch second: the parse can produce nothing (a plain
 * re-launch from the Start menu comes through here too), and in that case
 * raising the window is the whole of the correct behaviour.
 *
 * Unless the second copy said `--hidden`. That flag means "start, but do not
 * ask for the screen", and the *only* things that pass it are the login item
 * and the background mail-check task — neither of which is a person asking for
 * the window. Revealing on it turns the keep-receiving option into an app that
 * pops itself to the front every fifteen minutes, forever, which is worse than
 * the missed notification it was turned on to fix. A person re-launching from
 * the Start menu never carries the flag, so they are unaffected.
 */
app.on('second-instance', (_event, argv) => {
  if (!argv.includes('--hidden')) revealWindow()
  deliverShare(shareFromArgv(argv))
})

/*
 * macOS delivers a protocol launch as an event instead of on the command line.
 *
 * There is no mac build being shipped today, and this is four lines rather than
 * a maintained platform: without them a `mailto:` link on macOS would open the
 * app to whatever screen it was last on, which is the silent no-op this whole
 * feature exists to remove. `open-url` must be registered at module scope — it
 * can fire before `whenReady` resolves.
 */
app.on('open-url', (event, url) => {
  event.preventDefault()
  revealWindow()
  deliverShare(shareFromMailto(url))
})

/**
 * Bring the window to the user, whatever state it is in.
 *
 * `show()` on its own is not enough: a *minimised* window still counts as
 * shown, so `show()` does nothing and the click reads as broken. Restore
 * first, then show, then focus.
 */
function revealWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

// ---------------------------------------------------------------------------
// Sharing in
//
// Windows has no share sheet for a Win32 application. The real Share charm is
// MSIX-only and this app ships as an NSIS installer and a portable exe, so the
// two routes that do exist are the ones wired up here:
//
//   mailto:  — a link followed from a browser, a PDF, or another app
//   Send To  — a shortcut in %APPDATA%\Microsoft\Windows\SendTo, created by
//              the installer, which Explorer offers on right-click
//
// Both arrive the same way: the OS starts the executable with the payload on
// the command line. With the single-instance lock in place that is either this
// process's own `process.argv` (cold) or the argv `second-instance` hands over
// (warm), so one parser serves both.
// ---------------------------------------------------------------------------

/**
 * A share that has nowhere to go yet.
 *
 * On a cold `mailto:` launch the payload is parsed at module scope, before
 * `whenReady`, and the window it belongs in does not exist for another second
 * or so. The preload script buffers across "page loaded, React not mounted";
 * this buffers across "no page at all", which is the half preload cannot see.
 */
let pendingShare: SharePayload | null = null
/** Whether the current window has finished loading — see `flushShare`. */
let rendererLoaded = false

function deliverShare(share: SharePayload | null): void {
  if (!share) return
  pendingShare = share
  flushShare()
}

/**
 * Hand the payload to the renderer, or hold it until there is one.
 *
 * `webContents.send` into a page that has not finished loading is dropped
 * silently — there is no listener yet, because the preload script's own
 * `ipcRenderer.on` has not run. So the send waits for `did-finish-load`, which
 * `createWindow` wires to call back here.
 */
function flushShare(): void {
  if (!pendingShare || !rendererLoaded) return
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send(IPC.share, pendingShare)
  pendingShare = null
}

/*
 * The cold path: this process *is* the launch.
 *
 * Read once, at module scope, next to the `--hidden` read it sits beside in
 * `process.argv` — and not again afterwards, for the same reason `--hidden` is
 * consumed once: the arguments stay in `process.argv` for the life of the
 * process, so re-reading them would re-open the same shared file every time a
 * window was created.
 */
pendingShare = shareFromArgv(process.argv)

/**
 * Everything on a command line that means "write a message about this".
 *
 * The argument list is not just the payload. `argv[0]` is always the
 * executable, an unpackaged run adds the script path as `argv[1]`, and both
 * Chromium and Electron append switches of their own (`--allow-file-access-
 * from-files`, `--original-process-start-time=…`) that must not be mistaken for
 * filenames. So: the leading entries are dropped by count, anything beginning
 * with `-` is skipped wherever it appears, and what is left is judged by what
 * it looks like.
 *
 * Returns null rather than an empty payload when nothing matched, because
 * "someone double-clicked the Start menu shortcut" and "someone shared a file"
 * both come through here and only the second should move the user's screen.
 */
function shareFromArgv(argv: string[]): SharePayload | null {
  // Packaged: [exe, ...args]. Unpackaged: [electron, mainScript, ...args].
  const args = argv.slice(app.isPackaged ? 1 : 2)
  const merged: SharePayload = {}
  const attachments: Attachment[] = []

  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length === 0) continue
    if (arg.startsWith('-')) continue

    if (/^mailto:/i.test(arg)) {
      const parsed = shareFromMailto(arg)
      if (parsed) mergeShare(merged, parsed)
      continue
    }

    // Send To hands over real paths, one argument each. A path that is not
    // there — a stale shortcut, a UNC share that went away — is skipped rather
    // than reported: the user asked to write a mail, not to be told about
    // their filesystem, and the compose screen still opens for the rest.
    const attachment = attachmentAt(arg, attachments.length)
    if (attachment) attachments.push(attachment)
  }

  // Explorer caps a Send To selection well below this, but the command line is
  // not only Explorer's to write. Same limit as `IPC.attachPaths`.
  if (attachments.length > 0) merged.attachments = attachments.slice(0, 50)
  return Object.keys(merged).length > 0 ? merged : null
}

/** One real file on disk, described the way `IPC.attachPaths` describes one. */
function attachmentAt(filePath: string, index: number): Attachment | null {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) return null
    return {
      id: `att_${Date.now()}_${index}`,
      name: path.basename(filePath),
      size: stat.size,
      mime: guessMime(filePath),
      /*
       * `path`, not `copy`, and the distinction matters later: `copy` claims
       * this is an app-private snapshot that will still be there next week, and
       * `snapshotAttachments` skips taking one for anything already marked that
       * way. This is the user's own file where they keep it — exactly what
       * `attachPaths` produces for a drag-and-drop, and it goes through the
       * same snapshot step if the message is scheduled rather than sent now.
       */
      source: 'path',
      path: filePath,
      addedAt: Date.now(),
      inline: false,
    }
  } catch {
    // Not a path, or not reachable. Either way there is nothing to attach and
    // nothing worth saying — a stray command-line argument is not an error.
    return null
  }
}

/**
 * A `mailto:` URI, per RFC 6068.
 *
 * Parsed by hand rather than with `new URL()`. `mailto:` is an opaque scheme:
 * `URL` will accept it, but it puts the whole of `someone@example.com?subject=x`
 * into `pathname` and leaves `searchParams` empty, so the query has to be split
 * off manually anyway.
 *
 * `decodeURIComponent`, not `URLSearchParams`. The latter decodes `+` as a
 * space, which is correct for an HTML form body and wrong here — RFC 6068
 * requires a space to be written `%20`, and a `+` in an address is a real
 * character that Gmail and others use for tagged addresses. Decoding it as a
 * space would rewrite `me+news@example.com` into an address that does not
 * exist.
 */
function shareFromMailto(uri: string): SharePayload | null {
  if (!/^mailto:/i.test(uri)) return null
  const share: SharePayload = {}
  try {
    const rest = uri.slice('mailto:'.length)
    const mark = rest.indexOf('?')
    const recipients = mark < 0 ? rest : rest.slice(0, mark)
    const query = mark < 0 ? '' : rest.slice(mark + 1)

    const to = splitAddresses(decodeURIComponent(recipients))
    if (to.length > 0) share.to = to

    for (const pair of query.split('&')) {
      if (!pair) continue
      const equals = pair.indexOf('=')
      if (equals < 0) continue
      const field = pair.slice(0, equals).toLowerCase()
      const value = decodeURIComponent(pair.slice(equals + 1))
      if (field === 'subject' && value) share.subject = value
      else if (field === 'body' && value) share.body = value
      // A URI may spell the recipients both ways at once (RFC 6068 §5), so a
      // `to=` adds to the list in front of the `?` rather than replacing it.
      else if (field === 'to') share.to = [...(share.to ?? []), ...splitAddresses(value)]
      else if (field === 'cc') share.cc = [...(share.cc ?? []), ...splitAddresses(value)]
      else if (field === 'bcc') share.bcc = [...(share.bcc ?? []), ...splitAddresses(value)]
      // Every other hfield is ignored on purpose. A link on a web page must not
      // be able to set arbitrary headers on mail this user has not written yet.
    }
  } catch {
    // A malformed percent-escape throws out of `decodeURIComponent`. Whatever
    // was read before it is kept — half an address list is still a better
    // compose screen than none — and the rest is dropped.
  }
  return Object.keys(share).length > 0 ? share : null
}

function splitAddresses(list: string): string[] {
  return list
    .split(',')
    .map((one) => one.trim())
    .filter((one) => one.length > 0)
}

/** Fold a second payload into the first, concatenating the address lists. */
function mergeShare(into: SharePayload, from: SharePayload): void {
  if (from.to) into.to = [...(into.to ?? []), ...from.to]
  if (from.cc) into.cc = [...(into.cc ?? []), ...from.cc]
  if (from.bcc) into.bcc = [...(into.bcc ?? []), ...from.bcc]
  if (from.subject) into.subject = from.subject
  if (from.body) into.body = from.body
}

/**
 * How stale the window's `blur` may be and still count as "the tray click is
 * what took the focus away".
 *
 * See `toggleWindowFromTray`. Measured on Windows 11 with Electron 43: the
 * shell deactivates the window and *then* delivers the tray notification, and
 * the gap between the two is a few milliseconds. 400ms is that measurement with
 * a wide margin for a loaded machine, and is still far shorter than any human
 * sequence of "click another app, then go for the tray icon".
 */
const TRAY_DISMISS_GRACE_MS = 400

/** When `mainWindow` last lost focus. See `toggleWindowFromTray`. */
let lastBlurAt = 0

/**
 * One click on the tray icon toggles the window.
 *
 * Three starting states and only one of them means "hide": the window is in
 * front of the user and they clicked the icon to put it away. A window that is
 * merely *visible* is not the same thing — it can be minimised (which Electron
 * still reports as visible, the trap this function exists to avoid) or sitting
 * behind a browser, and in both of those cases the click means "bring it here".
 *
 * Asking `isFocused()` is the obvious way to tell those apart and it is the
 * wrong one, which is why this used to only ever show the window and never hide
 * it. On Windows the shell takes the foreground for itself the moment the tray
 * icon is pressed, and only afterwards posts the notification that becomes this
 * event — so by the time we are asked, the window we are being asked about has
 * already been deactivated and `isFocused()` is false *whatever* the user was
 * looking at. Measured on 0.1.18 against the shipped build: window visible, not
 * minimised, foreground per the OS, and three consecutive tray clicks left it
 * exactly where it was. `BrowserWindow.getFocusedWindow()` is null at the same
 * instant, so there is no second opinion to ask for.
 *
 * What still distinguishes the two cases is *when* the focus was lost. A window
 * the user is looking at was focused until this click took it away, so its blur
 * is milliseconds old. A window buried behind a browser lost focus when they
 * switched to the browser — seconds or minutes ago. So the question becomes
 * "was this window focused immediately before the click", and `lastBlurAt`
 * answers it. `isFocused()` is still consulted first, because a shell that does
 * *not* steal the foreground would leave the window genuinely focused and there
 * is no reason to make that case depend on a timer.
 *
 * Hiding is not unconditional. `minimiseToTray` is the user saying whether the
 * tray is somewhere they are willing to let a window go; with it off, the
 * window goes to the taskbar instead, because making it vanish into an icon
 * they have declined to depend on is how a window gets lost.
 */
function toggleWindowFromTray(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  const justBlurred = lastBlurAt > 0 && Date.now() - lastBlurAt <= TRAY_DISMISS_GRACE_MS
  const inFront =
    mainWindow.isVisible() &&
    !mainWindow.isMinimized() &&
    (mainWindow.isFocused() || justBlurred)
  if (inFront) {
    if (desktopPrefs.minimiseToTray) mainWindow.hide()
    else mainWindow.minimize()
    return
  }
  revealWindow()
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

/**
 * The window's own size, remembered across launches.
 *
 * Lives in `userData` and never in the data folder, for the same reason the
 * folder pointer does: it is a property of this screen on this machine, and
 * syncing it would have a laptop and a desktop fighting over one rectangle.
 *
 * It exists because the compose screen's message box is the only thing on that
 * card with `flex-grow` — every pixel the window gains lands in it. Opening at
 * a fixed 880px and forgetting that the user maximised was capping the box at
 * about eleven lines however large their display was.
 */
type WindowState = { width: number; height: number; x?: number; y?: number; maximized?: boolean }

function windowStatePath(): string {
  return path.join(app.getPath('userData'), 'window.json')
}

function readWindowState(): WindowState | null {
  try {
    const parsed = JSON.parse(readFileSync(windowStatePath(), 'utf8')) as Partial<WindowState>
    // A saved rectangle is only usable if it is still a rectangle. Corrupt or
    // half-written JSON must degrade to the default size, never to a 0x0
    // window the user cannot find or grab.
    if (typeof parsed.width !== 'number' || typeof parsed.height !== 'number') return null
    if (parsed.width < 880 || parsed.height < 620) return null
    return {
      width: Math.round(parsed.width),
      height: Math.round(parsed.height),
      x: typeof parsed.x === 'number' ? Math.round(parsed.x) : undefined,
      y: typeof parsed.y === 'number' ? Math.round(parsed.y) : undefined,
      maximized: parsed.maximized === true,
    }
  } catch {
    return null
  }
}

/**
 * Saved on resize and on close, and deliberately not on every frame of a drag:
 * `resize` fires continuously, and `writeFileSync` per frame would stutter a
 * window someone is still dragging. The debounce means the last size wins.
 *
 * The *restored* bounds are what is stored, never the maximised ones — a
 * maximised window reports the whole screen, and restoring that as a normal
 * window on a smaller display would put the title bar off-screen.
 */
let saveWindowTimer: NodeJS.Timeout | null = null
function saveWindowState(): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return
  const bounds = mainWindow.getNormalBounds()
  const state: WindowState = {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    maximized: mainWindow.isMaximized(),
  }
  try {
    writeFileSync(windowStatePath(), JSON.stringify(state), 'utf8')
  } catch {
    // A window size is not worth a dialog. Next launch uses the default.
  }
}

function scheduleWindowSave(): void {
  if (saveWindowTimer) clearTimeout(saveWindowTimer)
  saveWindowTimer = setTimeout(saveWindowState, 400)
}

/**
 * Schemes that never leave this machine, so nothing about them is worth
 * inspecting: the packaged renderer itself (`file:`), sanitized inline images
 * and attachment previews (`data:`), the Blob a "back up" hands to the download
 * handler (`blob:`), and the DevTools front end, which is a page Chromium loads
 * from inside itself.
 */
const LOCAL_SCHEMES = new Set([
  'data:',
  'blob:',
  'about:',
  'devtools:',
  'chrome:',
  'chrome-extension:',
])

function isLocalRequest(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // Unparseable is not "harmless" — it is "unknown", and the whole point of
    // this function is to answer only for what it can actually read.
    return false
  }
  if (parsed.protocol === 'file:') return !parsed.host
  if (LOCAL_SCHEMES.has(parsed.protocol)) return true
  if (!DEV_SERVER || parsed.host !== ENTRY.host) return false
  return parsed.protocol === ENTRY.protocol ||
    parsed.protocol === (ENTRY.protocol === 'https:' ? 'wss:' : 'ws:')
}

/**
 * The network backstop, and the permission one.
 *
 * Three things already stop a received message from phoning home: the sanitizer
 * rewrites every remote `src` out of the HTML, the CSP in `index.html` allows
 * `self`/`data:`/`blob:` and nothing else, and the body frame has no scripts to
 * run. All three live in the renderer's own document, which is to say all three
 * are one mistake away from being bypassed — an unsanitized string reaching
 * `innerHTML`, a CSP directive loosened for some future feature — and until now
 * there was nothing underneath them. This is the layer that does not care how a
 * request was formed, only where it is going.
 *
 * It cannot affect anything the main process fetches. Remote images
 * (`remoteImage.ts`), feeds (`feedFetch.ts`), update checks (`updater.ts`) and
 * OAuth token exchange (`oauth.ts`) all go through Node's own `http`/`https`/
 * `fetch`, which never touches an Electron session — verified across those four
 * files, not assumed. The OAuth consent page opens in the user's browser and its
 * reply arrives on a loopback listener, also outside this. What remains is the
 * renderer, which by design makes no network requests at all: the only `fetch`
 * in `src/` reads a `data:` URL back into a Blob.
 *
 * Requests with no `webContentsId` are left alone. Those are Chromium's own —
 * the spellcheck dictionary being the one that matters here, since
 * `spellcheck: true` is on — and cancelling browser-initiated traffic to stop
 * renderer-initiated traffic would be trading a working feature for nothing.
 *
 * Safe to call again: a session takes one `onBeforeRequest` listener and one
 * permission handler, and a second call replaces rather than stacks.
 */
function hardenSession(): void {
  const ses = session.defaultSession

  ses.webRequest.onBeforeRequest((details, callback) => {
    if (details.webContentsId === undefined || isLocalRequest(details.url)) {
      callback({ cancel: false })
      return
    }
    // A blocked URL may contain a message ID, email address or bearer token.
    console.error(`[aevistle] blocked a ${details.resourceType} request from the renderer`)
    callback({ cancel: true })
  })

  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (!mainWindow || contents !== mainWindow.webContents || !details.isMainFrame ||
        !isAppPage(details.requestingUrl)) {
      callback(false)
      return
    }
    /*
     * The camera, and only the camera.
     *
     * A mail client has no use for one, but this window also hosts
     * `PairingScanner` — "join with a code" points a webcam at another device's
     * QR — so a blanket refusal would break a feature that works today. Electron
     * spends one permission on camera and microphone together, and `mediaTypes`
     * is how they are told apart: video is asked for by the scanner, audio by
     * nothing in this app.
     */
    if (permission === 'media') {
      const wanted = 'mediaTypes' in details ? (details.mediaTypes ?? []) : []
      const cameraOnly = wanted.length > 0 && wanted.every((type) => type === 'video')
      if (!cameraOnly) {
        console.error(`[aevistle] denied a media permission request for [${wanted.join(', ')}]`)
      }
      callback(cameraOnly)
      return
    }

    /*
     * Writing to the clipboard, sanitized. "Copy image" in the lightbox goes
     * through `navigator.clipboard.write`, which asks for this. The read side is
     * deliberately not here: nothing in the app reads the clipboard through the
     * async API, and granting it would let a page take whatever the user last
     * copied — frequently a password.
     */
    if (permission === 'clipboard-sanitized-write') {
      callback(true)
      return
    }

    // Everything else. Geolocation, notifications (the app posts its own from
    // the main process), microphone, MIDI, HID, serial, USB, screen capture,
    // idle detection, window management — none of them has a caller in this
    // codebase, so a request for one is either a mistake or something that got
    // in, and both are worth a line in the log rather than a silent grant.
    console.error(`[aevistle] denied a "${permission}" permission request`)
    callback(false)
  })
}

function createWindow(): void {
  // Before the window exists, so there is no frame-shaped gap during which the
  // renderer's first requests are unguarded.
  hardenSession()

  const saved = readWindowState()
  mainWindow = new BrowserWindow({
    // Sized for the serif type scale: 16 px body text needs more line length
    // than the 14 px it replaced before the layout starts feeling cramped.
    // Only the fallback: a remembered size wins, and a remembered maximised
    // state is applied below once the window exists.
    width: saved?.width ?? 1280,
    height: saved?.height ?? 880,
    ...(saved?.x !== undefined && saved?.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: 880,
    minHeight: 620,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161b' : '#eceef1',
    autoHideMenuBar: true,
    title: 'Aevistle',
    webPreferences: {
      preload: path.join(DIRNAME, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: true,
      /*
       * Electron's built-in PDF viewer is a plugin, and without this it does
       * not exist — a PDF attachment opens into an empty frame with no error.
       * It does not re-enable NPAPI or anything like it; the only thing it
       * turns on in a modern Electron is the PDF viewer, and the frame that
       * uses it is `sandbox=""` with an opaque origin.
       */
      plugins: true,
      /*
       * Closing the window hides it to the tray rather than destroying it
       * (see the `close` handler below) precisely so mail can keep arriving
       * in the background — but Chromium's default timer throttling for
       * hidden/occluded pages defeats that: `AppState`'s periodic mail-check
       * timer, the fallback `imapIdle.ts` itself documents as "never the only
       * way mail arrives", would get starved for as long as the window stays
       * off-screen. `false` keeps the page's visibility state "visible" so
       * that timer runs on schedule whether or not anyone can see the window.
       */
      backgroundThrottling: false,
    },
  })

  /* Maximise before the first paint, not after: `show()` on a restored window
     followed by `maximize()` is a visible jump, and the renderer would lay the
     compose form out twice at two different heights. */
  if (saved?.maximized) mainWindow.maximize()

  // The renderer only pushes badge counts on *change* (see the effect in
  // `App.tsx`), so a window created after the last push — the ordinary case,
  // since this runs before the renderer has loaded at all — would otherwise
  // start with no overlay even while unread mail or an armed reminder exist.
  applyBadgeCounts(lastBadgeCounts)

  /*
   * Started by the OS at login means started for the schedule. Showing the
   * window would make "start with the computer" feel like an intrusion every
   * morning, and the tray icon is already there to open it.
   */
  mainWindow.once('ready-to-show', () => {
    // Only the *first* window of the session may stay hidden. `--hidden` is
    // still in `process.argv` for as long as the process lives, so re-reading
    // it would mean that every later window — the one the tray icon asks for,
    // most of all — also refused to appear.
    if (launchedHidden && tray) {
      launchedHidden = false
      return
    }
    mainWindow?.show()
  })

  mainWindow.on('resize', scheduleWindowSave)
  mainWindow.on('move', scheduleWindowSave)
  mainWindow.on('maximize', scheduleWindowSave)
  mainWindow.on('unmaximize', scheduleWindowSave)

  // The only reader is `toggleWindowFromTray`, which cannot use `isFocused()`
  // to tell "the user is looking at this" from "this is buried behind a
  // browser" — see the comment there. A fresh window has never been focused, so
  // the timestamp starts cleared rather than inheriting the last window's.
  lastBlurAt = 0
  mainWindow.on('blur', () => {
    lastBlurAt = Date.now()
  })

  /*
   * A share waiting for a window now has one.
   *
   * `did-finish-load` rather than `ready-to-show`, and that is the load-bearing
   * part: `ready-to-show` fires when there is a frame to paint, which can be
   * before the preload script's `ipcRenderer.on` has run — and a send with no
   * listener on the other end is dropped without a word. It also fires again on
   * every reload, which is what makes this correct in dev with hot reload
   * rather than only on first paint.
   */
  rendererLoaded = false
  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || !isAppPage(mainWindow.webContents.getURL())) return
    rendererLoaded = true
    flushShare()
  })

  // Any attempt to open a new window goes to the OS browser, never to a new
  // Electron window with our preload attached.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalSafely(url)
    return { action: 'deny' }
  })

  // Saving a file the renderer produced.
  //
  // "Back up" and "move reminders to another device" both hand the user a
  // Blob through `<a download>`. Without this handler, that measurably does
  // the wrong thing in the packaged build: no dialog appears, and the file
  // lands in the Downloads folder named `<random-guid>.tmp` — the
  // `suggestedFilename` is discarded entirely. Measured on 0.1.7: a 23-byte
  // payload arrived as `3901de1a-…-884a3f6db676.tmp`, 23 bytes, correct
  // content, unrecognisable name.
  //
  // That is why both features read as broken. Nothing visibly happens; and
  // even someone who finds the file cannot restore it, because the restore
  // picker filters on `.aevistle,application/json` and a `.tmp` is not
  // offered. Export appearing to fail and import appearing to fail were the
  // same defect seen from two ends.
  //
  // `showSaveDialogSync` rather than the promise form because `setSavePath`
  // is only honoured inside this callback — returning first and resolving
  // later puts us back on the default path. It blocks the main process while
  // the dialog is open, which is acceptable for an explicitly user-initiated
  // save and is bounded by how long they take to click.
  mainWindow.webContents.session.on('will-download', (_event, item) => {
    const suggested = item.getFilename() || 'aevistle-export'
    const ext = path.extname(suggested).replace(/^\./, '')
    const saveOptions = {
      defaultPath: path.join(app.getPath('downloads'), suggested),
      ...(ext
        ? {
            filters: [
              { name: ext.toUpperCase(), extensions: [ext] },
              { name: 'All files', extensions: ['*'] },
            ],
          }
        : {}),
    }
    // Parented to the window when there is one, so the dialog is modal to it
    // rather than a stray top-level window someone can lose behind the app.
    const owner = mainWindow
    const target = owner
      ? dialog.showSaveDialogSync(owner, saveOptions)
      : dialog.showSaveDialogSync(saveOptions)

    if (!target) {
      // Cancelling is a normal outcome, not a failure, but it must not leave
      // the half-written temp file behind.
      item.cancel()
      mainWindow?.webContents.send(IPC.downloadDone, { ok: false, cancelled: true, name: suggested })
      return
    }

    item.setSavePath(target)
    item.once('done', (_e, state) => {
      // The renderer used to toast "exported" the instant the click handler
      // ran, which said "saved" even when the dialog was cancelled or the
      // disk was full. Now it waits to be told what actually happened.
      mainWindow?.webContents.send(IPC.downloadDone, {
        ok: state === 'completed',
        cancelled: false,
        name: path.basename(target),
        path: target,
        state,
      })
    })
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAppPage(url)) {
      event.preventDefault()
      void openExternalSafely(url)
    }
  })
  mainWindow.webContents.on('will-redirect', (event) => {
    if (event.isMainFrame && !isAppPage(event.url)) event.preventDefault()
  })

  if (DEV_SERVER) void mainWindow.loadURL(DEV_SERVER)
  else void mainWindow.loadFile(INDEX_FILE)

  // Closing the window keeps the scheduler alive in the tray; quitting is
  // explicit. Without this, "send at 3am" would only work if the user left the
  // window open, which nobody does.
  mainWindow.on('close', (event) => {
    // Written straight away rather than through the debounce: on a real quit
    // the timer would never fire, and the last resize before closing is
    // exactly the size the user meant to keep.
    saveWindowState()
    if (!quitting && tray && desktopPrefs.minimiseToTray) {
      event.preventDefault()
      mainWindow?.hide()
      return
    }
    // The switch is off, so closing means closing. `window-all-closed` will
    // not do it for us — it deliberately keeps the process alive whenever a
    // tray icon exists, which is the behaviour the user just turned off.
    if (!quitting) {
      quitting = true
      app.quit()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function createTray(): void {
  // The tray icon is what keeps the app alive after the window is closed, which
  // is the whole point of a scheduler — so a missing asset must not silently
  // cost the user their 07:00 send. `nativeImage` returns an empty image for a
  // path that does not exist instead of throwing, and `new Tray(<empty>)` is
  // what actually throws, so both are handled and there is a drawn fallback.
  const candidates = [
    path.join(DIRNAME, '..', 'build', 'tray.png'),
    path.join(process.resourcesPath ?? '', 'build', 'tray.png'),
  ]

  let icon = nativeImage.createEmpty()
  for (const candidate of candidates) {
    const loaded = nativeImage.createFromPath(candidate)
    if (!loaded.isEmpty()) {
      icon = loaded
      break
    }
  }
  if (icon.isEmpty()) icon = fallbackTrayIcon()
  trayBaseIcon = icon

  try {
    tray = new Tray(icon)
  } catch {
    tray = null
    return
  }

  tray.setToolTip('Aevistle')
  refreshTrayMenu()
  // Counts that arrived before the tray existed — the renderer pushes only on
  // change, so a tray created after that push would sit unbadged all day.
  applyBadgeCounts(lastBadgeCounts)

  // Windows delivers a single left click as `click`, and a double click as
  // `click` *followed by* `double-click`. Handling both with different
  // behaviour would make one double click toggle twice and flicker, so the
  // second gesture is deliberately left unbound here.
  tray.on('click', toggleWindowFromTray)
  if (process.platform === 'darwin') tray.on('double-click', revealWindow)
}

/**
 * (Re)draw the tray menu in `uiLocale`.
 *
 * Electron has no way to relabel an existing menu, so the whole template is
 * rebuilt. That is cheap and happens only when the language changes.
 */
function refreshTrayMenu(): void {
  if (!tray) return
  const label = (
    key:
      | 'tray.open'
      | 'tray.compose'
      | 'tray.quit'
      | 'tray.schedule'
      | 'tray.logs'
      | 'tray.pauseAll'
      | 'tray.resumeAll'
      | 'tray.nothingDue'
      | 'tray.nextAt',
  ) => tr(uiLocale, key)

  const send = (command: TrayCommand) => () => {
    revealWindow()
    mainWindow?.webContents.send(IPC.trayCommand, command)
  }

  /**
   * When the next reminder actually goes out.
   *
   * This is the one thing worth putting in a tray menu that is otherwise just
   * shortcuts: the window is closed, the app is a small icon, and the only
   * question anyone has is "is it still going to fire?". A menu that cannot
   * answer that is a menu with no reason to be read.
   */
  const jobs = scheduler.snapshot().filter((j) => j.enabled)
  const next = jobs
    .flatMap((j) => j.occurrences)
    .filter((t) => t > Date.now())
    .sort((a, b) => a - b)[0]
  const anyEnabled = jobs.length > 0

  const nextLabel =
    next === undefined
      ? label('tray.nothingDue')
      : `${label('tray.nextAt')} ${new Date(next).toLocaleString(uiLocale)}`

  tray.setContextMenu(
    Menu.buildFromTemplate([
      // Disabled on purpose: it is a readout, not a command. Making it
      // clickable would invite the guess that clicking sends it now.
      { label: nextLabel, enabled: false },
      { type: 'separator' },
      { label: label('tray.open'), click: revealWindow },
      { label: label('tray.compose'), click: send('compose') },
      { label: label('tray.schedule'), click: send('schedule') },
      { label: label('tray.logs'), click: send('logs') },
      { type: 'separator' },
      anyEnabled
        ? { label: label('tray.pauseAll'), click: send('pauseAll') }
        : { label: label('tray.resumeAll'), click: send('resumeAll') },
      { type: 'separator' },
      {
        label: label('tray.quit'),
        click: () => {
          quitting = true
          app.quit()
        },
      },
    ]),
  )
}

/**
 * The closest supported locale for the OS display language.
 *
 * `app.getLocale()` is only reliable after the `ready` event, so this is called
 * lazily rather than at module scope — Electron returns `''` before then, which
 * would silently pin every machine to English.
 */
function systemLocale(): LocaleId {
  const raw = (app.isReady() ? app.getLocale() : '').toLowerCase()
  if (!raw) return 'en'
  if (raw.startsWith('zh')) return 'zh-CN'
  const base = raw.split('-')[0]
  const match = SUPPORTED_LOCALES.find((id) => id === raw || id.split('-')[0] === base)
  return match ?? 'en'
}

/**
 * A 16×16 accent-coloured square, drawn from raw pixels.
 *
 * Not pretty, but a tray entry the user can right-click is the difference
 * between "schedules keep running" and "closing the window stopped everything",
 * so there is always one even if the packaged asset went missing.
 */
function fallbackTrayIcon(): Electron.NativeImage {
  const size = 16
  const pixels = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    pixels[i * 4 + 0] = 0xe5 // B
    pixels[i * 4 + 1] = 0x46 // G
    pixels[i * 4 + 2] = 0x4f // R
    pixels[i * 4 + 3] = 0xff // A
  }
  return nativeImage.createFromBuffer(pixels, { width: size, height: size })
}

/**
 * A compact 3×5 bitmap font, digits and `+` only — everything `badgeIcon`
 * below ever has to draw. `'1'` is an ink pixel, anything else is not.
 */
const BADGE_FONT: Record<string, string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '010', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'],
}

/**
 * A small round taskbar-overlay badge with a 1–2 character count, drawn from
 * raw pixels — the same reasoning as `fallbackTrayIcon` above applies twice
 * over here: `setOverlayIcon` needs a real image the instant unread mail or
 * an armed reminder exists, and there is no packaged asset to go missing in
 * the first place since the number changes on every call.
 *
 * Capped at `"9+"` rather than the sidebar's `"99+"` (see `navBadgeText` in
 * `App.tsx`) — three characters do not read at the size Windows actually
 * renders a taskbar overlay at, and two barely do. The brand colour matches
 * `fallbackTrayIcon`'s, both written in the BGRA byte order
 * `nativeImage.createFromBuffer` expects.
 */
function badgeIcon(count: number): Electron.NativeImage {
  const text = count > 9 ? '9+' : String(Math.max(0, count))
  const size = 32
  const pixels = Buffer.alloc(size * size * 4) // fully transparent until painted

  const setPixel = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    const i = (y * size + x) * 4
    pixels[i + 0] = b
    pixels[i + 1] = g
    pixels[i + 2] = r
    pixels[i + 3] = a
  }

  const cx = size / 2
  const cy = size / 2
  const radius = size / 2 - 1
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - cx + 0.5
      const dy = y - cy + 0.5
      if (dx * dx + dy * dy <= radius * radius) setPixel(x, y, 0x4f, 0x46, 0xe5, 0xff)
    }
  }

  const scale = 3
  const glyphWidth = 3 * scale
  const glyphHeight = 5 * scale
  const gap = Math.round(scale * 1.2)
  const totalWidth = text.length * glyphWidth + (text.length - 1) * gap
  const startX = Math.round((size - totalWidth) / 2)
  const startY = Math.round((size - glyphHeight) / 2)

  for (let ci = 0; ci < text.length; ci++) {
    const glyph = BADGE_FONT[text[ci]]
    if (!glyph) continue
    const ox = startX + ci * (glyphWidth + gap)
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 3; col++) {
        if (glyph[row][col] !== '1') continue
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            setPixel(ox + col * scale + sx, startY + row * scale + sy, 0xff, 0xff, 0xff, 0xff)
          }
        }
      }
    }
  }

  return nativeImage.createFromBuffer(pixels, { width: size, height: size })
}

/**
 * Draw or clear the taskbar overlay from the renderer's latest counts.
 *
 * `setOverlayIcon` is Windows-only — Electron no-ops it elsewhere, but the
 * call is still wrapped in `try/catch` because "no-op" is the documented
 * behaviour, not a guarantee for every Electron version this app has shipped
 * against, and a badge is not worth a crashed main process over.
 */
function applyBadgeCounts(counts: BadgeCounts): void {
  lastBadgeCounts = counts
  const total = Math.max(0, counts.unread) + Math.max(0, counts.armed)
  const description =
    `${tr(uiLocale, 'nav.inbox')}: ${counts.unread} · ${tr(uiLocale, 'nav.schedule')}: ${counts.armed}`
  if (mainWindow) {
    try {
      if (total <= 0) mainWindow.setOverlayIcon(null, '')
      else mainWindow.setOverlayIcon(badgeIcon(total), description)
    } catch {
      // Platform does not support it, or the window was mid-teardown — either
      // way there is nothing actionable to do about it.
    }
  }
  // The tray outlives the window — with the window closed it is the only place
  // an unread count can appear at all, so it must not sit behind the
  // `mainWindow` guard above.
  if (tray && trayBaseIcon) {
    try {
      if (total <= 0) {
        tray.setImage(trayBaseIcon)
        tray.setToolTip('Aevistle')
      } else {
        tray.setImage(trayBadgedIcon(trayBaseIcon, total))
        tray.setToolTip(`Aevistle — ${description}`)
      }
    } catch {
      // Same contract as the overlay: a badge is never worth a crash.
    }
  }
}

/**
 * The tray icon with the unread badge drawn over its bottom-right quarter.
 *
 * Composited by hand in a pixel buffer because the main process has no canvas:
 * `badgeIcon` above already rasterises the circle and the digits at 32px, and
 * this scales that to 10px and alpha-blends it onto a 16px copy of the base —
 * the same corner, proportion and brand colour as the taskbar overlay, so the
 * two badges read as one feature. Rebuilt on every change rather than cached:
 * it is a 16×16 buffer and the count changes at most once per sync.
 */
function trayBadgedIcon(base: Electron.NativeImage, count: number): Electron.NativeImage {
  const size = 16
  const badgeSize = 10
  const out = Buffer.from(base.resize({ width: size, height: size }).toBitmap())
  const badge = badgeIcon(count).resize({ width: badgeSize, height: badgeSize }).toBitmap()
  const off = size - badgeSize
  for (let y = 0; y < badgeSize; y++) {
    for (let x = 0; x < badgeSize; x++) {
      const si = (y * badgeSize + x) * 4
      const a = badge[si + 3] / 255
      if (a <= 0.05) continue
      const di = ((off + y) * size + (off + x)) * 4
      for (let c = 0; c < 3; c++) out[di + c] = Math.round(badge[si + c] * a + out[di + c] * (1 - a))
      out[di + 3] = Math.max(out[di + 3], badge[si + 3])
    }
  }
  return nativeImage.createFromBuffer(out, { width: size, height: size })
}

/**
 * The window icon, loaded once and reused for every notification.
 *
 * Windows draws a toast with whatever icon it can find, and for an
 * unsigned-shortcut development run that is frequently nothing at all — a
 * notification that arrives with a blank square beside it does not read as
 * coming from this app, which is half of "the notifications are not good
 * enough". `build/icon.png` is the same 512px asset electron-builder installs
 * as the app icon, so the toast matches the Start-menu entry by construction.
 *
 * Resolved lazily and cached, including the empty result: `createFromPath`
 * costs a synchronous file read, and a notification about newly arrived mail is
 * raised on a timer that may fire every five minutes for the life of the
 * process.
 */
let notificationIcon: Electron.NativeImage | null = null

function iconForNotification(): Electron.NativeImage | undefined {
  if (!notificationIcon) {
    const candidates = [
      path.join(DIRNAME, '..', 'build', 'icon.png'),
      path.join(process.resourcesPath ?? '', 'build', 'icon.png'),
    ]
    notificationIcon = nativeImage.createEmpty()
    for (const candidate of candidates) {
      const loaded = nativeImage.createFromPath(candidate)
      if (!loaded.isEmpty()) {
        notificationIcon = loaded
        break
      }
    }
  }
  return notificationIcon.isEmpty() ? undefined : notificationIcon
}

/**
 * Every notification this process raises, in one place.
 *
 * It exists because there were two — the scheduler's failure toast and the
 * renderer's IPC handler — and they had already drifted: one carried an icon
 * and a click handler, the other carried neither, so half the app's
 * notifications appeared as an anonymous grey box that did nothing when
 * pressed.
 *
 * A click always raises the window, because a notification whose click is a
 * no-op teaches people not to click them. When `messageId` is present it also
 * sends the id to the renderer, which opens that message — the difference
 * between being told mail arrived and being shown it.
 */
function showNotification(title: string, body: string, messageId?: string): void {
  if (!Notification.isSupported()) return
  const notification = new Notification({ title, body, icon: iconForNotification() })
  notification.on('click', () => {
    revealWindow()
    if (!messageId) return
    /*
     * After `revealWindow`, and tolerant of the window having just been
     * created by it: a click with the app closed to the tray builds a fresh
     * BrowserWindow whose page has not loaded, so the send would go nowhere.
     * The preload holds the id for whoever subscribes first — see
     * `onOpenMessage` there — which makes this safe to fire immediately in
     * both cases rather than needing to wait for `did-finish-load`.
     */
    mainWindow?.webContents.send(IPC.openMessage, messageId)
  })
  notification.show()
}

async function openExternalSafely(url: string): Promise<void> {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
    await shell.openExternal(parsed.toString())
  } catch {
    /* not a URL we are willing to hand to the OS */
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

/**
 * Hand `electron/oauth.ts` the keystore, once.
 *
 * That module deliberately does not import `./store` — it is reached from
 * `mailer.ts` and `imap.ts`, and `scripts/check-socket-drop.mjs` bundles the
 * latter standalone with `electron` marked external. Registering the three
 * methods here keeps the dependency pointing this way round, and means a build
 * that never calls this simply has no OAuth accounts rather than a crash.
 *
 * The refs it passes are derived account ids (`<id>:oauth`), so the same
 * `safeStorage` encryption and the same `secrets.json` cover a refresh token as
 * cover a password. Nothing new is written in the clear.
 */
function registerOAuthStore(): void {
  useOAuthSecretStore({
    read: (ref) => getSecret(ref),
    write: (ref, secret) => setSecret(ref, secret),
    clear: (ref) => deleteSecret(ref),
  })
}

function registerIpc(): void {
  registerOAuthStore()

  // All bridge calls, including those that read credentials or open files,
  // must originate in the live main frame of our own window.
  const ipcMain: Pick<Electron.IpcMain, 'handle'> = {
    handle(channel, listener) {
      electronIpc.handle(channel, (event, ...args) => {
        const frame = event.senderFrame
        if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
            !frame || frame !== event.sender.mainFrame || !isAppPage(frame.url)) {
          throw new Error('Untrusted IPC sender')
        }
        return listener(event, ...args)
      })
    },
  }

  ipcMain.handle(IPC.loadState, () => loadState())
  ipcMain.handle(IPC.saveState, (_e, state: unknown) => saveState(state))

  // Any change to a credential invalidates the connection it authenticated,
  // otherwise the next send would go out over a socket logged in as the old
  // user — which succeeds, silently, from the wrong account.
  ipcMain.handle(IPC.setSecret, (_e, id: string, secret: string, kind?: SecretKind) => {
    if (!kind || kind === 'smtp') invalidateConnection(id)
    return setSecret(id, secret, kind)
  })
  ipcMain.handle(IPC.hasSecret, (_e, id: string, kind?: SecretKind) => hasSecret(id, kind))
  ipcMain.handle(IPC.deleteSecret, async (_e, id: string, kind?: SecretKind) => {
    if (!kind || kind === 'smtp') invalidateConnection(id)
    await deleteSecret(id, kind)
    // The IMAP secret and the cached bodies/attachments it unlocked are
    // deleted together — a credential with no cache to read is a leak
    // waiting to be noticed, not a feature.
    if (kind === 'imap') await deleteAccountInboxCache(id).catch(() => {})
  })
  // `kind` is fixed here, not taken from the renderer — see `PlatformBridge.getSyncSecret`'s doc.
  ipcMain.handle(IPC.getSyncSecret, (_e, keyRef: string) => getSecret(keyRef, 'sync'))

  // --- OAuth2 sign-in ------------------------------------------------------
  //
  // Three methods, and note what none of them is: a way to read a token. The
  // consent flow runs entirely on this side — the loopback listener, the PKCE
  // verifier, the code exchange, the write to the keystore — and what crosses
  // back is an address and a boolean. That is the same posture as
  // `sealAccountSecrets`, and for the same reason: the renderer is where web
  // content runs, and a refresh token that reached it would be a standing
  // mailbox credential sitting in a React tree.

  /**
   * Open the provider's consent page in the real browser and wait for the
   * redirect.
   *
   * Long-running by nature — it resolves when the user has finished signing in,
   * or after five minutes, or when they close the tab. Never rejects; a refusal
   * comes back as `{ ok: false, cancelled: true }`, because a cancelled sign-in
   * is an answer and should not raise the crash modal.
   */
  ipcMain.handle(
    IPC.oauthConsent,
    async (
      _e,
      accountId: string,
      providerId: string,
      loginHint: string,
    ): Promise<OAuthConsentResult> => {
      const result = await runConsent({
        accountId,
        presetId: providerId,
        loginHint: loginHint || undefined,
        // The same guard every other outbound link goes through: http/https
        // only, handed to the OS rather than opened in a window of ours. An
        // embedded WebView would be the one place a native app must never put a
        // provider's password field — see `electron/oauth.ts`'s header.
        openExternal: openExternalSafely,
      })
      // A new grant means the pooled connection is authenticated with a token
      // that is now the wrong one, exactly as a password change does.
      if (result.ok) invalidateConnection(accountId)
      return result
    },
  )

  ipcMain.handle(
    IPC.oauthStatus,
    (_e, accountId: string, providerId: string): Promise<OAuthAccountStatus> =>
      oauthStatusFor(accountId, providerId || undefined),
  )

  /** Forget the grant. The mailbox keeps it until the user revokes it at the provider. */
  ipcMain.handle(IPC.oauthDisconnect, async (_e, accountId: string) => {
    invalidateConnection(accountId)
    invalidateOAuthToken(accountId)
    await forgetOAuthAccount(accountId)
  })

  /**
   * Move mailbox passwords to a paired device without either renderer ever
   * holding one. Both halves stay on this side of the boundary — see
   * `src/core/sync/secretTransport.ts` and `PlatformBridge.sealAccountSecrets`.
   *
   * `keyRef` names a pairing, and only ever reads a `'sync'` secret with it,
   * the same narrowing `IPC.getSyncSecret` above applies for the same reason:
   * a renderer that could pass an arbitrary account id here would have talked
   * this handler into being the secret reader the boundary does not have.
   */
  ipcMain.handle(
    IPC.sealAccountSecrets,
    async (_e, keyRef: string, accountIds: string[]): Promise<SealedAccountSecrets | null> => {
      const syncKey = await getSecret(keyRef, 'sync')
      if (!syncKey) return null
      const secrets: AccountSecret[] = []
      for (const accountId of accountIds) {
        const smtp = await getSecret(accountId, 'smtp')
        const imap = await getSecret(accountId, 'imap')
        if (!smtp && !imap) continue
        secrets.push({ accountId, ...(smtp ? { smtp } : {}), ...(imap ? { imap } : {}) })
      }
      if (secrets.length === 0) return null
      return {
        envelope: await sealAccountSecretBundle(syncKey, secrets),
        accountIds: secrets.map((s) => s.accountId),
      }
    },
  )

  ipcMain.handle(
    IPC.openAccountSecrets,
    async (_e, keyRef: string, envelope: PairingEnvelope): Promise<string[]> => {
      const syncKey = await getSecret(keyRef, 'sync')
      if (!syncKey) throw new Error('no sync key for this pairing')
      const secrets = await openAccountSecretBundle(syncKey, envelope)
      const written: string[] = []
      for (const secret of secrets) {
        // Same invalidation an ordinary password change triggers above: a
        // pooled connection still logged in as the old user would keep sending
        // successfully, from the wrong account, for as long as it stayed open.
        if (secret.smtp) {
          invalidateConnection(secret.accountId)
          await setSecret(secret.accountId, secret.smtp, 'smtp')
        }
        if (secret.imap) await setSecret(secret.accountId, secret.imap, 'imap')
        if (secret.smtp || secret.imap) written.push(secret.accountId)
      }
      return written
    },
  )

  ipcMain.handle(IPC.sendNow, async (_e, draft: MessageDraft, account: MailAccount) => {
    const secret = await getSecret(account.id)
    return sendMail(draft, account, secret)
  })

  ipcMain.handle(IPC.prewarm, async (_e, account: MailAccount) => {
    const secret = await getSecret(account.id)
    return prewarm(account, secret)
  })

  ipcMain.handle(IPC.setDesktopPrefs, async (_e, prefs: DesktopPrefs) => {
    // Coerced rather than trusted: `minimiseToTray` decides whether closing the
    // window quits the app, and `undefined` there would read as "quit".
    const next = {
      minimiseToTray: prefs?.minimiseToTray !== false,
      launchAtLogin: prefs?.launchAtLogin === true,
      // `!== false` rather than `=== true`, so a build of the renderer that
      // predates these two fields keeps the default (announce) instead of
      // silently going quiet on every scheduled send.
      notifyOnSuccess: prefs?.notifyOnSuccess !== false,
      notifyOnFailure: prefs?.notifyOnFailure !== false,
      // `=== true`: this one defaults off, so an absent field must not create
      // a scheduled task. See the field's doc in `ipc-contract.ts`.
      keepReceivingWhenClosed: prefs?.keepReceivingWhenClosed === true,
      /*
       * Three states, not two, and `undefined` is not one of them.
       *
       * A string is the combination the user chose; `null` is the user turning
       * the shortcut off; absent means a renderer that predates the field, and
       * must land on the default rather than on "off" — a build mismatch is not
       * a preference, and silently removing a working shortcut during an update
       * is exactly the kind of change nobody would connect to the update.
       */
      toggleShortcut:
        prefs?.toggleShortcut === null
          ? null
          : typeof prefs?.toggleShortcut === 'string'
            ? prefs.toggleShortcut
            : DEFAULT_TOGGLE_SHORTCUT,
    }
    const loginChanged = next.launchAtLogin !== desktopPrefs.launchAtLogin
    const backgroundChanged =
      next.keepReceivingWhenClosed !== desktopPrefs.keepReceivingWhenClosed
    desktopPrefs = next
    // Only written when it actually changes: this touches the registry on
    // Windows, and the renderer pushes prefs on every settings edit.
    //
    // `app.isPackaged` is not a nicety here. Run from a checkout, `process
    // .execPath` is `node_modules/electron/dist/electron.exe` and the app
    // directory is an argument Electron only gets because npm passed it — so
    // the login item Windows records is `electron.exe --hidden` with no app
    // path at all. At the next boot that launches Electron's built-in
    // "path-to-app" placeholder window instead of Aevistle: a stray window
    // every morning, from a dev run months earlier, that looks nothing like
    // this app and offers no way to work out what put it there.
    //
    // A development build has no business writing to the user's Run key at
    // all. `clearDevLoginItem` below cleans up after the versions that did.
    if (loginChanged && process.platform !== 'linux' && app.isPackaged) {
      try {
        app.setLoginItemSettings({
          openAtLogin: next.launchAtLogin,
          // Started by the OS means started for the schedule, not to be stared
          // at — the tray icon is the whole point of the option.
          args: next.launchAtLogin ? ['--hidden'] : [],
        })
      } catch (error) {
        console.error('[aevistle] could not update the login item:', error)
      }
    }

    /*
     * Only on change, for the same reason the login item is: this shells out
     * to `schtasks`, and the renderer pushes prefs on every settings edit.
     *
     * Awaited so a failure is at least logged before the handler resolves.
     * The switch's own truthfulness is `backgroundMailCheckState`'s job —
     * see the note on `keepReceivingWhenClosed` in `ipc-contract.ts`.
     */
    if (backgroundChanged || !backgroundMailApplied) {
      backgroundMailApplied = true
      await applyBackgroundMailCheck(next.keepReceivingWhenClosed)
    }

    /*
     * Unconditionally, unlike the two above.
     *
     * Registering a global accelerator is a call into this process, not a write
     * to the registry or a shell-out — it costs nothing to repeat, and there is
     * a reason to: the combination can be *lost* without the value changing,
     * when another application starts up and grabs it. Applying only on change
     * would leave the shortcut dead until the next settings edit, with the
     * settings screen still showing it as set. `applyToggleShortcut` is
     * idempotent for exactly this call site.
     */
    applyToggleShortcut(next.toggleShortcut, toggleWindowFromTray)
  })

  /**
   * What the OS has actually granted for the show/hide shortcut.
   *
   * The same separation `backgroundMailCheckState` makes, for the same reason:
   * `setDesktopPrefs` says what was asked for, and asking is not getting.
   * `globalShortcut.register` returns false against a combination another
   * application already holds, and there is no event when that happens — so a
   * switch drawn from the stored preference would show a key that does nothing.
   */
  ipcMain.handle(IPC.toggleShortcutState, () => ({
    supported: process.platform !== 'linux',
    fallback: DEFAULT_TOGGLE_SHORTCUT,
    ...toggleShortcutState(),
  }))

  ipcMain.handle(IPC.backgroundMailCheckState, async () => ({
    supported: process.platform === 'win32' && app.isPackaged,
    registered: await backgroundMailCheckRegistered(),
    // Registered is not the same as working, and until 0.3.26 the app had no
    // way to tell the two apart — see `backgroundMailTask.ts`. Empty means the
    // task Task Scheduler actually holds carries the settings that make it run.
    problems: await backgroundMailCheckProblems(),
    removeHint: REMOVE_HINT,
  }))

  ipcMain.handle(IPC.setBadgeCounts, (_e, counts: BadgeCounts) => {
    applyBadgeCounts({
      unread: Number.isFinite(counts?.unread) ? counts.unread : 0,
      armed: Number.isFinite(counts?.armed) ? counts.armed : 0,
    })
  })

  ipcMain.handle(IPC.setUiLocale, (_e, locale: LocaleId) => {
    // Validated rather than trusted: this value goes straight into menu labels,
    // and an unknown key would index the table to `undefined`.
    if (!SUPPORTED_LOCALES.includes(locale) || locale === uiLocale) return
    uiLocale = locale
    refreshTrayMenu()
  })

  ipcMain.handle(
    IPC.testConnection,
    async (_e, account: MailAccount, secret?: string) => {
      const pass = secret ?? (await getSecret(account.id))
      // Drop any warm connection first: the dialog may be testing settings the
      // user has edited but not saved, and reusing a pool opened with the old
      // ones would report success for a configuration that does not exist yet.
      invalidateConnection(account.id)
      return testConnection(account, pass)
    },
  )

  /**
   * Attachments from a drag-and-drop, built from the paths the renderer
   * resolved with `webUtils.getPathForFile`.
   *
   * Directories are skipped rather than half-attached: dropping a folder is a
   * plausible mistake, and silently attaching nothing while the other files in
   * the same drop succeed is the confusing half of that. Same bounded batch as
   * `checkFiles` — a drop of ten thousand files is not a drop worth honouring.
   */
  ipcMain.handle(IPC.attachPaths, async (_e, paths: string[]): Promise<Attachment[]> => {
    if (!Array.isArray(paths)) return []
    const files: Attachment[] = []
    for (const filePath of paths.slice(0, 50)) {
      if (typeof filePath !== 'string' || filePath.length === 0) continue
      try {
        const stat = await fs.stat(filePath)
        if (!stat.isFile()) continue
        files.push({
          id: `att_${Date.now()}_${files.length}`,
          name: path.basename(filePath),
          size: stat.size,
          mime: guessMime(filePath),
          source: 'path',
          path: filePath,
          addedAt: Date.now(),
          inline: false,
        })
      } catch {
        /* Unreadable file in a multi-file drop must not lose the rest. */
      }
    }
    return files
  })

  ipcMain.handle(IPC.pickFiles, async (): Promise<Attachment[]> => {
    if (!mainWindow) return []
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      title: 'Add attachments',
    })
    if (result.canceled) return []

    const files: Attachment[] = []
    for (const filePath of result.filePaths) {
      try {
        const stat = await fs.stat(filePath)
        files.push({
          id: `att_${Date.now()}_${files.length}`,
          name: path.basename(filePath),
          size: stat.size,
          mime: guessMime(filePath),
          source: 'path',
          path: filePath,
          addedAt: Date.now(),
          inline: false,
        })
      } catch {
        /* skip anything we cannot stat */
      }
    }
    return files
  })

  ipcMain.handle(
    IPC.snapshotAttachments,
    async (_e, attachments: Attachment[], jobId: string): Promise<Attachment[]> => {
      const dir = snapshotDir(jobId)
      await fs.mkdir(dir, { recursive: true })
      const out: Attachment[] = []
      for (const a of attachments) {
        // basename() strips any directory component, so a crafted name cannot
        // write outside the snapshot directory.
        const target = path.join(dir, `${a.id}_${path.basename(a.name)}`)
        await fs.copyFile(a.path, target)
        out.push({ ...a, source: 'copy', path: target })
      }
      return out
    },
  )

  /**
   * Does this file still exist?
   *
   * Unlike `revealPath` this is *not* confined to the data folder, and that is
   * deliberate: an attachment is normally a file somewhere in Documents, and
   * confining the check would make it answer "missing" for every real
   * attachment — a check that is always wrong is worse than no check. What
   * keeps it safe is how little it returns: one boolean per path the renderer
   * already knew about, no contents, no listing, no metadata. It cannot be
   * used to enumerate anything, only to confirm a guess the renderer made.
   */
  ipcMain.handle(IPC.checkFiles, async (_e, paths: string[]) => {
    const out: Record<string, boolean> = {}
    if (!Array.isArray(paths)) return out
    // A bounded batch: this is called from a live preview, and an unbounded
    // list would let one draft stat ten thousand paths on every keystroke.
    for (const p of paths.slice(0, 200)) {
      if (typeof p !== 'string' || p.length === 0) continue
      try {
        const stat = await fs.stat(p)
        out[p] = stat.isFile()
      } catch {
        out[p] = false
      }
    }
    return out
  })

  ipcMain.handle(IPC.revealPath, (_e, target: string) => {
    // A bare renderer-supplied string — confine it to the data folder.
    // Without this, `target` could be any path on disk (e.g. `../../..`).
    const resolved = path.resolve(target)
    const root = path.resolve(dataLocation())
    if (resolved !== root && !isInside(resolved, root)) return
    shell.showItemInFolder(resolved)
  })

  /**
   * Open a file with the OS's default handler for it — what "double-click an
   * attachment" means, and the piece the inbox never had: `revealPath` above
   * only ever highlighted the file in a folder, it did not open it. Confined
   * to the data folder for the same reason `revealPath` is; every attachment
   * this app itself wrote (received-mail attachments, pasted images) lives
   * there, so the confinement costs nothing real.
   */
  ipcMain.handle(IPC.openPath, async (_e, target: string) => {
    const resolved = path.resolve(target)
    const root = path.resolve(dataLocation())
    if (resolved !== root && !isInside(resolved, root)) return
    const error = await shell.openPath(resolved)
    if (error) throw new Error(error)
  })

  /**
   * Read an attachment back for previewing it inside the window.
   *
   * Three separate limits, because this is the one method here that returns
   * file *contents* rather than a boolean or a path:
   *
   *   - confined to the data folder, exactly as `openPath` and `revealPath`
   *     are, so a crafted path cannot read `id_rsa`;
   *   - capped at `PREVIEW_MAX_BYTES`, because the result crosses IPC as a
   *     base64 string and doubles in size doing it — a 200 MB video would
   *     otherwise be turned into a 270 MB string in the renderer's heap;
   *   - restricted to types that render inertly. PDFs, images and plain text
   *     are shown in a sandboxed frame that cannot execute anything; SVG is
   *     *excluded on purpose* despite being an image, because it is a document
   *     format that can carry script.
   *
   * `null` rather than a thrown error for "not previewable": the caller's
   * fallback is to offer the OS handler instead, which is a normal outcome,
   * not a failure worth a red toast.
   */
  ipcMain.handle(IPC.readAttachment, async (_e, target: string) => {
    if (typeof target !== 'string' || target.length === 0) return null
    const resolved = path.resolve(target)
    const root = path.resolve(dataLocation())
    if (!isInside(resolved, root)) return null
    /*
     * What the sender said it was, before what the extension suggests.
     *
     * `guessMime` alone is why embedded images did not preview: a `cid` image
     * routinely arrives with no filename at all, gets written as
     * `attachment-3`, and an extensionless name maps to
     * `application/octet-stream` — which the allowlist below then refuses, and
     * the picture disappears with no error. The declared type is on disk beside
     * the body; `cachedAttachmentMime` reads it.
     *
     * `application/octet-stream` is not preferred even when recorded, because
     * it is exactly what a sending client writes when it did not know either —
     * treating that as an answer would newly break the extensionful files the
     * old guess got right.
     *
     * Neither the confinement above nor the allowlist below is relaxed by this:
     * the type is only ever *identified* more accurately, and a type outside
     * `PREVIEWABLE_MIME` is still refused however it was arrived at.
     */
    const declared = await cachedAttachmentMime(resolved)
    const mime =
      declared && declared !== 'application/octet-stream' ? declared : guessMime(resolved)
    if (!PREVIEWABLE_MIME.test(mime)) return null
    try {
      const stat = await fs.stat(resolved)
      if (!stat.isFile() || stat.size > PREVIEW_MAX_BYTES) return null
      const bytes = await fs.readFile(resolved)
      return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, mime }
    } catch {
      return null
    }
  })

  /**
   * "Save a copy of this attachment somewhere I chose."
   *
   * The *source* is confined to the data folder like every other path handler;
   * the *destination* is not, and must not be — the whole point is to put the
   * file where the user wants it, and they picked that place in an OS dialog
   * a moment ago rather than a renderer choosing it for them.
   */
  ipcMain.handle(IPC.saveAttachmentAs, async (_e, target: string, suggestedName: string) => {
    const resolved = path.resolve(String(target ?? ''))
    const root = path.resolve(dataLocation())
    if (!isInside(resolved, root)) return null
    const result = await dialog.showSaveDialog({
      defaultPath: path.basename(String(suggestedName || '') || resolved),
    })
    if (result.canceled || !result.filePath) return null
    await fs.copyFile(resolved, result.filePath)
    return result.filePath
  })

  /**
   * Text the renderer built, saved where the user points — the .eml export.
   *
   * Unlike `saveAttachmentAs` there is no source path to guard, because there
   * is no source: the content arrives in the call, and the only file touched
   * is the one the save dialog returned.
   */
  ipcMain.handle(IPC.saveTextAs, async (_e, suggestedName: string, content: string) => {
    const result = await dialog.showSaveDialog({
      defaultPath: path.basename(String(suggestedName || 'message.eml')),
    })
    if (result.canceled || !result.filePath) return null
    await fs.writeFile(result.filePath, String(content ?? ''), 'utf8')
    return result.filePath
  })

  /**
   * The message body, printed to a PDF the user names.
   *
   * Rendered in a throwaway window that can execute nothing: the markup has
   * already been through `sanitizeHtml` on its way to the reader, and
   * `javascript: false` makes the second line of that defence structural
   * rather than trusted. Loaded from a temp file rather than a data: URL,
   * whose navigation limit a large newsletter can genuinely exceed.
   */
  ipcMain.handle(IPC.exportMessagePdf, async (_e, suggestedName: string, html: string) => {
    const result = await dialog.showSaveDialog({
      defaultPath: path.basename(String(suggestedName || 'message.pdf')),
    })
    if (result.canceled || !result.filePath) return null
    const win = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, javascript: false, contextIsolation: true },
    })
    const dir = await fs.mkdtemp(path.join(app.getPath('temp'), 'aevistle-pdf-'))
    const tmp = path.join(dir, 'message.html')
    try {
      await fs.writeFile(tmp, String(html ?? ''), { flag: 'wx', mode: 0o600 })
      await win.loadFile(tmp)
      const pdf = await win.webContents.printToPDF({ printBackground: true })
      await fs.writeFile(result.filePath, pdf)
      return result.filePath
    } finally {
      win.destroy()
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  /** The same, for every attachment on a message at once: one folder, one dialog. */
  ipcMain.handle(IPC.saveAttachmentsTo, async (_e, targets: string[]) => {
    if (!Array.isArray(targets) || targets.length === 0) return null
    const root = path.resolve(dataLocation())
    const sources = targets
      .filter((p): p is string => typeof p === 'string' && p.length > 0)
      .map((p) => path.resolve(p))
      .filter((p) => isInside(p, root))
    if (sources.length === 0) return null

    const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    if (result.canceled || result.filePaths.length === 0) return null
    const folder = result.filePaths[0]

    let saved = 0
    for (const source of sources) {
      // Never overwrite: two mails routinely attach `invoice.pdf`, and a
      // silent overwrite here would destroy the first one with no way to tell.
      const target = await uniqueTarget(folder, path.basename(source))
      try {
        await fs.copyFile(source, target)
        saved++
      } catch {
        /* One unwritable file must not abandon the rest of the batch. */
      }
    }
    return { folder, saved }
  })

  /**
   * Save a clipboard image as an attachment, for pasting one straight into
   * the compose body. `data` arrives as an `ArrayBuffer` over IPC's
   * structured clone — no base64 round trip.
   */
  ipcMain.handle(
    IPC.attachBlob,
    async (_e, name: string, mime: string, data: ArrayBuffer): Promise<Attachment> => {
      const dir = pastedDir()
      await fs.mkdir(dir, { recursive: true })
      const id = `paste_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      // basename() so a crafted name cannot write outside the pasted
      // directory — the same discipline every other renderer-supplied
      // filename in this file follows.
      const safeName = path.basename(name || 'pasted-image.png')
      const target = path.join(dir, `${id}_${safeName}`)
      await fs.writeFile(target, Buffer.from(data))
      const stat = await fs.stat(target)
      return {
        id,
        name: safeName,
        size: stat.size,
        mime: mime || guessMime(target),
        source: 'copy',
        path: target,
        addedAt: Date.now(),
        inline: false,
      }
    },
  )

  ipcMain.handle(
    IPC.syncJobs,
    async (
      _e,
      jobs: ScheduledJob[],
      accounts: MailAccount[],
      headless?: { inboxKnown?: boolean; latestInbound?: Record<string, number>; localDeviceId?: string },
    ) => {
      scheduler.sync(jobs, accounts, headless, headless?.localDeviceId)
      // The tray shows the next fire time, so it is stale the moment the
      // schedule changes. Redrawing here is what keeps "next: 09:00 tomorrow"
      // from still saying that after the reminder has been deleted.
      refreshTrayMenu()
      await pruneSnapshots(jobs.map((j) => j.id))
    },
  )

  // Read straight off disk rather than off `scheduler`'s in-memory recovery
  // maps — the Reliability Center wants "what is actually on the ledger right
  // now", and `loadDispatchLedger` (`electron/store.ts`) is the same read
  // `Scheduler.restoreDispatchLedger` uses at startup, just called again on
  // demand instead of once.
  ipcMain.handle(IPC.getDispatchLedgerStatus, () => loadDispatchLedger())

  // --- inbox (receiving) ---------------------------------------------------

  /**
   * The receive password, falling back to the send password for the same
   * account.
   *
   * Every provider this app ships a preset for issues one app password that
   * authenticates both SMTP and IMAP — Gmail, Outlook, QQ, 163, Yahoo, Zoho.
   * Making people paste the same string into a second box teaches them the
   * two are unrelated, and typo'ing it produces an authentication failure
   * that looks like the app is broken. They stay separate keys in the store,
   * so anyone who genuinely has two passwords can still set them apart.
   */
  async function getInboxSecret(accountId: string): Promise<string | null> {
    return (await getSecret(accountId, 'imap')) ?? (await getSecret(accountId, 'smtp'))
  }

  ipcMain.handle(
    IPC.testInbox,
    async (_e, config: InboxAccountState, secret?: string): Promise<SendResult> => {
      const pass = secret || (await getInboxSecret(config.accountId))
      return testInbox(config, pass)
    },
  )

  /**
   * Point the push watchers at the accounts that currently want one.
   *
   * The renderer sends configs without passwords — those never leave the main
   * process — so the secret for each is looked up here before handing the set
   * to the watcher pool, which reconciles it against what is already running.
   *
   * An account with no password may still belong here: `hasOAuthGrant` is the
   * cheap, no-network check `imap.ts`'s polling path already trusts for "is
   * there a credential at all" (see that file's own comment on why `!secret`
   * alone is the wrong question once OAuth2 exists), checked only when the
   * password lookup came back empty so a normal password account never pays
   * for it.
   */
  ipcMain.handle(IPC.watchInbox, async (_e, configs: InboxAccountState[]) => {
    const withSecrets = await Promise.all(
      configs.map(async (config) => {
        const secret = await getInboxSecret(config.accountId)
        const oauthAccount = secret ? false : await hasOAuthGrant(config.accountId)
        return { config, secret, oauthAccount }
      }),
    )
    watchInboxes(withSecrets, (accountId) => {
      // The watcher only ever says "something changed"; the renderer runs the
      // same sync it would have run on a timer. One fetch path, not two.
      mainWindow?.webContents.send(IPC.inboxEvent, {
        accountId,
        folderPath: 'INBOX',
        newMessageIds: [],
      })
    })
  })

  ipcMain.handle(IPC.syncInbox, async (_e, config: InboxAccountState) => {
    const secret = await getInboxSecret(config.accountId)
    const result = await syncInbox(config, secret)
    // A cache that only ever grows would eventually make "check now" slower
    // than the sync it triggers — pruning after every sync keeps it bounded
    // without a separate timer to forget about.
    const state = await loadState<{ settings?: { inboxCacheMaxMb?: number; inboxCacheRetentionDays?: number } }>()
    await pruneInboxCache(
      config.accountId,
      state?.settings?.inboxCacheMaxMb ?? 500,
      state?.settings?.inboxCacheRetentionDays ?? 90,
    ).catch(() => {})
    return result
  })

  ipcMain.handle(
    IPC.getMessageBody,
    async (_e, config: InboxAccountState, folderPath: string, uid: number) => {
      const secret = await getInboxSecret(config.accountId)
      return fetchMessageBody(config, secret, folderPath, uid)
    },
  )

  /**
   * The calendar's per-reminder body preview reuses this rather than opening
   * a render path of its own — a scheduled draft's HTML carries the same
   * injection surface as a received message, so it goes through the same
   * allowlist. See `CalendarDayPanel.tsx`.
   */
  ipcMain.handle(IPC.sanitizeHtml, async (_e, html: string) => sanitizeMessageHtml(html).html)

  // Read-only over the body cache; an account with no cache answers [].
  ipcMain.handle(IPC.searchInboxBodies, (_e, accountId: string, folderPath: string, query: string) =>
    searchBodies(String(accountId ?? ''), String(folderPath ?? 'INBOX'), String(query ?? '')),
  )

  /**
   * Mirror a read/unread change to the mailbox, and answer whether it landed.
   *
   * The answer is the point. This handler used to return `undefined` whatever
   * happened underneath — no credentials, unreachable server, server refusal —
   * so the renderer marked the row read locally and had every reason to believe
   * the mailbox agreed. It often did not, and the next sync read the server's
   * flags back over the top: a message the user had read marking itself unread
   * again, minutes later, with nothing anywhere saying why. See
   * `SeenFlagResult` in `imap.ts` for what the reasons mean.
   */
  ipcMain.handle(
    IPC.setMessageFlags,
    async (
      _e,
      config: InboxAccountState,
      folderPath: string,
      uid: number,
      patch: { seen?: boolean; tag?: InboxTag },
    ): Promise<SeenFlagResult> => {
      // `tag` never reaches here — it is local-only by design (see `InboxTag`
      // in types.ts) and the renderer never sends it over this channel for
      // anything but `seen`.
      if (patch.seen === undefined) return { ok: false, reason: 'not-requested' }
      const secret = await getInboxSecret(config.accountId)
      return setServerSeenFlag(config, secret, folderPath, uid, patch.seen)
    },
  )

  ipcMain.handle(
    IPC.deleteInboxMessages,
    async (_e, accountId: string, items: Array<{ folderPath: string; uid: number }>) => {
      await deleteMessageCache(accountId, items)
    },
  )

  /**
   * The other half of deleting: the message itself, on the server.
   *
   * Deliberately not merged into the handler above. That one is a local
   * cleanup that is fine to fail quietly; this one changes the user's mailbox
   * and must say so when it does not work.
   */
  ipcMain.handle(
    IPC.purgeInboxMessages,
    async (
      _e,
      accountId: string,
      config: InboxAccountState,
      items: Array<{ folderPath: string; uid: number }>,
    ) => {
      const secret = await getSecret(accountId, 'imap')
      await purgeMessages(config, secret, items)
      // Only after the server agreed. Dropping the cache first would leave the
      // app with no copy of a message that is still in the mailbox.
      await deleteMessageCache(accountId, items)
    },
  )

  ipcMain.handle(IPC.fetchRemoteImage, (_e, url: string) => downloadRemoteImage(url))
  ipcMain.handle(IPC.fetchFeed, (_e, url: string) => fetchFeed(url))
  ipcMain.handle(IPC.clearImageCache, async () => {
    /*
     * Stop the queue before emptying the folder, and clear what it remembers.
     *
     * Order matters and the wrong one is silent: a prefetch worker mid-flight
     * writes its result *after* the folder is deleted, so "reset everything"
     * would leave entries behind — and the entries it left would be exactly
     * the ones being fetched at the moment the user asked the app to forget
     * everything. `resumeImagePrefetch` puts it back afterwards, because the
     * reset clears a cache, it does not turn the feature off.
     */
    stopImagePrefetch()
    await clearImageCache()
    resumeImagePrefetch()
  })

  ipcMain.handle(IPC.notify, (_e, title: string, body: string, messageId?: string) =>
    showNotification(title, body, messageId),
  )

  ipcMain.handle(IPC.openExternal, (_e, url: string) => openExternalSafely(url))

  ipcMain.handle(
    IPC.applyControl,
    async (
      _e,
      settings: {
        enabled: boolean
        allowSending: boolean
        calendarSubscribeEnabled: boolean
        /** Raw, un-normalized — `effectiveControlScopes` below does that work. */
        controlScopes?: ControlScope[]
      },
    ): Promise<ControlEndpoint | null> => {
      controlSettings = {
        enabled: settings.enabled,
        allowSending: settings.allowSending,
        calendarSubscribeEnabled: settings.calendarSubscribeEnabled,
        scopes: effectiveControlScopes({
          controlScopes: settings.controlScopes,
          controlAllowSending: settings.allowSending,
        }),
      }
      await controlServer.apply()
      return readEndpoint()
    },
  )

  /** Read-only, for the audit list in Settings. See `electron/store.ts`'s `loadControlAudit`. */
  ipcMain.handle(
    IPC.getControlAudit,
    (): Promise<ControlAuditEntry[]> => loadControlAudit(),
  )

  ipcMain.handle(IPC.controlResponse, (_e, response: ControlResponse) => {
    pendingControl.get(response.id)?.(response)
  })

  ipcMain.handle(
    IPC.startPairingHost,
    (_e, mode: PairMode, pairId?: string, host?: string): Promise<PairingPayload> =>
      pairingServer.start(mode, pairId, host),
  )
  // Read fresh on every call rather than cached at startup: laptops join and
  // leave networks, and a VPN going up or down rewrites this list without the
  // app being told. A stale list would offer an address that is gone.
  ipcMain.handle(IPC.lanAddresses, () => listLanIPv4())
  ipcMain.handle(IPC.stopPairingHost, () => pairingServer.stop())
  ipcMain.handle(IPC.pairingJoinRequest, (_e, url: string, body: unknown) =>
    pairingJoinRequest(url, body),
  )

  ipcMain.handle(IPC.syncRequest, (_e, url: string, body: unknown) => syncRequest(url, body))
  ipcMain.handle(IPC.syncServerResponse, (_e, response: SyncServerResponse) => {
    pendingSync.get(response.id)?.(response)
  })
  ipcMain.handle(
    IPC.applySyncListener,
    (_e, enabled: boolean): Promise<SyncListenerStatus> => syncServer.apply(enabled),
  )

  ipcMain.handle(IPC.appInfo, () => ({
    version: app.getVersion(),
    platform: 'desktop' as const,
    os: `${process.platform} ${process.arch}`,
    dataLocation: dataLocation(),
    recoveredFrom: recoveredFrom(),
    // Packaged builds get it from extraResources; a dev run reads it straight
    // out of the repo, so the Settings command is correct either way.
    mcpServerPath: app.isPackaged
      ? path.join(process.resourcesPath, 'integrations', 'mcp-server.mjs')
      : path.join(DIRNAME, '..', 'integrations', 'mcp-server.mjs'),
  }))

  // --- data folder --------------------------------------------------------

  ipcMain.handle(IPC.dataFolder, async (): Promise<DataFolder> => {
    return {
      path: dataLocation(),
      isDefault: isDefaultLocation(),
      sizeBytes: await dataFolderSize(),
      canPickAny: true,
      options: [{ id: 'default', path: defaultDataRoot(), available: true }],
      fellBack: dataFolderFellBack || undefined,
      // Passwords are encrypted against the OS user account, so they are of no
      // use in a folder on a stick anyway. Saying so beats a user moving the
      // folder to a shared drive and assuming their credentials went too.
      staysBehind: ['secrets'],
    }
  })

  ipcMain.handle(
    IPC.chooseDataFolder,
    async (_e, move: boolean): Promise<DataFolderChange> => {
      const before = dataLocation()
      const parent = mainWindow
      const result = parent
        ? await dialog.showOpenDialog(parent, {
            properties: ['openDirectory', 'createDirectory'],
            defaultPath: dataLocation(),
            title: 'Choose where Aevistle keeps its data',
          })
        : await dialog.showOpenDialog({
            properties: ['openDirectory', 'createDirectory'],
            defaultPath: dataLocation(),
          })

      if (result.canceled || result.filePaths.length === 0) {
        return { changed: false, path: dataLocation(), moved: false }
      }

      // The dialog returns the container the user chose; the data itself
      // always lands in an AevistleData folder inside it.
      const outcome = await setDataRoot(withDataDir(result.filePaths[0]), move)
      dataFolderFellBack = false
      return {
        changed: outcome.root !== before,
        path: outcome.root,
        moved: outcome.moved,
        warning: outcome.warning,
      }
    },
  )

  ipcMain.handle(
    IPC.useDataFolder,
    async (_e, optionId: string, move: boolean): Promise<DataFolderChange> => {
      // The desktop build offers exactly one preset: back to the default.
      if (optionId !== 'default') throw new Error(`Unknown data folder option: ${optionId}`)
      const before = dataLocation()
      const outcome = await setDataRoot(defaultDataRoot(), move)
      dataFolderFellBack = false
      return {
        changed: outcome.root !== before,
        path: outcome.root,
        moved: outcome.moved,
        warning: outcome.warning,
      }
    },
  )

  ipcMain.handle(IPC.openDataFolder, async () => {
    await fs.mkdir(dataLocation(), { recursive: true }).catch(() => {})
    await shell.openPath(dataLocation())
  })

  // --- updates ------------------------------------------------------------

  ipcMain.handle(
    IPC.checkForUpdate,
    (): Promise<UpdateInfo> =>
      // electron-builder sets this only in the portable build, and it is the
      // only signal there is: both builds are the same code in the same asar.
      fetchLatest(
        app.getVersion(),
        'desktop',
        undefined,
        Boolean(process.env.PORTABLE_EXECUTABLE_DIR),
      ),
  )

  ipcMain.handle(IPC.downloadUpdate, async (_e, asset: UpdateAsset) => {
    const target = path.join(app.getPath('downloads'), 'Aevistle')
    return downloadUpdate(asset, target, (progress) => {
      mainWindow?.webContents.send(IPC.updateProgress, progress)
    })
  })

  ipcMain.handle(IPC.installUpdate, async (_e, filePath: string) => {
    // Only ever launch something we put in our own download folder — a path
    // arriving from the renderer is otherwise a request to run arbitrary code.
    const expected = path.join(app.getPath('downloads'), 'Aevistle')
    const resolved = path.resolve(filePath)
    if (!resolved.startsWith(path.resolve(expected) + path.sep)) {
      throw new Error('Refusing to launch a file from outside the download folder')
    }
    await verifyInstaller(resolved, app.getVersion())

    // Check immediately before dispatch, and keep the app running if launch fails.
    const error = await shell.openPath(resolved)
    if (error) throw new Error(error)
    quitting = true
    scheduler.stop()
    app.quit()
  })
}

/**
 * What `readAttachment` is willing to hand back.
 *
 * SVG is excluded even though it is an image: it is a document that can carry
 * script, and the preview frame's job is to be boring. Everything here either
 * has no scripting model at all, or is displayed by Chromium's own hardened
 * viewer (PDF).
 */
const PREVIEWABLE_MIME = /^(image\/(png|jpeg|gif|webp|bmp|avif)|application\/pdf|text\/(plain|csv))$/

/** 24 MB of file becomes ~32 MB of base64 in transit; past that, offer the OS handler instead. */
const PREVIEW_MAX_BYTES = 24 * 1024 * 1024

/** `invoice.pdf` → `invoice (2).pdf` when the first one is already there. */
async function uniqueTarget(folder: string, name: string): Promise<string> {
  const ext = path.extname(name)
  const stem = path.basename(name, ext)
  let candidate = path.join(folder, name)
  for (let n = 2; n < 1000; n++) {
    try {
      await fs.access(candidate)
    } catch {
      return candidate
    }
    candidate = path.join(folder, `${stem} (${n})${ext}`)
  }
  return candidate
}

function guessMime(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase()
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    txt: 'text/plain',
    csv: 'text/csv',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  }
  return map[ext] ?? 'application/octet-stream'
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/**
 * Undo the login item a development run should never have written.
 *
 * Versions before this one called `setLoginItemSettings` regardless of how the
 * app was started, so anyone who turned "launch at login" on while running
 * from a checkout has a `Run` entry pointing at
 * `node_modules/electron/dist/electron.exe --hidden` — no app path, so every
 * boot opens Electron's own "path-to-app" placeholder window. Turning the
 * switch back off in a *packaged* build would not clear it: that build writes
 * a different key (`electron.app.Aevistle`, from its own product name), and the
 * dev one, `electron.app.Electron`, would sit there forever with nothing in any
 * user interface that referred to it.
 *
 * So the cleanup has to happen from the same kind of process that made the
 * mess. Restricted to unpackaged runs for exactly that reason — a packaged
 * build calling this would clear its *own*, entirely legitimate entry and
 * silently turn the feature off.
 */
function clearDevLoginItem(): void {
  if (app.isPackaged || process.platform === 'linux') return
  try {
    if (!app.getLoginItemSettings().openAtLogin) return
    app.setLoginItemSettings({ openAtLogin: false, args: [] })
    console.warn(
      '[aevistle] removed a login item left behind by a development run — ' +
        'launch-at-login only applies to an installed build.',
    )
  } catch (error) {
    console.error('[aevistle] could not clear the development login item:', error)
  }
}

void app.whenReady().then(async () => {
  // Before anything reads or writes: the user may have pointed the data folder
  // somewhere else, and loading state from the default folder first would show
  // them an empty app.
  dataFolderFellBack = initDataRoot().fellBack

  clearDevLoginItem()

  // Now that `app.getLocale()` answers, the tray can be built in the OS
  // language straight away instead of flashing English until the window loads.
  uiLocale = systemLocale()

  registerIpc()
  // The tray comes first so that the window's `ready-to-show` can tell whether
  // staying hidden would strand the user with no way to open the app. Building
  // it needs nothing from the window.
  createTray()
  createWindow()

  /*
   * Before the renderer has loaded, and again when it pushes prefs.
   *
   * The stored value lives in renderer state, so the first `setDesktopPrefs`
   * is what applies the user's actual choice — but that arrives seconds after
   * launch, and on a `--hidden` start there may be no visible window for much
   * longer. Registering the default now means the one key that reveals the
   * window works from the moment the process is up, which is the whole point
   * of a shortcut for an app that starts invisible.
   */
  applyToggleShortcut(desktopPrefs.toggleShortcut ?? DEFAULT_TOGGLE_SHORTCUT, toggleWindowFromTray)

  scheduler.on('jobEvent', (payload) => {
    mainWindow?.webContents.send(IPC.jobEvent, payload)
    /*
     * Both outcomes, both gated on the switch that claims to control them.
     *
     * What was here notified on failure unconditionally and on success never.
     * Both halves were wrong in the same way and for the same reason: the two
     * settings live in the renderer and the scheduler runs out here, so
     * `notifyOnFailure` was read by nothing anywhere in the codebase and
     * `notifyOnSuccess` was read only by the compose screen's own send button.
     * The result was a pair of switches that could not affect the thing they
     * are named after — a scheduled send. They arrive through
     * `IPC.setDesktopPrefs` now, alongside the two that had the same problem
     * before them.
     *
     * The job's name rather than its id: `snapshot()` is the scheduler's own
     * working set, so this is the name the user typed on the schedule screen,
     * and a notification saying `job_1a2b3c` names nothing anyone chose.
     */
    const name = scheduler.snapshot().find((j) => j.id === payload.jobId)?.name
    if (!payload.result.ok) {
      if (!desktopPrefs.notifyOnFailure) return
      // Through `showNotification` like everything else, so this one finally
      // gets the app icon and a click that opens the window rather than being
      // the one notification in the app that does neither.
      showNotification(
        tr(uiLocale, 'notify.scheduledFailed'),
        [name, payload.result.error ?? tr(uiLocale, 'result.unknownError')]
          .filter(Boolean)
          .join(' — '),
      )
      return
    }
    if (!desktopPrefs.notifyOnSuccess) return
    showNotification(tr(uiLocale, 'notify.scheduledSent'), name ?? '')
  })
  // Before the first tick can fire anything: resolves every dispatch-ledger
  // entry left behind by the previous run — resend anything short of positive
  // proof the send completed, finish the bookkeeping (without resending)
  // anything that has that proof. See `electron/store.ts`'s "Dispatch ledger"
  // section and `Scheduler.restoreDispatchLedger`.
  await scheduler.restoreDispatchLedger()
  scheduler.start()

  // The drop folder is served whether or not the port is open: a request left
  // there while the app was closed is the case it exists for.
  void controlServer.startDropWatcher()

  // The 15-second poll would otherwise leave a due job waiting out however
  // much of the current tick is left after the machine wakes back up.
  powerMonitor.on('resume', () => scheduler.wake())
  powerMonitor.on('unlock-screen', () => scheduler.wake())

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

/** Teardown runs once even though `before-quit` can fire more than once — see below. */
let tornDown = false
/**
 * How many times quitting may be deferred to let a state write finish.
 *
 * `flushState` resolves with nothing pending, so one round is normally the
 * whole story. The cap exists because the renderer is still alive during it and
 * can in principle land another `saveState` in the gap, and "quit waits for the
 * disk" must never become "quit waits forever" — after three rounds the last
 * word goes to shutting down.
 */
const MAX_QUIT_FLUSH_ROUNDS = 3
let quitFlushRounds = 0

app.on('before-quit', (event) => {
  quitting = true
  if (!tornDown) {
    tornDown = true
    scheduler.stop()
    void controlServer.dispose()
    void pairingServer.stop()
    void syncServer.stop()
    closeAllConnections()
    // Held-open IDLE sockets would otherwise keep the process from exiting
    // cleanly, and leave the provider counting a connection that is gone.
    stopAllInboxWatchers()
    // Released before the process ends rather than left to Electron, so a
    // relaunch that briefly overlaps this one can still take the combination —
    // see `releaseToggleShortcut`.
    releaseToggleShortcut()
  }

  /*
   * Do not exit on top of a half-finished save.
   *
   * `saveState` coalesces writes (see `store.ts`), so at any instant there can
   * be a document the renderer believes is being persisted that has not been
   * handed to the filesystem yet. Nothing about the atomic write loses data if
   * the process dies mid-flight — `state.json` simply stays as it was — but
   * "as it was" is the state before the user's last edit, and the last edit
   * before closing the window is the one they are most likely to notice
   * missing. So quitting waits for the disk, which is the only thing here worth
   * a few hundred milliseconds of shutdown.
   */
  if (stateWritePending() && quitFlushRounds < MAX_QUIT_FLUSH_ROUNDS) {
    quitFlushRounds++
    event.preventDefault()
    void flushState().finally(() => app.quit())
  }
})

app.on('window-all-closed', () => {
  // With a tray icon the app deliberately keeps running so schedules fire —
  // unless the user has said they do not want that, in which case the last
  // window closing is the end of the session.
  if (!desktopPrefs.minimiseToTray) {
    app.quit()
    return
  }
  if (!tray && process.platform !== 'darwin') app.quit()
})
