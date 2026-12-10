/**
 * Aevistle — shared domain model.
 *
 * Everything in `src/core` is platform-agnostic: it runs unchanged inside the
 * Electron renderer and inside the Android WebView. Anything that needs an OS
 * (sockets, keystore, file dialogs, alarms) goes through `PlatformBridge`.
 */

import type { CodeRule, ReasonCode } from './ops/codeExtract'
import type { DeliveryWindow } from './schedule/deliveryWindow'
import type { LinkPurpose, LinkRisk } from './mail/linkPurpose'
import type { SendCondition } from './schedule/conditions'
import type { OutboxItem } from './ops/outbox'
import type { DraftSnapshot } from './sync/snapshots'
import type { CalendarWarning, WorkCalendar, WorkdayPolicy } from './schedule/workCalendar'
import type { PairedDevice } from './sync/pairedDevices'
import type { ConflictSnapshot } from './sync/syncConflict'
import type { NotifyLedgerEntry } from './ops/notifyLedger'

export type Platform = 'desktop' | 'android' | 'web'

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export type TransportSecurity = 'ssl' | 'starttls' | 'none'

/**
 * How an account proves who it is.
 *
 * `'oauth2'` is XOAUTH2 — the SASL mechanism both SMTP and IMAP accept a
 * bearer token through. It is not a nicety: Microsoft stopped accepting app
 * passwords for IMAP/POP/SMTP on personal accounts on 30 April 2026, so for an
 * outlook.com/hotmail.com/live.com address it is now the *only* mechanism that
 * works at all, and Google is travelling the same road.
 *
 * The stored secret for an OAuth2 account is the long-lived **refresh** token.
 * Access tokens are minted from it and held in memory only — they expire in
 * about an hour, so writing them to disk would buy nothing and widen what a
 * stolen keystore is worth. See `core/oauth.ts`.
 */
export type AuthMethod = 'password' | 'none' | 'oauth2'

/**
 * What a stored credential is *for*. Both keystores (`electron/store.ts`'s
 * `secrets.json`, Android's `SecretStore.java`) key by account id alone —
 * `'smtp'` keeps that bare key so every secret ever written stays readable
 * with zero migration; `'imap'` gets a namespaced key so a receiving
 * credential for the same account can never collide with (and silently
 * overwrite) the sending one. `'sync'` is the same idea for an 'ongoing'
 * paired device's long-lived key — see `core/pairedDevices.ts`'s `keyRef`.
 */
export type SecretKind = 'smtp' | 'imap' | 'sync'

/**
 * An outgoing mail account. Note what is *absent*: the password. Secrets live
 * in the OS keystore (DPAPI on Windows, EncryptedSharedPreferences on Android)
 * and are referenced by `id` only, so this object is safe to serialise to disk
 * and safe to export.
 */
