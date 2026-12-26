/** Expiry on the wire is a Unix timestamp; only an explicit numeric zero opts out. */
export function localApiExpiry(hours: number, now: number): number {
  if (!Number.isFinite(hours) || hours < 0) throw new Error('LOCAL_API_INVALID_HOURS')
  if (hours === 0) return 0
  const ms = hours * 3_600_000
  const deadline = now + Math.round(ms)
  if (ms < 1 || !Number.isSafeInteger(deadline) || deadline > 8_640_000_000_000_000) {
    throw new Error('LOCAL_API_INVALID_HOURS')
  }
  return deadline
}

/** Do not let empty strings, floating-point underflow or invalid input mean unlimited. */
export function parseLocalApiHours(text: string): number | undefined {
  const raw = text.trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return undefined
  const hours = Number(raw)
  if (hours === 0 && /[1-9]/.test(raw.split(/[eE]/)[0]!)) return undefined
  try { localApiExpiry(hours, Date.now()); return hours } catch { return undefined }
}
