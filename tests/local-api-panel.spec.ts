// @vitest-environment jsdom
import { act, createElement } from 'react'
import { fireEvent } from '@testing-library/react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalApiPanel, type LocalApiCall, type LocalApiStatus } from '../src/client/LocalApiPanel.tsx'
import { en, zh, type VaultLocaleKey } from '../src/client/locales.ts'

const stopped = { running: false, url: 'http://127.0.0.1:17831' }
const running = () => ({ ...stopped, running: true, expiresAt: Date.now() + 3_600_000 })
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function render(localApi: LocalApiCall, { locked = false, busy = false, locale = zh } = {}) {
  const t = (key: string) => locale[key as VaultLocaleKey]
  await act(async () => { root.render(createElement(LocalApiPanel, { t, localApi, locked, busy })) })
}

const button = () => host.querySelector('button')!
const click = () => act(async () => { button().click() })

describe('local HTTP API settings', () => {
  it.each(['0', '0.5', '72', '12345'])('starts with %s hours and displays the correct status', async value => {
    const hours = Number(value)
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce(stopped)
      .mockResolvedValueOnce({ ...running(), expiresAt: hours ? Date.now() + hours * 3600000 : 0 })
    await render(api)
    const input = host.querySelector('input')!
    expect(input.value).toBe('1')
    await act(async () => { fireEvent.change(input, { target: { value } }) })
    await click()
    expect(api.mock.calls).toEqual([['status'], ['start', hours]])
    if (hours === 0) {
      expect(host.textContent).toContain(zh.localApiUnlimited)
      expect(host.querySelector('time')).toBeNull()
    } else expect(host.querySelector('time')).not.toBeNull()
  })

  it.each(['', '-1', '1e-10', '1e40'])('does not submit invalid hours %s', async value => {
    const api = vi.fn<LocalApiCall>().mockResolvedValue(stopped)
    await render(api)
    await act(async () => { fireEvent.change(host.querySelector('input')!, { target: { value } }) })
    expect(button().disabled).toBe(true)
    expect(host.querySelector('[role=alert]')?.textContent).toContain(zh.localApiHoursInvalid)
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('only checks status on mount, starts on request, then stops even while the vault UI is busy', async () => {
    const active = { ...running(), token: 'not-for-rendering' }
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce(stopped).mockResolvedValueOnce(active).mockResolvedValueOnce(stopped)
    await render(api, { busy: true })
    expect(api.mock.calls).toEqual([['status']])
    expect(host.textContent).toContain(zh.localApiHint)
    expect(host.querySelector('code')?.textContent).toBe(stopped.url)
    expect(button().textContent).toBe(zh.localApiStart)
    expect(button().disabled).toBe(true)
    await render(api)
    await click()
    expect(host.querySelector('[role=status]')?.textContent).toContain(zh.localApiOn)
    expect(host.querySelector('time')?.dateTime).toBe(new Date(active.expiresAt).toISOString())
    expect(host.innerHTML).not.toContain(active.token)
    await render(api, { busy: true })
    expect(button().textContent).toBe(zh.localApiStop)
    await click()
    expect(host.textContent).toContain(zh.localApiOff)
    expect(host.querySelector('time')).toBeNull()
    expect(api.mock.calls).toEqual([['status'], ['start', 1], ['stop']])
  })

  it('invalidates pending replies on lock, then checks again on unlock without starting', async () => {
    let finish!: (value: LocalApiStatus) => void
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce(stopped)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(stopped)
    await render(api)
    await click()
    expect(button().disabled).toBe(true)
    await render(api, { locked: true })
    await act(async () => { finish(running()) })
    expect(host.textContent).toContain(zh.localApiLocked)
    expect(host.querySelector('button, time')).toBeNull()
    await render(api)
    expect(button().textContent).toBe(zh.localApiStart)
    expect(api.mock.calls).toEqual([['status'], ['start', 1], ['status']])
  })

  it('rechecks at expiry instead of renewing the session', async () => {
    vi.useFakeTimers()
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce({ ...running(), expiresAt: Date.now() + 1_000 }).mockResolvedValueOnce(stopped)
    await render(api)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200) })
    expect(api.mock.calls).toEqual([['status'], ['status']])
    expect(button().textContent).toBe(zh.localApiStart)
  })

  it('rechecks a running service after 15 seconds, then stops polling once off', async () => {
    vi.useFakeTimers()
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce(running()).mockResolvedValueOnce(stopped)
    await render(api)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(button().textContent).toBe(zh.localApiStart)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(api.mock.calls).toEqual([['status'], ['status']])
  })

  it('skips checks while hidden and refreshes when visible again', async () => {
    vi.useFakeTimers()
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce(running()).mockResolvedValueOnce(stopped)
    await render(api)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(api.mock.calls).toEqual([['status']])
      hidden.mockReturnValue(false)
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(button().textContent).toBe(zh.localApiStart)
      expect(api.mock.calls).toEqual([['status'], ['status']])
    } finally { hidden.mockRestore() }
  })

  it('allows an immediate stop during a background check and ignores its stale reply', async () => {
    vi.useFakeTimers()
    let finish!: (value: LocalApiStatus) => void
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce(running())
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(stopped)
    await render(api)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    await click()
    await act(async () => { finish(running()) })
    expect(button().textContent).toBe(zh.localApiStart)
    expect(api.mock.calls).toEqual([['status'], ['status'], ['stop']])
  })

  it.each([
    ['vault.localApi failed: RPC_ERROR: LOCAL_API_PORT_IN_USE', en.localApiPortBusy],
    ['LOCAL_API_LOCKED', en.localApiLocked],
    ['unknown failure with sensitive details', en.localApiFailed],
  ])('renders a safe message for %s and retries only status', async (message, label) => {
    const api = vi.fn<LocalApiCall>().mockResolvedValueOnce(stopped)
      .mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce(stopped)
    await render(api, { locale: en })
    await click()
    expect(host.querySelector('[role=alert]')?.textContent).toBe(label)
    expect(host.innerHTML).not.toContain(message)
    expect(button().textContent).toBe(en.localApiRefresh)
    await click()
    expect(api.mock.calls).toEqual([['status'], ['start', 1], ['status']])
    expect(host.querySelector('[role=alert]')).toBeNull()
  })

  it('never renders unexpected URL data or allows a start without a known status', async () => {
    const api = vi.fn<LocalApiCall>().mockResolvedValue({ ...stopped, url: `${stopped.url}/?token=not-for-rendering` })
    await render(api)
    expect(host.innerHTML).not.toContain('not-for-rendering')
    expect(button().textContent).toBe(zh.localApiRefresh)
    expect(host.querySelector('[role=alert]')?.textContent).toBe(zh.localApiFailed)
  })
})