export interface MailAccount {
  id: string
  label: string
  fromName: string
  fromAddress: string
  replyTo?: string
  host: string
  port: number
  security: TransportSecurity
  username: string
  authMethod: AuthMethod
  /** True when a secret for this account exists in the OS keystore. */
  hasSecret: boolean
  providerId?: string
  /**
   * Free-text group this account belongs to — "Work", "Personal", a client's
   * name. Purely an organising device: it changes how accounts are listed and
   * picked, never which one is used. Optional, so every account written by an
   * earlier build reads as ungrouped rather than as a group called `undefined`.
   */
  group?: string
  /** Socket + greeting timeout for a *single* connection attempt. */
  timeoutMs: number
  /**
   * When the chosen port/encryption pair fails at the handshake, try the other
   * pairs that are plausible for this port before giving up.
   *
   * This exists because "Unexpected socket close" is what a server sends when
   * you speak plaintext at an implicit-TLS port (or the reverse), and that
   * message tells a non-technical user nothing they can act on. Trying the two
   * other combinations takes a few seconds and usually just works.
   */
  autoNegotiate: boolean
  /**
   * Accept self-signed / mismatched TLS certificates. Off by default and
   * surfaced in the UI as a red toggle — it disables the only protection
   * against an active network attacker reading your mail password.
   */
  allowInvalidCert: boolean
  /** Max messages per connection before reconnecting (provider rate limits). */
  poolMaxMessages: number
  /**
   * Where this account sits in a list the user has arranged by hand.
   *
   * Optional, and absent on every account written before drag-ordering
   * existed. Sorting treats "no order" as "after everything that has one,
   * in the array order it already had", so a store that has never been
   * reordered looks exactly as it did — the field only starts mattering once
   * somebody drags something.
   *
   * One number, shared by both places accounts are listed. Settings reads
   * `state.accounts` and the inbox reads `state.inboxAccounts`, which are
   * separate arrays whose orders were never guaranteed to agree; hanging both
   * off this single field is what stops "third in Settings, first in the
   * inbox" from being possible at all, rather than something the two screens
   * have to be kept in step about by hand.
   */
  order?: number
  createdAt: number
  updatedAt: number
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type BodyFormat = 'plain' | 'html' | 'markdown'
export type Priority = 'low' | 'normal' | 'high'

export interface Attachment {
  id: string
  name: string
  size: number
  mime: string
  /**
   * `path`  — reference the file where it sits (immediate sends).
   * `copy`  — an app-private snapshot taken at scheduling time, so a reminder
   *           set for 03:00 still finds its attachment if the original moved.
   * `imap`  — listed on a received message but not yet downloaded. `path` is
   *           empty until something asks for it; see `ensureAttachment`.
   */
  source: 'path' | 'copy' | 'imap'
  /** Empty for an `imap` attachment that has not been downloaded yet. */
  path: string
  /**
   * Which attachment part of the source message this was, counting only
   * attachments and in document order.
   *
   * The identity a later download has to work from. The `id` cannot serve:
   * it is minted per parse, and a body read back out of the on-disk cache has
   * to name the same MIME part the server still holds.
   */
  partIndex?: number
  addedAt: number
  /** Embed in the HTML body rather than attaching (images only). */
  inline: boolean
  cid?: string
}

export interface MessageDraft {
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
  bodyFormat: BodyFormat
  attachments: Attachment[]
  accountId: string
  priority: Priority
  requestReadReceipt: boolean
  /** Send one message per recipient instead of exposing the whole To: list. */
  individualDelivery: boolean
  /**
   * Expand `{{name}}` and friends per recipient before sending — a mail merge.
   * Implies one message each, so it supersedes `individualDelivery` when on.
   * Optional: absent means off, which is what every existing draft means.
   */
  mergeEnabled?: boolean
}

export function emptyDraft(accountId = ''): MessageDraft {
  return {
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    body: '',
    bodyFormat: 'plain',
    attachments: [],
    accountId,
    priority: 'normal',
    requestReadReceipt: false,
    individualDelivery: false,
  }
}

/**
 * What another application handed us to send.
 *
 * Three OS mechanisms produce one of these — Android's share sheet, a
 * `mailto:` link, and Explorer's Send To menu — and they all mean the same
 * thing: someone was in another app, chose Aevistle, and brought part of a
 * message with them.
 *
 * Every field is optional because every source fills in a different subset. A
 * bare `mailto:someone@example.com` carries one address and nothing else; a
 * photo shared from the gallery carries one attachment and nothing else; a
 * "share this article" carries a subject and a body. Whatever is absent is
 * simply left as the user already had it.
 *
 * Deliberately not `Partial<MessageDraft>`. The sender is describing an
 * intention, not editing a draft, and these six fields are the whole of what
 * the platforms can express. Widening it would let another application decide
 * this app's `accountId`, `priority` or `bodyFormat`.
 */
export interface SharePayload {
  to?: string[]
  cc?: string[]
  bcc?: string[]
  subject?: string
  body?: string
  attachments?: Attachment[]
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

export type RecurrenceKind =
  | 'once'
  | 'interval'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'yearly'
  | 'cron'

export type EndMode = 'never' | 'onDate' | 'afterCount'

/**
 * What to do when the machine was asleep across a fire time.
 * `fireOnce` — send one catch-up message on wake (default; a reminder you
 *              missed is still worth having).
 * `skip`     — drop missed runs silently.
 */
export type CatchUpPolicy = 'fireOnce' | 'skip'

export interface Recurrence {
  kind: RecurrenceKind
  /** Epoch ms. For repeating kinds this is the earliest allowed fire time. */
  startAt: number
  /** 'HH:mm', local time — used by daily / weekly / monthly / yearly. */
  timeOfDay: string
  intervalMinutes?: number
  /**
   * Sub-minute repeat cadence for the `'interval'` kind. Takes precedence over
   * `intervalMinutes` when set. Deliberately not extended to the calendar
   * kinds (daily/weekly/monthly/yearly/cron) — nobody schedules "every day at
   * 09:00:00.250", and those branches stay minute-granular on purpose.
   */
  intervalMs?: number
  /** 0 = Sunday … 6 = Saturday. */
  weekdays?: number[]
  dayOfMonth?: number
  /** A 31st in a 30-day month: clamp to the last day, or skip that month. */
  monthDayFallback: 'last' | 'skip'
  /**
   * Which month a yearly rule fires in. **0 = January**, matching
   * `Date.getMonth()`.
   *
   * Spelled out because it once was not: three of the four places that touch
   * this field agreed on 0-based and the fourth — the one that decides whether
   * a given day is a send day — read it as 1-based.
   */
  month?: number
  /** Standard 5-field cron: minute hour day-of-month month day-of-week. */
  cron?: string
  endMode: EndMode
  endDate?: number
  maxRuns?: number
  /** Random 0..n second delay per run, to dodge provider burst limits. */
  jitterSeconds: number
  /** Push Sat/Sun fires to the next Monday. */
  skipWeekends: boolean
  /**
   * What to do when a fire time lands on a non-working day — a weekend, or a
   * public holiday from the calendar in `Settings.workCalendar`.
   *
   * Strictly more expressive than `skipWeekends` above, which stays for the
   * jobs that already use it: this one knows about holidays and make-up
   * workdays, and can move a reminder *earlier* rather than only later. Absent
   * means `'off'`, so nothing changes for a schedule written before it existed.
   */
  workdayPolicy?: WorkdayPolicy
  catchUp: CatchUpPolicy
}

export function defaultRecurrence(now = Date.now()): Recurrence {
  const start = new Date(now + 5 * 60_000)
  return {
    kind: 'once',
    startAt: start.getTime(),
    timeOfDay: `${pad2(start.getHours())}:${pad2(start.getMinutes())}`,
    monthDayFallback: 'last',
    endMode: 'never',
    jitterSeconds: 0,
    skipWeekends: false,
    catchUp: 'fireOnce',
  }
}

export interface RetryPolicy {
  maxAttempts: number
  backoffSeconds: number
  backoffFactor: number
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 3,
  backoffSeconds: 60,
  backoffFactor: 3,
}

export type JobStatus = 'idle' | 'armed' | 'running' | 'done' | 'failed' | 'paused'

/** Highest `count` a burst may request — a hard cap, not a soft warning. */
export const MAX_BURST_COUNT = 500

/**
 * How long a `JobTombstone` is kept before it is pruned.
 *
 * Sync only happens while both devices are open at once (see
 * `core/syncLoop.ts`'s module doc), so two paired devices can easily go a
 * couple of weeks between exchanges. 90 days matches the longest existing
 * retention default (`inboxCacheRetentionDays`) — long enough that a phone
 * left in a drawer over a long trip still gets the cancellation, short enough
 * that the list does not grow forever for a job deleted years ago.
 */
export const JOB_TOMBSTONE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000

/**
 * Send the same message more than once when a job fires, paced rather than
 * all at once. Attached to the job (not the recurrence) because it is a
 * property of "what happens at fire time", independent of how often the fire
 * time itself repeats.
 */
export interface BurstPolicy {
  enabled: boolean
  /** 1..MAX_BURST_COUNT. Rejected outright above the cap, not just warned. */
  count: number
  /** Delay between each send in the burst. */
  pacingMs: number
}

export const DEFAULT_BURST: BurstPolicy = {
  enabled: false,
  count: 1,
  pacingMs: 200,
}

export interface ScheduledJob {
  id: string
  name: string
  enabled: boolean
  draft: MessageDraft
  recurrence: Recurrence
  /** Precomputed upcoming fire times, ascending. Refilled by the core. */
  occurrences: number[]
  runCount: number
  lastRunAt?: number
  lastResult?: 'ok' | 'failed'
  lastError?: string
  retry: RetryPolicy
  status: JobStatus
  burst?: BurstPolicy
  /**
   * Set when this job was created as one stage of a multi-stage reminder —
   * "a week before, the day before, and on the day". Jobs in a chain share the
   * id, and the schedule screen groups them by it.
   *
   * Optional, and everything that does not know about chains keeps working:
   * the scheduler, retries, quiet hours and the control API all see an
   * ordinary job. See `core/chain.ts`.
   */
  chainId?: string
  /** How far before the event this stage fires, in ms. 0 is the event itself. */
  chainLeadMs?: number
  /**
   * Checks made at fire time. All must pass or the run is skipped — with a log
   * line saying which one blocked it, never in silence. See `core/conditions`.
   */
  conditions?: SendCondition[]
  /**
   * Set when the working calendar could not honour this job's `workdayPolicy`
   * — a fire time it had to drop entirely, or a pile-up it had to leave sharing
   * an instant. Absent means the last recomputation was clean.
   *
   * Stored on the job rather than only logged because a log line scrolls away
   * and a reminder that will never be sent should keep saying so. See
   * `core/workCalendar.ts`.
   */
  calendarWarning?: CalendarWarning
  createdAt: number
  updatedAt: number
  /**
   * `occurrences` before the working calendar and quiet hours shifted them —
   * what `computeOccurrences` produced, unshifted. And the `runCount` it was
   * computed against, since a run can end an `afterCount` rule on a day the
   * calendar never touched, which this cache would not otherwise know.
   *
   * Exists purely so that re-arming a job after a calendar or quiet-hours edit
   * can re-shape this list instead of re-running the day-by-day search that
   * built it — a search that depends only on the *recurrence*, never on the
   * calendar. Read as "no cache" when absent, which is true of every job the
   * moment it comes out of hydrate: see the comment where that is cleared for
   * why a value computed in a previous session is not trusted here, even if
   * it looks numerically still in the future.
   */
  rawOccurrences?: number[]
  /** The `runCount` `rawOccurrences` was computed against. See above. */
  rawOccurrencesRunCount?: number
  /**
   * `Settings.localDeviceId` of the one device allowed to actually fire this
   * job. Absent (the default, and every job from before this existed) means
   * "whichever device has it enabled" — unchanged behaviour, and the only
   * sane default for someone who has never paired a second device.
   *
   * Set once two devices are paired and syncing the same job: without this,
   * both devices' schedulers independently decide the same occurrence is
   * theirs to send, and a laptop and a phone that are both open near the
   * fire time can both send it. This field does not stop the job from
   * *syncing* everywhere — every device still sees it, can edit it, pause it,
   * or delete it — it only gates who is allowed to let it actually fire.
   * See `electron/scheduler.ts` and the Android `AevistleScheduler`/
   * `SendWorker`, which both read it the same way.
   */
  executorDeviceId?: string
}

// ---------------------------------------------------------------------------
// Results & logs
// ---------------------------------------------------------------------------

export type ErrorKind =
  | 'auth'
  | 'network'
  | 'tls'
  /** The port and the encryption mode disagree — the server hung up mid-handshake. */
  | 'handshake'
  /** No answer at all within the deadline. Distinct from a refused connection. */
  | 'timeout'
  | 'recipient'
  | 'attachment'
  | 'quota'
  | 'config'
  | 'unknown'

/**
 * What actually happened on the wire.
 *
 * Reported for successes as well as failures: "connected in 380 ms over
 * TLS 1.3" is the difference between a user trusting the Save button and a
 * user wondering whether the green tick meant anything.
 */
export interface TransportDiagnostics {
  /** The encryption mode that finally worked — may differ from the one asked for. */
  securityUsed: TransportSecurity
  port: number
  host: string
  /** How far it got: dns → connect → tls → greeting → auth → done. */
  stage: 'dns' | 'connect' | 'tls' | 'greeting' | 'auth' | 'done'
  /** Number of encryption modes tried before one worked. */
  attempts: number
  /** True when auto-negotiation had to override the user's chosen mode. */
  adjusted?: boolean
}

export interface SendResult {
  ok: boolean
  /**
   * The run was deliberately not attempted because a send condition said so.
   * Kept distinct from both success and failure: nothing went wrong, and
   * nothing was delivered, and a UI that shows only a green tick or a red cross
   * has to lie about one of the two.
   */
  skipped?: boolean
  /** Translation key naming the condition that blocked it. */
  skipReasonKey?: string
  skipReasonValues?: Record<string, string | number>
  messageId?: string
  accepted: string[]
  rejected: string[]
  durationMs: number
  error?: string
  /** Machine-readable failure class, used to decide whether retrying helps. */
  errorKind?: ErrorKind
  diagnostics?: TransportDiagnostics
  /**
   * Only set by an inbox connection test: what the server reported for INBOX.
   * A test that connects but shows "0 messages" against a mailbox the user
   * knows is full is a different problem from one that cannot connect at all,
   * and without these numbers the two look identical on screen.
   *
   * `folders` is the rest of the account's mailboxes with their counts. It
   * answers the question INBOX alone cannot: mail that has been archived is
   * gone from INBOX but still sitting in All Mail, and telling that apart from
   * mail that was actually deleted is the difference between "nothing is
   * wrong" and "something ate your mail".
   */
  mailbox?: {
    total: number
    unseen: number
    folders?: Array<{ path: string; total: number; unseen: number; role?: string }>
  }
}

export interface LogEntry {
  id: string
  at: number
  /**
   * `inbox` is the receiving side's trace: what a sync brought back and which
   * rule decided whether to announce it. Counts only — see `ArrivalReport` in
   * `core/mail/newMail` for why it carries no sender, subject or snippet.
   */
  kind: 'send' | 'schedule' | 'error' | 'system' | 'security' | 'inbox'
  level: 'info' | 'warn' | 'error'
  title: string
  detail?: string
  jobId?: string
  recipients?: number
  durationMs?: number
  /**
   * The `Message-ID` the server gave this send. It is the only durable link
   * between "we sent this" and a bounce that arrives twenty minutes later in
   * the inbox — see `core/receipts`. Optional: entries written before delivery
   * tracking existed simply cannot be correlated, which is the truth.
   */
  messageId?: string
}

// ---------------------------------------------------------------------------
// Contacts, templates, settings
// ---------------------------------------------------------------------------

export interface Contact {
  id: string
  name: string
  address: string
  tags: string[]
  note?: string
  /**
   * Extra columns for mail merge: `{{company}}`, `{{invoice}}`, whatever this
   * particular list needs. Every key here becomes a usable `{{variable}}` for
   * that recipient — see `core/mergeVars`.
   */
  fields?: Record<string, string>
  /** Keep at the top of the list, above the alphabet. */
  pinned?: boolean
  /**
   * When this person's mail should land — their time zone and working hours.
   *
   * Optional, and absent means "no window", which is why adding it changes
   * nothing for any contact that already exists: a reminder goes out when it
   * was scheduled unless somebody has said otherwise about this recipient.
   * See `core/deliveryWindow.ts` for what happens when several recipients'
   * windows cannot all be satisfied.
   */
  deliveryWindow?: DeliveryWindow
  createdAt: number
  /**
   * Optional so a contact saved before this existed still loads. Read as
   * `createdAt` at the point something needs a definite number — see
   * `core/syncScope.ts` and `core/syncConflict.ts`, the two places that
   * actually compare it, for why "never edited since creation" is the right
   * fallback rather than "just synced" (`Date.now()`), which would make every
   * pre-existing contact look like it just changed.
   */
  updatedAt?: number
}

export interface Template {
  id: string
  name: string
  subject: string
  body: string
  bodyFormat: BodyFormat
  createdAt: number
  updatedAt: number
}

export type ThemeMode = 'system' | 'light' | 'dark'
export type AccentId = 'azure' | 'indigo' | 'teal' | 'violet' | 'amber' | 'rose' | 'emerald'
/**
 * `runecircuit`'s own two-axis accent, replacing the seven-way `AccentId`
 * picker for that style only — see the block comment beside `--accent-classical`
 * in theme.css for why one dial was not enough. `accentBase` is the printed-ink
 * half (a card border at rest, the nav underline, the seal-stamp ring);
 * `accentCyber` is the live-trace half that `--accent`/`--accent-text` keep
 * resolving from, same as always.
 */
export type AccentBase = 'ink' | 'crimson' | 'moonwhite' | 'gold'
export type AccentCyber = 'cyan' | 'magenta' | 'blue'
/**
 * How the whole surface is drawn, one layer above `ThemeMode`.
 *
 * Theme decides bright or dim; this decides what the page is made of — the
 * neutrals, the corner radius, how much shadow is allowed, how far apart the
 * lines sit. `midnight` is dark-committed and `contrast` is the accessibility
 * one; see the block comments in `styles/theme.css` for what each is for.
 */
export type VisualStyle =
  | 'aurora'
  | 'graphite'
  | 'paper'
  | 'midnight'
  | 'nordic'
  | 'runecircuit'
  | 'contrast'
export type Density = 'comfortable' | 'compact'
export type LocaleId = 'en' | 'zh-CN' | 'fr' | 'es' | 'ru' | 'ar'
/**
 * What the user picked, which is not the same as which language is showing.
 * `'system'` defers to the OS display language and keeps deferring to it, so a
 * machine that changes language does not leave the app behind.
 */
export type LocalePreference = LocaleId | 'system'

/**
 * A grantable slice of what the control interface (`core/control.ts`) can do.
 *
 * Defined here rather than in `core/control.ts` even though every other
 * control-protocol type lives there, because `control.ts` already imports
 * from this file (`InboxTag`, `Recurrence`) and `Settings.controlScopes`
 * below needs the type — importing it back the other way would make the two
 * files depend on each other. `control.ts` imports `ControlScope` from here
 * instead, the same as its other two imports.
 *
 * `write.contacts` has no operation behind it yet — `controlExecutor.ts` has
 * no control op that writes a contact — so it is a defined-but-unused scope,
 * kept so the type is ready the day one is added rather than being extended
 * (and every existing token silently regranted) at that point. It is also
 * why the Settings screen shows no checkbox for it: a switch that flips and
 * changes nothing is worse than no switch (see `DesktopPrefs`'s doc in
 * `core/bridge.ts` for the same call made about `notifyOnFailure` once).
 */
export type ControlScope =
  | 'read.schedule'
  | 'read.inbox'
  | 'read.contacts'
  | 'write.schedule'
  | 'write.contacts'
  | 'send.immediate'

/** Every scope that exists, for validating what a settings file claims to grant. */
export const ALL_CONTROL_SCOPES: readonly ControlScope[] = [
  'read.schedule',
  'read.inbox',
  'read.contacts',
  'write.schedule',
  'write.contacts',
  'send.immediate',
]

/**
 * What the app lock stores. Never the PIN itself: `hash` is the result of
 * `hashPin` in `core/security/pinHash.ts` — an iterated SHA-256 over
 * `salt:pin` — and `salt`/`iterations` are the other two inputs, kept beside
 * it so the parameters can change later without invalidating every lock
 * created under the old ones.
 */
export interface AppLockSettings {
  enabled: boolean
  hash: string
  salt: string
  iterations: number
}

export interface Settings {
  themeMode: ThemeMode
  /**
   * Required, not optional, because `DEFAULT_SETTINGS` is merged under every
   * stored settings object at boot. The default is `'paper'` as of 0.4.0 —
   * the style drawn for the 宋体/Times reading pairing — and only a stored
   * settings object *without* the field ever sees the default: every install
   * that has opened the appearance card carries its own value and keeps the
   * look it chose. A pre-`visualStyle` install does change from aurora to
   * paper on update; that is the new default doing its job, not an accident.
   */
  visualStyle: VisualStyle
  accent: AccentId
  /**
   * `runecircuit`'s own accent choice, on the two axes described beside
   * `AccentBase`/`AccentCyber` above. Optional and defaulted at the read site
   * (`?? 'ink'` / `?? 'cyan'`), same convention as `listDensity` — an install
   * from before this existed has never touched either dial.
   */
  accentBase?: AccentBase
  accentCyber?: AccentCyber
  /**
   * How strongly `runecircuit`'s ceremonial layer shows: card grain, the
   * hover glow's neon mix, the solar-term wash, seal-stamp/ink-bloom motion.
   * 0-100; read as `--intensity` (0-1) everywhere those tokens are declared.
   * Optional for the same reason `accentBase` is — an older install reads as
   * the default via `?? 60`, not as "off".
   */
  themeIntensity?: number
  density: Density
  locale: LocalePreference
  /** Ask before sending to more than N recipients at once. */
  bulkConfirmThreshold: number
  /** Warn when total attachment size exceeds this (MB). */
  attachmentWarnMb: number
  /** Hard refusal above this (MB) — most providers reject past ~25 MB. */
  attachmentMaxMb: number
  /** Snapshot attachments into app storage when scheduling. */
  snapshotAttachments: boolean
  notifyOnSuccess: boolean
  notifyOnFailure: boolean
  minimiseToTray: boolean
  launchAtLogin: boolean
  logRetentionDays: number
  /**
   * Hard ceiling on how many activity entries are kept, whatever their age.
   *
   * Days alone is not a retention policy on a busy account: a thousand sends
   * inside the window are a thousand rows of recipients still on disk. Both
   * limits apply, and whichever bites first wins.
   */
  logMaxEntries: number
  /** Redact recipient addresses in the on-disk log. */
  redactLogs: boolean
  /**
   * Seconds between pressing Send and the message actually leaving, during
   * which the same spot on screen takes it back. 0 turns the window off.
   * The countdown lives on the compose screen; leaving that screen
   * mid-countdown sends immediately rather than silently dropping the send —
   * see the pending-send block in `ComposeView`.
   */
  undoSendSeconds?: number
  /**
   * The reader's magazine layout: a centred measure, wider margins, the
   * subject set as a headline. Display only — nothing about the message
   * itself changes. Toggled from the reader's own header, stored here so a
   * choice made on one screen size is the same choice on every other.
   */
  magazineReader?: boolean
  /**
   * PIN gate over the whole UI. Absent until someone sets it up. This locks
   * the *screen*, not the data — `state.json` is as readable on disk as it
   * ever was, and the Settings card that enables it says exactly that.
   */
  appLock?: AppLockSettings

