import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { human, pace, parse, pollUsage, type RefreshResult } from "./usage.ts"

const H = 3.6e6
const now = 1_700_000_000_000

test("parse unwraps the usage envelope", () => {
  const go = {
    rolling: { percent: 4.5, limited: false, resetsAt: 1 },
    weekly: { percent: 42, limited: false, resetsAt: 2 },
    monthly: { percent: 21, limited: false, resetsAt: 3 },
  }
  const windows = { windows: [go.rolling, go.weekly, go.monthly] }
  assert.deepEqual(parse({ location: {}, data: { go } }), windows)
  // older clients return the payload without the envelope
  assert.deepEqual(parse({ go }), windows)
})

test("parse distinguishes a signed-out location from a bad payload", () => {
  // 200 with data:null is what an API-key-only credential produces
  assert.equal(parse({ location: {}, data: null }), "out")
  assert.equal(parse({ go: null }), "err")
  assert.equal(parse({ data: {} }), "err")
  assert.equal(parse({ data: { go: {} } }), "err")
  assert.equal(parse(null), "err")
})

test("parse keeps unknown windows distinct from real zero usage", () => {
  assert.deepEqual(parse({ data: { go: { rolling: { percent: 0 }, monthly: { percent: "20" } } } }), {
    windows: [{ percent: 0 }, {}, {}],
  })
  assert.deepEqual(parse({ go: { weekly: { limited: true, resetsAt: 123 } } }), {
    windows: [{}, { resetsAt: 123, limited: true }, {}],
  })
  assert.equal(parse({ go: { rolling: { percent: Number.NaN }, weekly: { percent: 102 } } }), "err")
  assert.equal(parse({ data: undefined }), "err")
  assert.equal(parse("invalid"), "err")
})

test("polling times out every refresh and ignores late or disposed responses", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  const calls: { signal: AbortSignal; resolve: (value: unknown) => void }[] = []
  const updates: RefreshResult[] = []
  const flush = () => new Promise<void>(resolve => setImmediate(resolve))
  const dispose = pollUsage(signal => new Promise(resolve => calls.push({ signal, resolve })),
    result => updates.push(result), { intervalMs: 60, timeoutMs: 10 })

  try {
    await flush()
    assert.equal(calls.length, 1)
    calls[0]!.resolve({ go: { rolling: { percent: 10 } } })
    await flush()
    assert.deepEqual(updates.map(r => r.usage), [{ windows: [{ percent: 10 }, {}, {}] }])

    ctx.mock.timers.tick(60)
    await flush()
    assert.equal(calls.length, 2)
    ctx.mock.timers.tick(10)
    await flush()
    assert.equal(calls[1]!.signal.aborted, true)
    assert.equal(updates.at(-1)?.usage, "err")

    ctx.mock.timers.tick(50)
    await flush()
    calls[2]!.resolve({ go: { rolling: { percent: 30 } } })
    await flush()
    calls[1]!.resolve({ go: { rolling: { percent: 99 } } })
    await flush()
    assert.deepEqual(updates.map(r => r.usage), [
      { windows: [{ percent: 10 }, {}, {}] }, "err", { windows: [{ percent: 30 }, {}, {}] },
    ])

    ctx.mock.timers.tick(60)
    await flush()
    dispose()
    calls[3]!.resolve({ go: { rolling: { percent: 40 } } })
    await flush()
    assert.equal(calls[3]!.signal.aborted, true)
    assert.equal(updates.length, 3)
    ctx.mock.timers.tick(120)
    await flush()
    assert.equal(calls.length, 4)
  } finally {
    dispose()
  }
})

test("human formats compact durations", () => {
  assert.equal(human(-1), "now")
  assert.equal(human(30_000), "1m")
  assert.equal(human(H), "1h")
  assert.equal(human(48 * H), "2d")
  assert.equal(human(90 * 6e4), "2h")
})

test("pace needs history", () => {
  assert.equal(pace([], now, now), "")
  assert.equal(pace([{ t: now, p: 50 }], now + H, now), "")
  // under 10 minutes of samples is too noisy to project
  assert.equal(pace([{ t: now - 5 * 6e4, p: 10 }, { t: now, p: 20 }], now + H, now), "")
})

test("pace stays silent when the window lasts until reset", () => {
  const s = [{ t: now - 2 * H, p: 10 }, { t: now, p: 12 }] // 1%/h, 88 left -> 88h
  assert.equal(pace(s, now + 5 * H, now), "")
})

test("pace warns when exhaustion precedes reset", () => {
  const s = [{ t: now - 10 * H, p: 40 }, { t: now, p: 70 }] // 3%/h -> 10h left
  assert.equal(pace(s, now + 48 * H, now), " ⚠10h/2d")
})

test("pace ignores flat or falling usage", () => {
  assert.equal(pace([{ t: now - 2 * H, p: 50 }, { t: now, p: 50 }], now + H, now), "")
})

test("pace restarts the slope after a reset drop", () => {
  const s = [
    { t: now - 4 * H, p: 80 }, // previous cycle
    { t: now - 2 * H, p: 5 },  // reset
    { t: now - H, p: 25 },
    { t: now, p: 45 },         // 20%/h -> 2.75h left, reset in 3h
  ]
  assert.equal(pace(s, now + 3 * H, now), " ⚠3h/3h")
})

test("pace stays silent without a known reset time", () => {
  const s = [{ t: now - 10 * H, p: 40 }, { t: now, p: 70 }]
  assert.equal(pace(s, undefined, now), "")
})

// Regression guard: JSX here would be compiled by Bun's default react runtime
// for npm installs (OpenCode's solid transform skips node_modules).
test("tui.tsx contains no JSX and no react import", () => {
  const src = readFileSync(new URL("./tui.tsx", import.meta.url), "utf8")
  assert.doesNotMatch(src, /<(text|box|span)[\s>]/)
  assert.doesNotMatch(src, /from\s+["']react["']/)
  assert.match(src, /@opentui\/solid\/jsx-runtime/)
})
