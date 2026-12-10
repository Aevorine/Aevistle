/**
 * Browser fallback — used by `npm run dev` and by anyone who opens the built
 * `dist/` in a plain browser.
 *
 * It is a real, usable sandbox: state persists to localStorage, scheduling
 * maths runs for real, and the UI behaves exactly as it does on desktop. The
 * one thing it cannot do is open a TCP socket, so sends are simulated and
 * clearly reported as such rather than silently pretending to succeed.
 */

import type {
  AppInfo,
  DataFolder,
  DataFolderChange,
  JobEvent,
  PlatformBridge,
} from './bridge'
import type { AppState, Attachment, MailAccount, MessageDraft, SendResult } from '../types'
import { newId } from '../types'
import { RELEASES_PAGE, type UpdateInfo } from './update'

const STATE_KEY = 'aevistle.state.v1'
// Demo credentials last only for this browser session, never in localStorage.
let demoSecrets: Record<string, string> = {}

function readSecrets(): Record<string, string> {
  return { ...demoSecrets }
}

function writeSecrets(map: Record<string, string>): void {
  demoSecrets = { ...map }
}

export function createWebBridge(): PlatformBridge {
  // Remove credential persistence left by previous demo builds.
  localStorage.removeItem('aevistle.secrets.demo')
  const listeners = new Set<(e: JobEvent) => void>()

  return {
    platform: 'web',

    async loadState() {
      const raw = localStorage.getItem(STATE_KEY)
      if (!raw) return null
      try {
        return JSON.parse(raw) as Partial<AppState>
      } catch {
        localStorage.removeItem(STATE_KEY)
        return null
      }
    },

    async saveState(state: AppState) {
      localStorage.setItem(STATE_KEY, JSON.stringify(state))
    },

    async setSecret(accountId, secret) {
      const map = readSecrets()
      map[accountId] = secret
      writeSecrets(map)
    },
    async hasSecret(accountId) {
      return Boolean(readSecrets()[accountId])
    },
    async deleteSecret(accountId) {
      const map = readSecrets()
      delete map[accountId]
      writeSecrets(map)
    },

    async sendNow(draft: MessageDraft, _account: MailAccount): Promise<SendResult> {
      const started = Date.now()
      await new Promise((r) => setTimeout(r, 450))
      const recipients = [...draft.to, ...draft.cc, ...draft.bcc]
      return {
        ok: false,
        accepted: [],
        rejected: recipients,
        durationMs: Date.now() - started,
        error: 'Browser preview cannot open an SMTP connection. Install the desktop or Android build to send for real.',
        errorKind: 'config',
      }
    },

    async testConnection(): Promise<SendResult> {
      return {
        ok: false,
        accepted: [],
        rejected: [],
        durationMs: 0,
        error: 'Browser preview cannot open an SMTP connection.',
        errorKind: 'config',
      }
    },

    async pickFiles(): Promise<Attachment[]> {
      return new Promise((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.multiple = true
        input.onchange = () => {
          const files = Array.from(input.files ?? [])
          resolve(
            files.map((f) => ({
              id: newId('att'),
              name: f.name,
              size: f.size,
              mime: f.type || 'application/octet-stream',
              source: 'path' as const,
              path: f.name,
              addedAt: Date.now(),
              inline: false,
            })),
          )
        }
        input.oncancel = () => resolve([])
        input.click()
      })
    },

    async snapshotAttachments(attachments) {
      return attachments
    },

    async revealPath() {},

    async syncJobs() {},

    onJobEvent(handler) {
      listeners.add(handler)
      return () => listeners.delete(handler)
    },

    async notify(title, body) {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(title, { body })
      }
    },

    async openExternal(url) {
      window.open(url, '_blank', 'noopener')
    },

    // The browser decides where localStorage lives; there is nothing to choose.
    async dataFolder(): Promise<DataFolder> {
      return {
        path: 'browser localStorage',
        isDefault: true,
        sizeBytes: (localStorage.getItem(STATE_KEY) ?? '').length,
        canPickAny: false,
        options: [],
        staysBehind: [],
      }
    },

    async chooseDataFolder(): Promise<DataFolderChange> {
      throw new Error('The browser preview cannot store data outside the browser.')
    },

    async useDataFolder(): Promise<DataFolderChange> {
      throw new Error('The browser preview cannot store data outside the browser.')
    },

    async openDataFolder() {},

    // Not a fetch, deliberately. `index.html` pins `connect-src 'self'`, and
    // GitHub's API is not `self`: the request was refused before it left the
    // renderer and the refusal landed in the console on every preview launch.
    // Widening the policy for the preview would widen it for every Electron
    // window too, which is a worse trade than an honest answer here. Desktop
    // and Android check through their own shells, where the request is not
    // subject to this document's CSP.
    checkForUpdate: async (): Promise<UpdateInfo> => ({
      current: __APP_VERSION__,
      latest: __APP_VERSION__,
      available: false,
      pageUrl: RELEASES_PAGE,
      checkedAt: Date.now(),
      /* A stable code, not a sentence: the Settings card translates it. A raw
         English line in the middle of a Chinese card is the kind of seam this
         app otherwise does not have. */
      error: 'BROWSER_PREVIEW',
    }),

    async appInfo(): Promise<AppInfo> {
      return {
        version: __APP_VERSION__,
        platform: 'web',
        os: navigator.userAgent,
        dataLocation: 'browser localStorage',
      }
    },
  }
}