  // --- delivery limits ----------------------------------------------------
  /**
   * Hold scheduled sends that land inside a nightly window until it ends.
   * An immediate send is never held — the user is standing right there.
   */
  quietHoursEnabled: boolean
  /** 'HH:mm' local. Start may be later than end; the window then wraps midnight. */
  quietStart: string
  quietEnd: string
  /** Seconds to wait for one connection attempt before moving on. */
  connectTimeoutSeconds: number
  /**
   * Which days count as working days, shared by every schedule that opts into
   * `Recurrence.workdayPolicy`. Optional so an older install reads as "the
   * usual Saturday and Sunday, no holidays".
   */
  workCalendar?: WorkCalendar
  /**
   * When `workCalendar` last changed on *this* device. Undefined reads as 0 —
   * older than anything a peer could send. This is what lets device sync
   * (`core/syncLoop.ts`) treat the calendar as last-write-wins instead of
   * exchanging whichever value each side happened to hold before the other's
   * update arrived, which is a swap, not a sync.
   */
  workCalendarUpdatedAt?: number
  /**
   * Tint each day on the working calendar by how many sends land on it.
   *
   * On by default; the switch exists for the reader who finds five shades of
   * the accent distracting rather than informative, not because the heatmap is
   * expensive to compute — `loadLevel` runs once per day inside the marks memo
   * either way, and this only decides whether the result reaches the grid.
   */
  calendarHeatmapEnabled?: boolean
  /**
   * Hold a send that fails for a reason a retry could fix, and try again on a
   * backoff instead of losing it. On by default — the alternative is retyping.
   */
  offlineQueueEnabled?: boolean
  /** Keep a rolling history of the compose draft so a mistake is recoverable. */
  draftHistoryEnabled?: boolean

  // --- updates ------------------------------------------------------------
  /**
   * Automatic updates: check GitHub at startup and, when a newer release
   * exists, download it in the background. Installing still asks first — this
   * never closes or replaces the window on its own. Off stops the startup and
   * daily checks; the manual check in Settings keeps working. Sends no user
   * data. Default on.
   */
  updateCheckOnStart: boolean

