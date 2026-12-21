// Runtime-parity check: loads the plugin the way OpenCode does (Bun, from a
// node_modules path) and runs setup() against stubs. Catches load/transform
// regressions that only appear in npm installs, such as the react JSX crash.
import { cp, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { testRender } from "@opentui/solid"
import { jsx } from "@opentui/solid/jsx-runtime"
import { createStore, produce } from "solid-js/store"
import type { Mode, Sample, Window } from "../usage.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const pkg = join(root, "node_modules", ".load-check", "@krishantt", "opencode-go-usage")
const files = ["package.json", "index.ts", "tui.tsx", "usage.ts"]

await mkdir(pkg, { recursive: true })
for (const f of files) await cp(join(root, f), join(pkg, f))

try {
  const mod = await import(pathToFileURL(join(pkg, "tui.tsx")).href)
  const plugin = mod.default?.setup ? mod.default : mod.default?.plugin
  if (typeof plugin?.setup !== "function") throw new Error("tui.tsx did not export a plugin with setup()")

  const now = Date.now()
  const [state, setState] = createStore({ windows: [] as Window[], mode: "loading" as Mode, samples: [] as Sample[], lastUpdatedAt: undefined as number | undefined, dbg: false })
  const renders = new Map<string, () => ReturnType<typeof jsx>>()
  const usage = Promise.withResolvers<unknown>()
  const ctx = {
    storage: {
      memory: (_name: string, { initial }: { initial: typeof state }) => {
        setState(initial)
        return [state, (fn: (d: typeof state) => void) => setState(produce(fn))]
      },
    },
    client: { experimental: { usage: { limits: (input?: unknown, options?: { signal: AbortSignal }) => {
      if (input !== undefined || !(options?.signal instanceof AbortSignal))
        throw new Error("expected a cancellation signal in request options")
      return usage.promise
    } } } },
    ui: {
      slot: ({ append, render }: { append: string; render: () => ReturnType<typeof jsx> }) => {
        renders.set(append, render)
        return () => { renders.delete(append) }
      },
      toast: { show() {} },
    },
    keymap: { layer() {} },
    theme: { text: { base: "white", muted: "gray", action: { primary: { base: "blue" }, destructive: { base: "red" } } } },
  }

  const dispose = plugin.setup(ctx)
  try {
    const sidebar = renders.get("sidebar.content")
    const footer = renders.get("prompt.footer.status")
    if (!sidebar || !footer || !renders.has("home.footer.status") || renders.size !== 3)
      throw new Error("expected sidebar and both footer slots")

    const mounted = await testRender(() => jsx("box", { flexDirection: "column", children: [sidebar(), footer()] }), { width: 42, height: 16 })
    try {
      await mounted.renderOnce()
      const loading = mounted.captureCharFrame()
      if (!loading.includes("Loading...") || !loading.includes("GO ⋯")) throw new Error("expected sidebar and footer loading states")

      usage.resolve({
        data: {
          go: {
            rolling: { percent: 4, limited: false, resetsAt: now + 5 * 3.6e6 },
            weekly: { percent: 42, limited: false, resetsAt: now + 48 * 3.6e6 },
            monthly: { percent: 21, limited: false, resetsAt: now + 18 * 864e5 },
          },
        },
      })
      await new Promise<void>(resolve => setImmediate(resolve))
      await mounted.renderOnce()
      const frame = mounted.captureCharFrame()
      for (const [label, percent] of [["rolling", "4%"], ["weekly", "42%"], ["monthly", "21%"]] as const) {
        if (!frame.split("\n").some(line => line.includes(label) && line.includes(percent)))
          throw new Error(`mounted sidebar missing ${label} ${percent}:\n${frame}`)
      }
      if (frame.includes("Loading...")) throw new Error("sidebar still loading after usage arrived")
      if (!frame.includes("Updated at")) throw new Error("sidebar missing last successful refresh time")
      if (!frame.includes("GO r4% · w42% · m21%")) throw new Error(`mounted footer did not update:\n${frame}`)

      setState(produce(d => { delete d.windows[1]!.percent }))
      await mounted.renderOnce()
      const partial = mounted.captureCharFrame()
      if (!partial.includes("weekly —") || !partial.includes("w—") || partial.includes("weekly ["))
        throw new Error(`missing quota must not render as zero:\n${partial}`)

      setState("mode", "err")
      await mounted.renderOnce()
      const stale = mounted.captureCharFrame()
      if (!stale.includes("stale: last refresh failed") || !stale.includes("Updated at") || !stale.includes("GO ?"))
        throw new Error(`expected stale sidebar and error footer:\n${stale}`)
    } finally {
      await mounted.dispose()
    }
  } finally {
    dispose()
  }
  if (Array.from(renders.keys()).length !== 0) throw new Error("slots were not unregistered")

  // the API-key-only shape: 200 with data:null must read as signed-out, not failed
  const disposeOut = plugin.setup({
    ...ctx,
    client: { experimental: { usage: { limits: async () => ({ location: {}, data: null }) } } },
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  if ((state.mode as string) !== "out") throw new Error(`expected mode out for data:null, got ${state.mode}`)
  disposeOut()

  console.log(`bun load check: ok (r4, w42, m21; data:null -> out)`)
} finally {
  await rm(join(root, "node_modules", ".load-check"), { recursive: true, force: true })
}
