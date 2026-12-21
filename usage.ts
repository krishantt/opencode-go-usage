export type Window = { percent?: number, resetsAt?: number, limited?: boolean }

// Burn-rate history: one sample per poll with all three windows; 6h cap.
export type Sample = { t: number, p: (number | undefined)[] }

// "out" = signed in nowhere, "err" = fetch or payload problem; both look the
// same to the endpoint (200) but mean different things to the user.
export type Mode = "loading" | "ok" | "out" | "err"

// Envelope: { location, data: { go } }, data null when the location is not
// signed in to a Console workspace. Older clients return the payload bare.
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function parse(res: unknown): { windows: Window[] } | "out" | "err" {
  const envelope = record(res)
  if (!envelope) return "err"
  const data = "data" in envelope ? envelope.data : res
  if (data === null) return "out"
  const go = record(record(data)?.go)
  if (!go) return "err"
  const windows = ["rolling", "weekly", "monthly"].map((key): Window => {
    const raw = record(go[key])
    if (!raw) return {}
    const w: Window = {}
    if (typeof raw.percent === "number" && Number.isFinite(raw.percent) && raw.percent >= 0 && raw.percent <= 100)
      w.percent = raw.percent
    if (typeof raw.resetsAt === "number" && Number.isFinite(raw.resetsAt) && raw.resetsAt > 0)
      w.resetsAt = raw.resetsAt
    if (typeof raw.limited === "boolean") w.limited = raw.limited
    return w
  })
  return windows.some(w => w.percent !== undefined || w.limited === true) ? { windows } : "err"
}

type UsageResult = ReturnType<typeof parse>
export type RefreshResult = { usage: UsageResult; error?: unknown }

// A timed-out request may still settle if the client ignores cancellation.
// Only the winning result is delivered to the view.
export function pollUsage(
  read: (signal: AbortSignal) => Promise<unknown>,
  report: (result: RefreshResult) => void,
  { intervalMs = 60_000, timeoutMs = 10_000 } = {},
): () => void {
  let stopped = false
  let active: AbortController | undefined
  const refresh = async () => {
    if (stopped || active) return
    const controller = new AbortController()
    active = controller
    const { signal } = controller
    const deadline = setTimeout(() => controller.abort(new Error("Usage refresh timed out")), timeoutMs)
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
    let result: RefreshResult
    try {
      const response = await Promise.race([Promise.resolve().then(() => read(signal)), cancelled])
      result = { usage: parse(response) }
    } catch (error) {
      result = { usage: "err", error }
    } finally {
      clearTimeout(deadline)
      active = undefined
    }
    if (!stopped) report(result)
  }

  void refresh()
  const timer = setInterval(() => { void refresh() }, intervalMs)
  return () => {
    stopped = true
    clearInterval(timer)
    active?.abort()
  }
}

// Humanize milliseconds to a compact duration like 4h or 2d.
export function human(ms: number): string {
  if (ms < 0) return "now"
  const h = ms / 3.6e6
  if (h >= 48) return `${Math.round(h / 24)}d`
  if (h >= 1) return `${Math.round(h)}h`
  return `${Math.max(1, Math.round(ms / 6e4))}m`
}

// "⚠eta/reset" when the window's own burn slope hits 100% before its reset,
// "" otherwise. Resets appear as drops, so analysis starts after the last one.
export function pace(samples: { t: number, p: number }[], resetsAt: number | undefined, now: number): string {
  if (samples.length < 2) return ""
  let start = 0
  for (let i = 1; i < samples.length; i++)
    if (samples[i]!.p < samples[i - 1]!.p) start = i
  const run = samples.slice(start)
  const first = run[0]!
  const last = run[run.length - 1]!
  const mins = (last.t - first.t) / 6e4
  if (mins < 10) return ""
  const perMin = (last.p - first.p) / mins
  if (perMin <= 0) return ""
  const etaMin = (100 - last.p) / perMin
  const remainMin = ((resetsAt ?? 0) - now) / 6e4
  if (etaMin <= 0 || etaMin >= remainMin) return ""
  return ` ⚠${human(etaMin * 6e4)}/${human(remainMin * 6e4)}`
}