  // --- control interface ----------------------------------------------------
  /**
   * Let other programs on this machine — Claude Code, a script, a scheduler —
   * read the app's state and create reminders. Off by default: it opens a
   * loopback port, and a port nobody asked for is an attack surface nobody
   * audited. Optional so an install written by an older build reads as off.
   */
  controlEnabled?: boolean
  /**
   * Additionally let those callers send mail immediately. Separate from the
   * switch above on purpose: reading state and queuing a reminder can be
   * undone, and mail that has left cannot.
   *
   * Doubles as the grant for the `send.immediate` scope below — see
   * `effectiveControlScopes` in `core/control.ts`. Kept as its own field
   * rather than folded into `controlScopes` so this one master switch stays
   * exactly as legible and as easy to audit at a glance as it always was.
   */
  controlAllowSending?: boolean
  /**
   * Fine-grained permissions for the control interface, narrowing what
   * `controlEnabled` alone used to grant unconditionally. See `ControlScope`
   * and `OP_SCOPES` in `core/control.ts` for which operation needs which
   * scope.
   *
   * Optional so an install written before this field existed reads as every
   * scope granted — `normalizeControlScopes(undefined)` — which is exactly
   * what flipping `controlEnabled` on used to mean, so nobody's already-
   * working automation silently stops on upgrade. A fresh install starts the
   * same way (see `DEFAULT_SETTINGS`) and the settings screen is where a user
   * narrows it down from there.
   *
   * `send.immediate` is deliberately never read from here — see
   * `controlAllowSending`'s doc — so this array only needs to carry the other
   * five.
   */
  controlScopes?: ControlScope[]
  /**
   * Serve the working calendar as a live `.ics` address on the same loopback
   * server the control interface uses, so a desktop calendar app can subscribe
   * once and stay current instead of being re-exported by hand. Off by
   * default, and independent of `controlEnabled` — mirroring it rather than
   * riding on it: someone who wants their calendar app to see holidays and
   * make-up days has not thereby agreed to let a program create reminders, and
   * the reverse is just as true.
   *
   * Unlike the control API this route is deliberately unauthenticated (see
   * `electron/controlServer.ts`), so it is judged on its own — only the
   * working calendar's dates go out, never a reminder's recipients or subject.
   */
  calendarSubscribeEnabled?: boolean

  // --- sending account -----------------------------------------------------
  /**
   * Preferred sender for new drafts. When unset, `upsertAccount` falls back to
   * "first account added" — the behaviour every earlier build already had, so
   * leaving this unset changes nothing for an existing install.
   */
  defaultAccountId?: string

