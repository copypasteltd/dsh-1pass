import { useCallback, useEffect, useRef, useState } from 'react'
import { parseLocalApiHours } from '../local-api-duration.ts'
import type { VaultTranslate } from './host-contracts.ts'
import type { VaultLocaleKey } from './locales.ts'
import css from './VaultSection.module.css'

export interface LocalApiStatus {
  running: boolean
  url: string
  expiresAt?: number
}

type Action = 'status' | 'start' | 'stop'
export type LocalApiCall = (action: Action, hours?: number) => Promise<LocalApiStatus>

const buttons = { status: 'localApiRefresh', start: 'localApiStart', stop: 'localApiStop' } as const
const progress = { status: 'loading', start: 'localApiStarting', stop: 'localApiStopping' } as const

interface Props {
  t: VaultTranslate
  localApi: LocalApiCall
  locked: boolean
  busy: boolean
}

// The RPC wrapper adds context to errors. Never display the envelope or its message.
function errorKey(error: unknown): VaultLocaleKey {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/\bLOCAL_API_PORT_IN_USE\b/.test(text)) return 'localApiPortBusy'
  if (/\bLOCAL_API_LOCKED\b/.test(text)) return 'localApiLocked'
  return 'localApiFailed'
}

export function LocalApiPanel({ t, localApi, locked, busy }: Props) {
  const [status, setStatus] = useState<LocalApiStatus | null>(null)
  const [pending, setPending] = useState<Action | null>('status')
  const [error, setError] = useState<VaultLocaleKey | null>(null)
  const request = useRef(0)
  const [duration, setDuration] = useState('1')
  const hours = parseLocalApiHours(duration)

  const run = useCallback(async (action: Action, selected?: number) => {
    if (action === 'start' && selected === undefined) return
    const id = ++request.current
    setPending(action)
    setError(null)
    try {
      const { running, url, expiresAt } = await (action === 'start' ? localApi(action, selected) : localApi(action))
      if (id !== request.current) return
      if (typeof running !== 'boolean' || typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)) {
        throw new Error()
      }
      setStatus(running && typeof expiresAt === 'number' ? { running, url, expiresAt } : { running, url })
    } catch (err) {
      if (id !== request.current) return
      // The service may have changed state even if the reply did not arrive.
      setStatus(null)
      setError(errorKey(err))
    } finally {
      if (id === request.current) setPending(null)
    }
  }, [localApi])

  useEffect(() => {
    setStatus(null)
    setError(null)
    setPending(null)
    if (!locked) void run('status')
    return () => { request.current++ }
  }, [locked, run])

  const expiresAt = status?.running ? status.expiresAt : undefined
  useEffect(() => {
    if (!status?.running || locked || pending) return
    // Status is side-effect free. Never poll a stopped API or wake a hidden tab.
    const id = request.current
    const refresh = () => {
      if (id === request.current && !document.hidden) void run('status')
    }
    const remaining = expiresAt === undefined ? NaN : expiresAt - Date.now()
    const delay = remaining > 0 ? Math.min(15_000, remaining + 100) : 15_000
    const timer = setTimeout(refresh, delay)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [status, expiresAt, locked, pending, run])

  const action = !status ? 'status' : status.running ? 'stop' : 'start'
  const checking = pending === 'status' && status !== null
  const label = pending && !checking ? progress[pending] : buttons[action]
  const expiry = expiresAt === undefined || expiresAt === 0 ? null : new Date(expiresAt)

  return (
    <section className={css.reportBox} aria-label={t('localApiTitle')}>
      <p className={css.reportTitle}>{t('localApiTitle')}</p>
      <p className={css.reportSub}>{t('localApiHint')}</p>
      {!locked && action === 'start' && (
        <div className={css.policyBar}>
          <label className={css.policyField}>
            <span>{t('localApiHours')}</span>
            <input type="number" min="0" step="any" inputMode="decimal" value={duration}
              style={{ width: '8em' }} disabled={busy || !!pending} aria-invalid={hours === undefined}
              onChange={event => setDuration(event.currentTarget.value)} />
          </label>
          <span className={css.reportSub}>{t('localApiHoursHint')}</span>
          {hours === undefined && <span role="alert" className={css.error}>{t('localApiHoursInvalid')}</span>}
        </div>
      )}
      <div className={css.dupGroup}>
        <div className={css.dupNames} role="status" aria-atomic="true">
          {locked ? t('localApiLocked') : status && (<>
            <strong>{t(status.running ? 'localApiOn' : 'localApiOff')}</strong>
            {' · '}<code style={{ overflowWrap: 'anywhere' }}>{status.url}</code>
            {expiresAt === 0 && <> · {t('localApiUnlimited')}</>}
            {expiry && Number.isFinite(expiry.getTime()) && (<>
              {' · '}{t('localApiExpires')}: <time dateTime={expiry.toISOString()}>{expiry.toLocaleString()}</time>
            </>)}
          </>)}
        </div>
        {!locked && (
          <button type="button" className={css.dupMerge}
            disabled={(pending !== null && !checking) || (action === 'start' && (busy || hours === undefined))}
            onClick={() => void run(action, hours)}>{t(label)}</button>
        )}
      </div>
      {!locked && error && <p role="alert" className={css.error}>{t(error)}</p>}
    </section>
  )
}
