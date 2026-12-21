import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { appendFileSync } from "node:fs"
import { human, pace, pollUsage, type Mode, type Sample, type Window } from "./usage"

// debug sink, written when the toggle flag is on
const DEBUG_LOG = `${process.env.HOME}/.cache/opencode/go-usage-debug.log`

export default Plugin.define({
  id: "go-usage",
  setup(context) {
    // windows: go rolling/weekly/monthly; mode err -> "GO ?", out -> "GO –"
    const [state, update] = context.storage.memory("go-usage", {
      initial: { windows: [] as Window[], mode: "loading" as Mode, samples: [] as Sample[], lastUpdatedAt: undefined as number | undefined, dbg: false },
    })
    const dbg = (msg: string) => {
      if (!state.dbg) return
      try { appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`) } catch {}
    }

    // feature-detect: client.experimental.usage.limits, older client.usage.limits
    type UsageClient = { limits?: (input?: undefined, options?: { signal: AbortSignal }) => Promise<unknown> }
    const client = context.client as unknown as { experimental?: { usage?: UsageClient }; usage?: UsageClient }
    const usage = typeof client?.experimental?.usage?.limits === "function"
      ? client.experimental.usage
      : client?.usage
    const stop = pollUsage(async (signal) => {
      if (typeof usage?.limits !== "function") throw new Error("Usage client method missing")
      const response = await usage.limits(undefined, { signal })
      if (state.dbg && !signal.aborted) dbg(`raw: ${JSON.stringify(response)?.slice(0, 300) ?? String(response)}`)
      return response
    }, ({ usage: result, error }) => {
      if (result === "err") dbg(`error: ${error instanceof Error ? error.stack : error ?? "unexpected usage payload"}`)
      if (result === "out") dbg("not signed in to a Console workspace")
      update((d) => {
        if (result === "err") { d.mode = "err"; return }
        if (result === "out") {
          d.mode = "out"
          d.windows = []
          d.samples = []
          d.lastUpdatedAt = undefined
          return
        }
        const now = Date.now()
        d.mode = "ok"
        d.windows = result.windows
        d.lastUpdatedAt = now
        const sample: Sample = { t: now, p: result.windows.map(w => w.percent) }
        d.samples = (d.samples ?? []).concat(sample).filter(s => s.t > now - 6 * 3.6e6).slice(-400)
      })
    })

    const windowPace = (w: Window, index: number) => {
      if (w.percent === undefined) return ""
      return pace(state.samples.flatMap(({ t, p }) => {
        const value = p[index]
        return value === undefined ? [] : [{ t, p: value }]
      }), w.resetsAt, Date.now())
    }

    // no JSX syntax: OpenCode's solid transform skips node_modules, and Bun's
    // default JSX would import react, so call the solid runtime directly.
    const footerText = () => {
      if (state.mode === "err") return "GO ?"
      if (state.mode === "out") return "GO –"
      if (state.windows.length === 0) return "GO ⋯"
      const parts = state.windows.map((w: Window, i: number) => {
        const pct = w.percent === undefined ? undefined : Math.round(w.percent)
        const mark = w.limited ? "!" : (pct ?? 0) >= 85 ? "▲" : ""
        const reset = w.limited && w.resetsAt ? `→${human(w.resetsAt - Date.now())}` : ""
        return `${mark}${["r", "w", "m"][i]}${pct === undefined ? "—" : `${pct}%`}${reset}${windowPace(w, i)}`
      })
      return `GO ${parts.join(" · ")}`
    }
    const render = () => jsx("text", {
      get fg() { return context.theme.text.muted },
      get children() { return footerText() },
    })

    // Sidebar TUI: full usage panel, keeping the compact footer indicator too.
    const muted = context.theme.text.muted
    const base = context.theme.text.base
    const primary = context.theme.text.action.primary.base
    const destructive = context.theme.text.action.destructive.base
    const bar = (pct: number, size = 20) => {
      const p = Math.max(0, Math.min(100, Math.round(pct)))
      const filled = Math.round(p * size / 100)
      return "█".repeat(filled) + "░".repeat(size - filled)
    }
    const sidebarRows = () => {
      const rows: ReturnType<typeof jsx>[] = []
      rows.push(jsx("text", { fg: base, children: "OpenCode Go Usage" }))
      const pushWindows = (stale: boolean) => {
        state.windows.forEach((w: Window, i: number) => {
          const pct = w.percent === undefined ? undefined : Math.round(w.percent)
          const label = ["rolling", "weekly", "monthly"][i] ?? `w${i}`
          const mark = w.limited ? "! " : (pct ?? 0) >= 85 ? "▲ " : ""
          const reset = w.limited
            ? w.resetsAt ? `limited · resets in ${human(w.resetsAt - Date.now())}` : "limited"
            : w.resetsAt ? `resets in ${human(w.resetsAt - Date.now())}` : ""
          const warn = windowPace(w, i)
          rows.push(jsx("text", { fg: w.limited ? destructive : primary, children: `${mark}${label} ${pct === undefined ? "—" : `[${bar(pct)}] ${pct}%`}` }))
          if (reset || warn)
            rows.push(jsx("text", { fg: muted, children: `${reset}${warn}` }))
        })
        if (state.lastUpdatedAt !== undefined) {
          const time = new Date(state.lastUpdatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
          rows.push(jsx("text", { fg: muted, children: `Updated at ${time}` }))
        }
        if (stale) rows.push(jsx("text", { fg: muted, children: "stale: last refresh failed" }))
      }
      if (state.mode === "loading")
        rows.push(jsx("text", { fg: muted, children: "Loading..." }))
      else if (state.mode === "out")
        rows.push(jsx("text", { fg: muted, children: "Not signed in to a Console workspace" }))
      else if (state.mode === "err") {
        if (state.windows.length === 0) rows.push(jsx("text", { fg: muted, children: "Usage unavailable" }))
        else pushWindows(true)
      } else pushWindows(false)
      return rows
    }
    const renderSidebar = () => jsx("box", {
      width: "100%", flexDirection: "column", gap: 0,
      // OpenCode mounts slot components once; make the children track the store.
      get children() { return sidebarRows() },
    })
    const offSidebar = context.options?.sidebar === false
      ? () => {}
      : context.ui.slot({ append: "sidebar.content", render: renderSidebar })

    const offPromptFooter = context.ui.slot({ append: "prompt.footer.status", render })
    const offHomeFooter = context.ui.slot({ append: "home.footer.status", render })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "go-usage.debug",
          title: "go-usage: toggle debug logging",
          group: "go-usage",
          palette: true,
          slash: { name: "go-usage-debug" },
          run() {
            update((d) => { d.dbg = !d.dbg })
            const on = state.dbg
            dbg(`debug toggled ${on ? "on" : "off"}`)
            context.ui.toast.show({ title: "go-usage", message: `debug ${on ? "on → " + DEBUG_LOG : "off"}`, duration: 4000 })
          },
        },
      ],
      bindings: ["go-usage.debug"],
    }))
    return () => { stop(); offSidebar(); offPromptFooter(); offHomeFooter() }
  },
})