  // --- inbox cache ----------------------------------------------------------
  /** Eviction ceiling for cached message bodies/attachments, combined across accounts. */
  inboxCacheMaxMb: number
  /** Cached bodies older than this (and already read) are evicted first. */
  inboxCacheRetentionDays: number
  /**
   * How often enabled accounts are checked for new mail, in minutes. `0` turns
   * automatic checking off and leaves only the refresh button.
   *
   * Optional so an install written by an older build keeps working: absent
   * means "use the default", not "never check".
   */
  inboxSyncMinutes?: number
  /**
   * Hold a connection open per receiving account so new mail arrives at once
   * instead of at the next check. Optional and defaults to on; the timed check
   * keeps running either way, so turning this off costs latency only.
   */
  inboxPush?: boolean
  /**
   * How far a sync goes downloading message bodies nobody has asked for yet.
   *
   * Opening a message whose body was not prefetched costs a full IMAP ladder —
   * six to eight sequential round trips at 50-150 ms each on a phone, before
   * the first byte of text moves — so the coverage of this prefetch is
   * essentially the whole "why is opening a mail slow" question. A sync lists
   * up to `INBOX_LIST_FETCH_CEILING` messages, but this prefetch only ever
   * covers the newest `INBOX_LIST_FETCH_LIMIT` of them on an unmetered link —
   * everything past that, listed or not, loads on demand when opened.
   *
   * The choice this setting offers is only about a *metered* one:
   *
   *   - `'wifi'` (the default, and what every build before this one did):
   *     on mobile data, stay inside the small budget that shipped — a handful
   *     of the newest messages and well under a megabyte. Everything else loads
   *     when it is opened.
   *   - `'always'`: cover the whole list on mobile data too, under a raised but
   *     still real byte ceiling. For someone with a large allowance who would
   *     rather spend it than wait.
   *
   * There is no "no limit" option on purpose: an account with a decade of mail
   * and a phone plan is not a combination worth handing an unbounded download.
   *
   * Read on Android, where the OS can actually answer "is this connection
   * metered". The desktop has no such signal — Electron exposes none, and a
   * laptop on a phone hotspot looks exactly like one on Ethernet — so the
   * desktop treats every link as unmetered and this setting changes nothing
   * there. Stated rather than quietly implemented, because a switch that does
   * nothing on the platform someone is looking at is worse than no switch.
   *
   * Optional so an install written by an older build keeps working: absent
   * means `'wifi'`.
   */
  inboxPrefetchFull?: 'wifi' | 'always'
  /**
   * Raise a system notification when a verification code arrives, carrying the
   * code itself so it can be read without opening anything.
   *
   * Optional and defaults to on. Only high-confidence hits qualify: a
   * notification that fires on a guess trains people to ignore the ones that
   * are right.
   */
  notifyOnCode?: boolean
  /**
   * Raise a system notification when ordinary mail arrives.
   *
   * Optional and defaults to on. Until this setting existed there was nothing
   * to switch: a mailbox the app was actively watching could take delivery of
   * anything that was not a verification code in complete silence, on both
   * platforms, which is the whole of what "the new-mail notification is not
   * good enough" turned out to mean.
   *
   * What qualifies is decided by `core/newMail.ts`, not here — unseen, newer
   * than half an hour, and not part of the first sync after launch. Quiet
   * hours suppress it too, which is a deliberate asymmetry with
   * `notifyOnCode`: a code is time-critical by nature and someone waiting for
   * one at 02:00 is waiting on purpose, whereas a newsletter at 02:00 is the
   * exact thing a nightly window exists to hold back.
   */
  notifyOnNewMail?: boolean
  /**
   * Announce mail even when another device has already read it.
   *
   * Off by default, and it stays off because the rule it disables is right for
   * a mailbox where "unread" means something: a message read on the phone two
   * minutes ago is not news on the laptop.
   *
   * It exists because that assumption fails completely, and silently, for a
   * common setup. A phone with a second mail app on the same account marks
   * everything `\Seen` within seconds of delivery, so every message this app
   * ever sees is already read and *every* new-mail notification is suppressed —
   * on every device at once, forever, with the mail itself arriving and listing
   * perfectly. Measured on the reporting user's own install: five accounts, 187
   * cached messages, 187 of them `\Seen`, zero unread confirmed independently
   * against the provider's own API, and forty notifications delivered by
   * Windows in total with the most recent one predating three separate
   * arrivals.
   *
   * The switch alone would only move the guessing somewhere else, so it ships
   * with the trace: `kind: 'inbox'` log entries name the rule that suppressed
   * each arrival, which is what makes this a decision rather than a dial to
   * fiddle with.
   */
  notifyReadElsewhere?: boolean
  /**
   * Which accounts may raise new-mail notifications, keyed by `accountId`.
   *
   * Absent key means "follow `notifyOnNewMail`", so an install that never
   * opens this control behaves exactly as it did before it existed. `false`
   * means this mailbox never rings — the recruitment-spam account, the one
   * that receives forty newsletters a day — while the others still do.
   *
   * The coarse control, and for most people the only one of the three they
   * ever touch. See `core/mail/notifyPolicy.ts` for how it composes with the
   * two below.
   */
  notifyAccounts?: Record<string, boolean>
  /**
   * Addresses or domains whose mail may ring. Empty means everyone's may.
   *
   * The strictest of the three rules and opt-in for that reason: once there is
   * one entry, everybody else is silent. An empty list therefore has to mean
   * "no opinion" rather than "nobody", since the two are indistinguishable on
   * screen and one of them is the bug this feature exists to fix.
   */
  notifySenders?: string[]
  /**
   * Words that force a notification through, whatever else would have stopped
   * it.
   *
   * A subject carrying 验证码 or "invoice" or "interview" rings even when the
   * message was already read on another device, even when the sender is not on
   * the list above, and even inside quiet hours — the rules exist for ordinary
   * mail, and the point of "ordinary" is that some mail is not.
   *
   * Empty by default and deliberately not seeded: a keyword outranks quiet
   * hours, so shipping with three of them would be shipping permission to wake
   * someone at 03:00 for a word they never chose.
   */
  notifyKeywords?: string[]
  /**
   * Keep receiving mail after the app has been quit entirely.
   *
   * Off by default, and it has to be: an application that relaunches itself
   * after you closed it is a thing people are right to resent, so this is a
   * decision the user makes once, in words, rather than a default they
   * discover. Windows only — see `electron/backgroundMailTask.ts`.
   *
   * Turning it on does not make notifications *better* while the app is open;
   * it closes the one gap that no amount of work inside the process can, since
   * every desktop notification is raised by the renderer and a quit app has no
   * renderer.
   */
  keepReceivingWhenClosed?: boolean
  /**
   * The key combination that shows this window, and hides it again.
   *
   * An Electron accelerator string; `null` switches it off; absent means "never
   * chosen", which the main process resolves to the built-in default. Desktop
   * only — Android has no global keyboard to grab and the browser preview
   * cannot grab one.
   *
   * Stored here rather than only in the main process because settings are the
   * document the user backs up and syncs between devices, and a shortcut people
   * have retrained their hands on is exactly the kind of thing that should
   * survive a reinstall.
   */
  toggleShortcut?: string | null
  /**
   * Turn `$E = mc^2$` in a message into mathematics instead of leaving it as
   * punctuation.
   *
   * Default on. Off is worth having for one specific reader: someone whose mail
   * is full of shell and currency, for whom `$PATH` and `$40–$50` are prose. The
   * renderer already skips `<pre>` and `<code>`, so that case is narrower than
   * it sounds, but "my mail looks wrong now" needs a switch and not an
   * explanation. See `core/mail/math.ts`.
   */
  renderMath?: boolean
  /**
   * Put a freshly found code straight on the clipboard.
   *
   * Only ever fires while "waiting for a code" is switched on, and only for the
   * first high-confidence code of that wait. Silently replacing the clipboard
   * is a real cost — whatever was there is gone — so it is confined to the
   * window where the user has explicitly said the next code is what they want.
   */
  autoCopyCode?: boolean
  /**
   * Copy every arriving verification code to the clipboard, not only the one
   * a waiting session asked for.
   *
   * Default off, and that is a decision rather than an oversight: replacing
   * the clipboard is destructive — whatever was on it is gone — and
   * `CodeCheck`'s waiting mode already covers the case where the user has
   * said the next code is what they want. This switch is for the person who
   * has weighed that and wants every code ready to paste anyway.
   */
  codeAutoCopyAlways?: boolean
  /**
   * Senders that may never raise a new-mail notification — the blocklist to
   * `notifySenders`' allowlist, same matching rules, honoured by the renderer
   * and by the Android background worker alike. The mail still arrives and
   * still lists; only the interruption is refused.
   */
  mutedSenders?: string[]
  /** Senders whose fresh arrivals are tagged 关注 automatically. */
  autoFlagSenders?: string[]
  /** Senders whose fresh arrivals are tagged 重要 automatically — outranks the flag list. */
  autoImportantSenders?: string[]
  /**
   * How the inbox groups its rows: by day (the default), by sender, or by
   * conversation (messages sharing a subject once its Re:/Fwd: armour is off).
   *
   * A setting rather than screen state so the choice survives a restart — a
   * grouping that resets is a grouping nobody trusts enough to lean on.
   */
  inboxGrouping?: 'day' | 'sender' | 'thread'
  /**
   * Corrections the user has made to code extraction, per sender domain.
   *
   * Stored rather than inferred each time, because the whole value of a
   * correction is that it survives the mail it was made in being deleted.
   */
  codeRules?: CodeRule[]
  /**
   * Show the codes screen as one code at screen width, instead of a list.
   *
   * Off by default, because the list is the honest default: it shows every
   * code that arrived, and a screen that shows exactly one is a screen that
   * cannot answer "did the second one come through". What it buys is the case
   * the whole feature exists for — reading six digits off a phone held at
   * arm's length, or by someone who cannot read 29px comfortably — and for
   * that case the list is the thing in the way.
   *
   * A preference rather than a per-visit toggle: somebody who needs the digits
   * large needs them large every time, and a mode that reset on every launch
   * would be a mode they had to turn on before every code.
   */
  codesBigDigits?: boolean
  /**
   * Row height across the list screens. `standard` is the default; `compact`
   * fits about a third more rows, `roomy` is for reading at a distance.
   *
   * Distinct from `density`, which is the global control spacing scale — this
   * one only moves list rows, and the two are set from different places.
   */
  listDensity?: 'compact' | 'standard' | 'roomy'
  /**
   * How large the text is, everywhere.
   *
   * Implemented as a root `font-size` rather than as a second type scale,
   * because the whole scale is already in `rem` — `--text-xs` through
   * `--text-2xl` and every `--sp-*` step. Changing the root moves all of them
   * together and in proportion, which is the difference between "large text"
   * and "the same layout with bigger letters in it": the gaps grow with the
   * words, so a paragraph at 125% reads like a paragraph rather than like a
   * cramped one.
   *
   * The control ladder (`--ctl-*`) stays in px on purpose. A button does not
   * need to be 25% taller because its label is; it needs to be *at least* as
   * tall as its label, which `min-height` plus a grown line box already gives
   * — measured, a 48px button becomes 50px at `larger` and stops there. Making
   * the ladder scale too would push the tab bar and every row height up with
   * it and cost a list row per screen for nothing.
   *
   * Not the same thing as the system font-size setting, and not a replacement
   * for it: Android's own text scaling still applies on top of this, because
   * nothing here pins the root size in px.
   */
  textScale?: 'standard' | 'large' | 'larger'
  /**
   * Move the screen down into thumb reach on a phone.
   *
   * A phone is held at the bottom and the screen is taller than a thumb. The
   * app already puts what it can down there — the tab bar, the send buttons —
   * but a screen's own title row and its actions are at the top by definition,
   * and on a 6.7" phone the top corner is a two-handed reach.
   *
   * Off by default, and it costs what it says: the content column loses the
   * band it is pushed down by. On the compose screen that band comes out of
   * the message box, which is the one place in this app where height is
   * already contested — so this is offered rather than assumed, and the
   * settings copy says so.
   *
   * Phone only. `data-shell="mobile"` gates it in the stylesheet: on a desktop
   * window there is a pointer and nothing to reach for.
   */
  oneHand?: boolean
  /**
   * How many times each Home destination has been opened on *this* device.
   *
   * The phone Home screen is an eight-cell grid: seven destinations ranked by
   * this map, and an eighth cell that is permanently 更多. That bound is the
   * mechanism behind "新加的功能不会破坏界面美感" — a twelfth or fortieth
   * feature changes which seven are on top and nothing else, because the
   * screen's shape does not depend on how many destinations exist. See
   * `styles/app/21-home-grid.css` and `views/HomeView.tsx`.
   *
   * Deliberately NOT part of `AppearanceSettings` (`core/ops/backup.ts`), so
   * it does not travel over the 'appearance' sync scope. Two devices are used
   * differently — a phone opens codes and the inbox, a desktop opens the
   * calendar and the log — and a ranking is only useful if it describes the
   * device you are holding. It is still inside `Settings`, so an ordinary
   * backup carries it and a restored install starts from a familiar layout
   * rather than the cold default order.
   *
   * Keys are `ViewId | HomeFeatureId` (`core/nav.ts`). Untyped as
   * `Record<string, number>` rather than a mapped type over those unions
   * because a persisted file outlives the code that wrote it: an id that has
   * since been renamed or removed must be able to sit in this map harmlessly
   * and be ignored at read time, not make the whole settings object fail to
   * type-check after an upgrade.
   */
  navUsage?: Record<string, number>
  /**
   * The eight Home cells, chosen by hand, in the order they are drawn.
   *
   * `undefined` means "nobody has arranged this yet", and the grid falls back
   * to `navUsage`'s ranking — which is the whole of what 0.3.3 had. The moment
   * this array exists it wins outright: an arrangement someone sat down and
   * made is not something a usage counter gets to quietly rearrange under
   * their finger three days later.
   *
   * Exactly `HOME_GRID_SLOTS` entries and no duplicates, enforced by
   * `sanitiseHomeGrid` in `core/nav.ts` rather than by the type, for the same
   * reason `navUsage` is a loose `Record`: this is persisted data that outlives
   * the code that wrote it, and an id retired in a later version has to be
   * droppable at read time instead of making the settings file fail to parse.
   *
   * Not in `AppearanceSettings`, for the same reason `navUsage` is not — see
   * its note above. A phone's eight and a desktop's eight are different eights.
   */
  homeGrid?: string[]
  /**
   * What each Home cell is called, when the app's own name for it is not what
   * this person calls it. Keyed by the same `ViewId | HomeFeatureId` ids
   * `homeGrid` holds; an id with no entry keeps the translated default.
   *
   * A sparse override map rather than a name per cell, and that is the whole
   * design: an eight-entry array of names would have to be re-filled every
   * time the grid was rearranged, would go stale against the language picker
   * (a name written out in English stays English when the app is set to
   * Chinese), and would make "reset" ambiguous. Absent means "call it whatever
   * this locale calls it", which is the state every fresh install is in and
   * the state `home.arrangeReset` puts it back to.
   *
   * Loose `Record<string, string>` for the same reason as `navUsage` — see its
   * note. Persisted data outlives the ids it names.
   */
  homeGridNames?: Record<string, string>
  /**
   * Which glyph each Home cell draws, when the app's own choice is not the one
   * this person recognises. Same keys and same sparse-override rule as
   * `homeGridNames`; the value is an id from `HOME_CELL_ICONS` in
   * `views/HomeView.tsx`.
   *
   * An unknown value is ignored at render rather than corrected on load, which
   * is the same read-time tolerance `sanitiseHomeGrid` gives the grid itself:
   * an icon retired in a later version must leave a cell looking ordinary, not
   * leave the settings file unparseable.
   */
  homeGridIcons?: Record<string, string>
  /**
   * Show the one-card summary — who, how many, how big, when — before a send
   * actually goes. Default on. Off is for people who send the same message to
   * the same person all day and have measured that the extra tap costs them
   * more than a mis-send would.
   */
  composePreflight?: boolean
  /**
   * Show the "N things to check" strip on the compose screen — the count of
   * non-blocking advisories (`validate.noSubject`, a stale-looking date
   * phrase, and the rest of `core/sendGuardian.ts`'s guesses about intent).
   * Default on. Off does not hide an error that actually blocks Send — a
   * missing recipient still has to be visible, or Send looks broken rather
   * than disabled for a reason — it only stops the advisory-only strip from
   * appearing on every draft that has one.
   */
  composeAdvisoriesEnabled?: boolean
  /**
   * Whether `composeAdvisoriesEnabled` is the user's own choice yet.
   *
   * The field shipped in 0.3.11 with the setting *itself* defaulting to on,
   * then 0.3.12 changed the default to off — but `{...DEFAULT_SETTINGS,
   * ...stored.settings}` (see `AppState`'s load path) means anyone who had
   * already run 0.3.11 has `composeAdvisoriesEnabled: true` sitting in their
   * saved state, and a changed *default* cannot out-rank a value that is
   * already stored. Same shape as `imagePolicyChosen`: until this is `true`,
   * `effectiveComposeAdvisories` ignores whatever `composeAdvisoriesEnabled`
   * currently holds and answers `false`, so the strip actually goes away
   * regardless of what an earlier version already wrote to disk. Set once,
   * the moment somebody touches the Settings toggle either direction.
   */
  composeAdvisoriesChosen?: boolean
  /**
   * Repaint a received HTML body for dark mode instead of showing the sender's
   * white page inside a dark app. Default on, and always overridable per
   * message from the reader — see `MessageBodyFrame`. Some senders' layouts
   * do not survive inversion, which is why the escape hatch is per message and
   * one tap away rather than buried here.
   */
  readerDarkInvert?: boolean
  /** Collapse quoted history in a received message behind one line. */
  readerFoldQuotes?: boolean
  /**
   * Short vibrations on send, on failure, and on copying a code. Android only
   * — `navigator.vibrate` is a no-op on the desktop build — and off by default
   * on no device: it is on, because the whole point is knowing a send went
   * without looking at the screen, and a person who does not want it will find
   * it here on their first annoyed visit.
   */
  haptics?: boolean
  /**
   * When any `AppearanceSettings` field (`core/backup.ts`) last changed on
   * *this* device. Same last-write-wins role as `workCalendarUpdatedAt` — see
   * its doc — but for the "match my theme" scope instead of the calendar.
   */
  appearanceUpdatedAt?: number
  /**
   * This install's own stable identity, minted once at first boot and never
   * regenerated. Distinct from `PairedDevice.id`, which names a *pairing
   * relationship* and is shared between exactly two devices — the whole
   * reason this field exists is that neither device can otherwise tell "is
   * this id me?" apart from "is this id my peer?", since a pairing id looks
   * identical from both ends. Exchanged with a peer over ongoing sync (see
   * `SyncExchangePayload.selfDeviceId`) so it can be written into
   * `ScheduledJob.executorDeviceId`.
   */
  localDeviceId?: string
  /**
   * Whether the remote-image control in Settings has ever been used.
   *
   * A migration marker, not a preference: see `effectiveImagePolicy`. It is
   * app-wide because the thing it records — "the user has seen and answered
   * this question" — is app-wide, while the answer itself is stored per
   * account in `InboxAccountState.showRemoteImages`.
   */
  imagePolicyChosen?: boolean

  // --- daily digest ---------------------------------------------------------
  /**
   * Mail the user a summary of their own schedule once a day.
   *
   * Implemented as an ordinary scheduled reminder with a fixed id, not as a
   * second timer: the app's whole design is one recurrence engine budgeting
   * absolute timestamps while the two native schedulers only answer "wake me at
   * T", and a digest with its own clock would be a second answer to the
   * question that engine exists to own. See `core/digest.ts`.
   */
  digestEnabled: boolean
  /** 'HH:mm', local. Fed straight into the recurrence as a daily rule. */
  digestTime: string
  /** Which account sends it. Unset falls back to `defaultAccountId`. */
  digestAccountId?: string
  /** Where it goes. Empty means the sending account's own address — yourself. */
  digestTo?: string

  // --- holiday greetings ----------------------------------------------------
  /**
   * Defaults for the greeting *planner*, which is a button and not a
   * background task. Nothing in this group causes mail to exist; the user
   * reviews a plan and confirms it, and what that creates is ordinary visible
   * scheduled jobs. See `core/greetings.ts` for why that is not negotiable.
   */
  greetingCountry: string
  /** 'HH:mm', local — when a created greeting leaves on its day. */
  greetingTime: string
  /**
   * Templates. Empty means "use the translated default", so the suggestion
   * arrives in the user's own language instead of in English forever.
   */
  greetingSubject: string
  greetingBody: string
  greetingAccountId?: string
}

/**
 * Below this `themeIntensity`, `runecircuit`'s seal-stamp/ink-bloom motion is
 * skipped outright — `data-atmosphere-motion` in AppState.tsx — rather than
 * just playing faintly. A keyframe scaled to near-zero opacity is still a
 * keyframe someone has to sit through; a low intensity should mean "quiet",
 * not "the same animation, harder to see".
 */
export const ATMOSPHERE_MOTION_MIN = 15

export const DEFAULT_SETTINGS: Settings = {
  themeMode: 'system',
  visualStyle: 'paper',
  accent: 'azure',
  accentBase: 'ink',
  accentCyber: 'cyan',
  themeIntensity: 60,
  density: 'comfortable',
  locale: 'system',
  bulkConfirmThreshold: 10,
  attachmentWarnMb: 10,
  attachmentMaxMb: 25,
  snapshotAttachments: true,
  notifyOnSuccess: true,
  notifyOnFailure: true,
  minimiseToTray: true,
  launchAtLogin: false,
  logRetentionDays: 30,
  logMaxEntries: 500,
  redactLogs: false,
  undoSendSeconds: 5,
  magazineReader: false,
  quietHoursEnabled: false,
  quietStart: '22:00',
  quietEnd: '07:00',
  connectTimeoutSeconds: 20,
  workCalendar: { weekend: [0, 6], holidays: [], workdays: [] },
  calendarHeatmapEnabled: true,
  offlineQueueEnabled: true,
  draftHistoryEnabled: true,
  updateCheckOnStart: true,
  controlEnabled: false,
  controlAllowSending: false,
  // Every scope but `send.immediate` (governed by `controlAllowSending`
  // alone — see that field's doc). Matches what `controlEnabled` used to
  // grant unconditionally, before scopes existed to narrow it.
  controlScopes: ALL_CONTROL_SCOPES.filter((s) => s !== 'send.immediate'),
  calendarSubscribeEnabled: false,
  inboxCacheMaxMb: 500,
  inboxCacheRetentionDays: 90,
  inboxSyncMinutes: 5,
  inboxPush: true,
  // Wi-Fi, deliberately. See the field's doc: the whole list is prefetched on
  // an unmetered link either way, and this default is what keeps a phone on
  // mobile data spending exactly what the build before this one spent.
  inboxPrefetchFull: 'wifi',
  notifyOnCode: true,
  notifyOnNewMail: true,
  /* All three empty/absent, which is the behaviour that shipped before them:
     every account rings, every sender may, no word forces anything. Seeding
     any of the three would be inventing a preference the user never stated —
     and in the keyword case, inventing permission to override quiet hours. */
  notifyAccounts: {},
  notifySenders: [],
  notifyKeywords: [],
  keepReceivingWhenClosed: false,
  autoCopyCode: true,
  codeAutoCopyAlways: false,
  mutedSenders: [],
  autoFlagSenders: [],
  autoImportantSenders: [],
  inboxGrouping: 'day',
  codeRules: [],
  codesBigDigits: false,
  listDensity: 'standard',
  textScale: 'standard',
  oneHand: false,
  /* Empty, not a seeded order. The grid falls back to `HOME_GRID_ORDER`'s
     hand-chosen default until this device has actually opened something —
     see `core/nav.ts`. Seeding counts here would be inventing usage that
     never happened, and would then have to be out-weighed before the real
     ranking could show through. */
  navUsage: {},
  /* Absent, not pre-filled with the default eight. The distinction is the
     feature: `undefined` means "never arranged", which is what lets the grid
     keep ranking by use until somebody actually arranges it. Writing the
     default order in here would make every fresh install look like a decision
     had already been made, and would freeze the order for people who never
     opened the editor. */
  homeGrid: undefined,
  /* Absent for the same reason `homeGrid` is: "never renamed" and "renamed to
     exactly the default" are different states, and only the first one follows
     the language picker. `home.arrangeReset` clears all three together. */
  homeGridNames: undefined,
  homeGridIcons: undefined,
  composePreflight: true,
  // Off by default: what this gates (HealthBoard's info-level notes plus Send
  // Guardian's non-blocking guesses, e.g. "未来 7 天有 N 次发送") was asked to be
  // gone from the compose screen, repeatedly — and is no longer shown there at
  // all regardless of this flag; see `guardianFindings` in `ComposeView.tsx`,
  // now surfaced only in `PreflightDialog` at Send. An error that actually
  // blocks Send is a different set (`ComposeView`'s `issues`/`blocked`) and
  // still shows — and still blocks — regardless of this flag.
  /* Back on by default as of 0.4.0 — the user picked "发送前小检查" off the
     enhancement menu, and this switch is that feature. `composeAdvisoriesChosen`
     still outranks it: anyone who turned advisories off by hand stays off. */
  composeAdvisoriesEnabled: true,
  composeAdvisoriesChosen: false,
  readerDarkInvert: true,
  readerFoldQuotes: true,
  haptics: true,
  imagePolicyChosen: false,
  digestEnabled: false,
  digestTime: '08:00',
  digestTo: '',
  greetingCountry: 'CN',
  greetingTime: '09:00',
  greetingSubject: '',
  greetingBody: '',
}

// ---------------------------------------------------------------------------
// Inbox (receiving)
// ---------------------------------------------------------------------------

/**
 * Local-only, never synced back to the server as an IMAP keyword. Keeping it
 * device-local sidesteps negotiating PERMANENTFLAGS support per provider for
 * a feature that only needs to exist for this one user on this one device.
 */
export type InboxTag = 'none' | 'flagged' | 'important'

export interface InboxMessage {
  id: string
  accountId: string
  folderPath: string
  uid: number
  /** Stale cached UIDs are worthless the moment this changes — see InboxFolder. */
  uidValidity: number
  messageId?: string
  from: string
  /**
   * The first `To` address, kept as a plain string because every list row and
   * every older cached message already reads it that way.
   *
   * `toAll` below is the honest version. This stays as the one-line answer.
   */
  to: string
  /**
   * Every `To` recipient, in the order the envelope listed them.
   *
   * Optional because a row written by a build before this existed has no such
   * field, and a missing list must read as "we never captured it" rather than
   * as "this message had exactly one recipient" — the two look identical in
   * the reader otherwise, and the second one is a lie.
   */
  toAll?: string[]
  /**
   * Every `Cc` recipient.
   *
   * There is deliberately no `bcc`. A blind copy is stripped by the sending
   * server before the message reaches anyone else's mailbox: it is not that
   * this app declines to show it, it is that the bytes do not arrive. The one
   * exception — being blind-copied oneself — shows up in neither list either,
   * which is exactly what every other mail client shows too.
   */
  cc?: string[]
  subject: string
  /** Epoch ms. */
  date: number
  snippet: string
  sizeBytes: number
  hasAttachments: boolean
  seen: boolean
  tag: InboxTag
  /** Whether the sanitized body is present in the on-disk cache right now. */
  bodyCached: boolean
}

/**
 * Whether the server took the `\Seen` change.
 *
 * Declared here, in the shared types, rather than beside either implementation:
 * the desktop main process and the Android plugin both answer this question,
 * over two entirely separate code paths, and the renderer reads both answers
 * through one call site. A shape typed once per platform is a shape that drifts.
 *
 * `reason` is an identifier, never prose: the renderer decides what to say and
 * in which language, and neither backend has any business writing user-facing
 * text.
 * The two platforms classify a failure at different resolutions, and the union
 * below is deliberately the sum rather than a lowest common denominator:
 * Android routes this through the same `classify` the send path uses, which
 * already distinguishes `auth` from `timeout` from `tls`, and flattening that
 * to one `failed` would throw away detail that is already correct. The
 * renderer does not branch on most of it — it needs `ok`, and it needs to know
 * whether retrying is pointless, which is what `isRetryableSeenFailure` below
 * answers.
 *
 *   - `not-requested` — the patch did not ask for a `seen` change at all.
 *     Reported rather than folded into `ok: true` so that "the server has it"
 *     is never claimed on behalf of a call that never spoke to a server.
 *   - `no-credential` — nothing to authenticate with, so the attempt was never
 *     made. Not transient; retrying changes nothing until the account has a
 *     password or an OAuth grant again.
 *   - `failed` — the desktop's single bucket for "tried, did not work".
 *   - everything else — Android's classifier, shared with sending.
 */
export type SeenFlagReason =
  | 'not-requested'
  | 'no-credential'
  | 'failed'
  | 'auth'
  | 'handshake'
  | 'timeout'
  | 'tls'
  | 'network'
  | 'recipient'
  | 'quota'
  | 'attachment'
  | 'config'
  | 'unknown'

export interface SeenFlagResult {
  ok: boolean
  /**
   * Whether this call had anything to push at all. A tag-only patch never
   * reaches a server, so its `ok: true` means "nothing was owed", not "the
   * mailbox agrees" — a distinction the pending-flag queue needs and a bare
   * boolean cannot carry. Optional: the desktop path answers the same question
   * with `reason: 'not-requested'`.
   */
  pushed?: boolean
  reason?: SeenFlagReason
}

/**
 * Whether a failed `\Seen` push is worth trying again later.
 *
 * `no-credential` and `not-requested` are terminal — one needs the user to fix
 * the account, the other never asked for anything. Everything else is a server
 * or a network having a bad moment, which is exactly what the queue is for.
 * Keeping a terminal entry queued would retry it on every single sync, forever.
 */
export function isRetryableSeenFailure(reason: SeenFlagReason | undefined): boolean {
  return reason !== 'no-credential' && reason !== 'not-requested'
}

/**
 * The hard ceiling on how many of a folder's most recent messages a sync will
 * ever list, per account, per sync — not the everyday number.
 *
 * There is still no "load older" page, but the everyday number used to be a
 * flat 50 regardless of mailbox size, which is what made "accept all my
 * mail" a real, reachable complaint on an inbox that had only 52 messages in
 * it. `runSync` now lists everything the folder has, up to *this* ceiling —
 * high enough that only a genuinely huge mailbox notices it, existing purely
 * so one sync cannot try to page in tens of thousands of headers and take
 * minutes to finish. See `InboxFolder.totalCount`, which is where the gap
 * between "on the server" and "in this list" becomes visible if the ceiling
 * is ever actually hit.
 */
export const INBOX_LIST_FETCH_CEILING = 2000

/**
 * How many of the *listed* messages a sync eagerly downloads the body for,
 * counting the background pass (`PREFETCH_TAIL_LIMIT` in `electron/imap.ts`).
 *
 * Deliberately not the same number as `INBOX_LIST_FETCH_CEILING` any more:
 * every listed message still opens instantly on demand (see `BODY_PREFETCH_LIMIT`'s
 * doc comment in that file), so raising how many headers a sync lists does not
 * have to mean eagerly downloading thousands of bodies nobody has opened yet.
 */
export const INBOX_LIST_FETCH_LIMIT = 50

export interface InboxFolder {
  id: string
  accountId: string
  path: string
  displayName: string
  /**
   * IMAP's UIDVALIDITY for this folder. If it changes between syncs, every
   * cached UID for the folder is stale and must be re-fetched from scratch —
   * getting this wrong silently mismatches a cached body to the wrong message.
   */
  uidValidity: number
  unreadCount: number
  /**
   * The folder's true size on the server (IMAP `EXISTS`), not how many of its
   * messages made it into `InboxAccountState.messages` — that list is capped
   * at `INBOX_LIST_FETCH_CEILING`, high enough that the two disagreeing is
   * now the rare case rather than the every-mailbox-over-50 case it used to be.
   */
  totalCount: number
}

/**
 * What a received message is allowed to do about the images it points at.
 *
 * `always` is the default (see `DEFAULT_IMAGE_POLICY`), and it does *not* mean
 * the body iframe reaches the network — it never does. The sanitizer still
 * replaces every remote `<img
 * src>` with a blank pixel and hands the URLs back separately, and the CSP
 * still forbids the frame from loading anything but `data:`; "always" only
 * decides whether the reader kicks off the main-process fetch by itself
 * instead of waiting for a click. The SSRF/private-address shield in
 * `electron/remoteImage.ts` is on the same path either way.
 *
 * `never` keeps the blank pixels and the "load images" button.
 * `allowlist` loads automatically only for senders in `imageAllowlist`.
 */
export type RemoteImagePolicy = 'never' | 'always' | 'allowlist'

/**
 * What the app defaults to before the user has expressed a preference.
 *
 * `'always'` — 收件箱要求默认显示图片内容, asked for after the 'never' default
 * shipped, and it is a decision rather than a correction, so here is the trade
 * written down where the constant is.
 *
 * What it costs: fetching a remote image is a network request to a host the
 * sender chose, at the moment the message is opened, from the reader's own
 * address — which is exactly why marketing mail embeds one. Loading it
 * automatically answers three questions nobody asked to answer: that this
 * address is live, when it was read, and what IP read it. Thunderbird and Apple
 * Mail block by default for that reason, and under 'never' the "load images"
 * button is a decision rather than a formality.
 *
 * What it does *not* cost, and what makes the trade smaller than it sounds:
 *
 *   · The body frame still never reaches the network. The sanitizer replaces
 *     every remote `<img src>` with a blank pixel and hands the URLs back
 *     separately, and the CSP still forbids the frame from loading anything but
 *     `data:`. This constant only decides whether the reader starts the
 *     main-process fetch by itself instead of waiting for a click.
 *   · `electron/remoteImage.ts`'s SSRF and private-address shield is on that
 *     path either way, so 'always' cannot be used to reach anything on the
 *     local network.
 *   · Images that travel *inside* the message — `cid:` parts, already on disk
 *     when the message arrived — cost no request and leak nothing, and have
 *     always rendered whatever this is set to.
 *
 * The control is still in Settings and still offers all three values, so this
 * is the starting point rather than the only point: anyone who wants the
 * blocking behaviour has it one row away, and `imagePolicyChosen` means their
 * choice, once made, outranks whatever this constant later becomes.
 */
export const DEFAULT_IMAGE_POLICY: RemoteImagePolicy = 'always'

/**
 * The policy actually in force.
 *
 * Until `imagePolicyChosen` records that the user has touched the control, a
 * stored value is scaffolding rather than an answer — `showRemoteImages`
 * shipped for two releases declared, defaulted, and read by nothing — so the
 * default wins. After that the stored value is a decision and is honoured.
 */
export function effectiveImagePolicy(
  stored: RemoteImagePolicy | undefined,
  chosen: boolean | undefined,
): RemoteImagePolicy {
  if (!chosen) return DEFAULT_IMAGE_POLICY
  return stored ?? DEFAULT_IMAGE_POLICY
}

/**
 * Same shape as `effectiveImagePolicy`, for `composeAdvisoriesEnabled`.
 *
 * Until `composeAdvisoriesChosen` records that the user has touched the
 * Settings toggle, `false` wins regardless of what `stored` holds — which is
 * what makes the strip actually disappear for someone who already ran 0.3.11
 * (and so already has `composeAdvisoriesEnabled: true` on disk) rather than
 * only for a install with no saved value at all.
 */
export function effectiveComposeAdvisories(
  stored: boolean | undefined,
  chosen: boolean | undefined,
): boolean {
  if (!chosen) return false
  return stored !== false
}

/**
 * The domain an address belongs to, lowercased — `"Bank <no-reply@Bank.com>"`
 * becomes `"bank.com"`. Empty string when the header does not contain one,
 * which callers must treat as "not allowlistable" rather than as a wildcard.
 */
export function senderDomain(from: string): string {
  const angled = /<([^>]*)>/.exec(from)
  const address = (angled ? angled[1] : from).trim()
  const at = address.lastIndexOf('@')
  if (at < 0) return ''
  return address.slice(at + 1).trim().toLowerCase().replace(/[>\s]+$/, '')
}

/**
 * Whether this message's images should load without being asked for.
 *
 * The allowlist matches the sender's domain and its subdomains, so adding
 * `example.com` also covers `mail.example.com` — the alternative is a list
 * that grows one entry per sending host and still misses the next one.
 */
export function shouldAutoLoadImages(
  policy: RemoteImagePolicy,
  from: string,
  allowlist: string[] | undefined,
): boolean {
  if (policy === 'always') return true
  if (policy !== 'allowlist') return false
  const domain = senderDomain(from)
  if (!domain) return false
  return (allowlist ?? []).some((entry) => {
    const allowed = entry.trim().toLowerCase()
    return allowed.length > 0 && (domain === allowed || domain.endsWith(`.${allowed}`))
  })
}

export interface InboxAccountState {
  accountId: string
  enabled: boolean
  imapHost: string
  imapPort: number
  imapSecurity: TransportSecurity
  imapUsername: string
  imapAllowInvalidCert: boolean
  folders: InboxFolder[]
  /** Lightweight rows only — bodies/attachments live in the on-disk cache, not here. */
  messages: InboxMessage[]
  lastSyncAt?: number
  lastSyncError?: string
  showRemoteImages: RemoteImagePolicy
  imageAllowlist: string[]
  /**
   * Messages removed from this app but still on the server.
   *
   * Without this list "delete" was cosmetic: the row vanished, and the next
   * automatic sync — five minutes later by default — fetched the same message
   * back off the server and put it straight back. Nothing recorded that it had
   * been removed, so nothing could filter it out.
   *
   * The whole row is kept, not just the uid, so restoring is instant and works
   * even for a message that has since fallen outside the window a sync looks
   * at. That is also what makes this list the recycle bin rather than a
   * separate structure holding the same thing twice.
   */
  removed?: RemovedMessage[]
  /**
   * Messages set aside without being removed — `"<folderPath> <uid>"` keys,
   * the same identity `removalKey` builds for the recycle bin. A key rather
   * than a copy: the message stays in `messages` (and on the server) and every
   * sync merges it exactly as before; the inbox merely declines to show it.
   * Capped in the reducer at 5000 so archiving for years cannot grow the
   * state file without bound.
   */
  archivedKeys?: string[]
}

export interface RemovedMessage {
  message: InboxMessage
  /** When it was removed, for the retention sweep. */
  at: number
}

/** How long a removed message stays restorable. */
export const REMOVED_RETENTION_MS = 7 * 86_400_000
/**
 * Hard ceiling on the recycle bin, applied before the age sweep.
 *
 * "Delete all" on a busy mailbox is one gesture that produces hundreds of
 * entries, and this list lives in `state.json` — the same file the log cap
 * exists to keep small.
 */
export const REMOVED_CAP = 500

export function defaultInboxAccountState(accountId: string): InboxAccountState {
  return {
    accountId,
    enabled: false,
    imapHost: '',
    imapPort: 993,
    imapSecurity: 'ssl',
    imapUsername: '',
    imapAllowInvalidCert: false,
    folders: [],
    messages: [],
    // Shown, not blocked. Blocking by default protected against a read receipt
    // the sender gets for free, but it did it by making every HTML message
    // arrive visibly broken — and the fetch goes through the main process's
    // vetted path either way, so the iframe still never touches the network.
    showRemoteImages: 'always',
    imageAllowlist: [],
  }
}

/**
 * A verification code or sign-in link, kept in its own list rather than being
 * recomputed from the mailbox cache every time the screen opens.
 *
 * Two reasons it is stored and not derived. A code is wanted *now* — reading
 * bodies back out of the cache to re-extract it puts an IMAP round trip
 * between the user and the six digits they are waiting for. And the mail it
 * came from is routinely deleted the moment the code has been used, which is
 * exactly when someone discovers they needed it a second time.
 */
export interface CodeHit {
  id: string
  kind: 'code' | 'link'
  value: string
  confidence: 'high' | 'medium' | 'low'
  /** Which part of the message produced it — a wrong answer has to be explainable. */
  source: 'subject' | 'body' | 'link'
  accountId: string
  messageId: string
  /** Sender, as it appeared on the message. */
  from: string
  subject: string
  /** When the message was sent (epoch ms). */
  date: number
  /** When this app first saw it (epoch ms). */
  foundAt: number
  /** Set the first time it was copied, so "already used" can be shown. */
  copiedAt?: number
  /**
   * Set the first time the card was opened, whether or not the copy succeeded.
   *
   * Separate from `copiedAt` on purpose: a code can be read off the screen and
   * typed by hand into a phone, and that still means the user is done with it.
   * Tying "dealt with" to a successful clipboard write would leave those cards
   * looking unhandled forever.
   */
  readAt?: number

  // --- explainability and purpose (added after the "98052" misread) ---------
  /*
   * Everything below is optional, so a `state.json` written by an older build
   * loads unchanged and simply shows the plainer card it always showed. The
   * cards are not re-extracted on upgrade: the mail they came from is routinely
   * deleted the moment the code is used, and a screen that blanked out its
   * history to gain an explanation nobody asked for would be a bad trade.
   */
  /** Why this value was picked, and what lost — see `core/codeExtract`. */
  reasons?: ExtractReason[]
  /** Runners-up and struck-out numbers, so a wrong pick is one press from right. */
  alternatives?: CodeAlternative[]
  /** Links only: what the link is for, where it lands, what to be careful of. */
  link?: LinkFacts
  /** When the mail said the code or link stops working (epoch ms). */
  expiresAt?: number
  /** The mail said it can only be used once. */
  oneTime?: boolean
}

/**
 * Mirrors `codeExtract.ExtractReason`; declared here so state stays self-describing.
 *
 * `code` is the union rather than `string`, and that is load-bearing: the panel
 * renders each one through `t(\`codes.reason.${code}\`)`, so a reason with no
 * translation is a compile error instead of a raw key on screen in one of six
 * languages nobody on this project reads.
 */
export interface ExtractReason {
  code: ReasonCode
  detail?: string
}

export interface CodeAlternative {
  value: string
  reasons: ExtractReason[]
  /** False for numbers struck out before scoring — shown as excluded, not as options. */
  eligible: boolean
}

/** The part of a link analysis worth keeping after the mail body is gone. */
export interface LinkFacts {
  purpose: LinkPurpose
  purposeConfidence: 'high' | 'medium' | 'low'
  host: string
  domain: string
  risks: LinkRisk[]
  /** The text written on the link in the mail, when there was any. */
  anchorText?: string
}

/**
 * An address the user has actually sent to, with how often and how recently.
 *
 * The contact book answers "who do I know"; this answers "who do I write to",
 * and they are not the same list. Kept separate from `Contact` so that using
 * an address once never silently adds a permanent contact record.
 */
export interface RecentRecipient {
  address: string
  /** Display name, when one was known at the time. */
  name?: string
  count: number
  lastUsedAt: number
}

export interface AppState {
  accounts: MailAccount[]
  jobs: ScheduledJob[]
  contacts: Contact[]
  templates: Template[]
  logs: LogEntry[]
  settings: Settings
  draft: MessageDraft
  inboxAccounts: InboxAccountState[]
  /** Recent versions of the compose draft, newest first. See `core/snapshots`. */
  draftSnapshots: DraftSnapshot[]
  /** Sends waiting for the network to come back. See `core/outbox`. */
  outbox: OutboxItem[]
  /** Verification codes and sign-in links, newest first. */
  codeHits: CodeHit[]
  /** Addresses sent to before, for the compose screen's quick picks. */
  recentRecipients: RecentRecipient[]
  /** Devices paired with `mode: 'ongoing'`. See `core/pairedDevices.ts`. Empty for a 'once' pairing, which keeps no record. */
  pairedDevices: PairedDevice[]
  /** Losing records from an automatic newer-wins sync resolution, kept for one-click "keep mine instead". See `core/syncConflict.ts`. */
  syncConflicts: ConflictSnapshot[]
  /**
   * One entry per `ScheduledJob` deleted on this device, kept so device sync
   * can tell a peer "this was cancelled" instead of the peer's copy simply
   * sitting there forever — see `core/syncLoop.ts`'s module doc on why an
   * ordinary additive merge cannot express a delete. Pruned by age, not by
   * confirmation that every peer has caught up: see `JOB_TOMBSTONE_MAX_AGE_MS`.
   */
  deletedJobs: JobTombstone[]
  /**
   * What the new-mail notification path decided, per sync, for the last day.
   *
   * Counts only — see `core/ops/notifyLedger.ts`, which owns the shape, the
   * pruning and the arithmetic. It is here rather than in a module-level ref
   * because the question it answers ("why did nothing ring last night?")
   * outlives the process that could have answered it.
   *
   * Optional: an install written before this existed has none, and an empty
   * ledger reads as "nothing has synced yet", which is the truth in both cases.
   */
  notifyLedger?: NotifyLedgerEntry[]
  schemaVersion: number
}

/** A `ScheduledJob` id that no longer exists, and when it stopped — see `AppState.deletedJobs`. */
export interface JobTombstone {
  id: string
  deletedAt: number
}

/**
 * Bumped for documentation only — every field added since v1 is optional or
 * has a default folded in at hydration time (`{ ...DEFAULT, ...stored }` in
 * `AppState.tsx`), so old `state.json` files load unchanged with no migrate
 * step required.
 */
export const SCHEMA_VERSION = 2

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

export function newId(prefix = ''): string {
  const rnd =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('')
  return prefix ? `${prefix}_${rnd}` : rnd
}
