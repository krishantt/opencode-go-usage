import { Plugin } from "@opencode/plugin/tui"
import { jsx } from "@opentui/solid/jsx-runtime"
import { appendFileSync } from "node:fs"
import { human, parse, pace, type Mode, type Sample, type Window } from "./usage"

// debug sink, written when the toggle flag is on
const DEBUG_LOG = `${process.env.HOME}/.cache/opencode/go-usage-debug.log`

export default Plugin.define({
  id: "go-usage",
  setup(context) {
    // windows: go rolling/weekly/monthly; mode err -> "GO ?", out -> "GO –"
    const [state, update] = context.storage.memory("go-usage", {
      initial: { windows: [] as Window[], mode: "loading" as Mode, samples: [] as Sample[], dbg: false },
    })
    const dbg = (msg: string) => {
      if (!state.dbg) return
      try { appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`) } catch {}
    }

    // feature-detect: client.experimental.usage.limits, older client.usage.limits
    const anyClient = context.client as any
    const call = anyClient?.experimental?.usage?.limits ?? anyClient?.usage?.limits

    const refresh = async () => {
      if (!call) { update((d) => { d.mode = "err" }); dbg("client method missing"); return }
      try {
        const res = await call()
        dbg(`raw: ${JSON.stringify(res)?.slice(0, 300) ?? String(res)}`)
        const parsed = parse(res)
        if (parsed === "err") throw new Error("unexpected usage payload")
        if (parsed === "out") {
          dbg("not signed in to a Console workspace")
          update((d) => { d.mode = "out" })
          return
        }
        update((d) => {
          d.mode = "ok"
          d.windows = parsed.windows
          // memory store predating samples (hot reload) and fetch errors both land here
          d.samples = (d.samples ?? []).concat({ t: Date.now(), p: d.windows.map((w: Window) => w.percent ?? 0) })
          const cutoff = Date.now() - 6 * 3.6e6
          d.samples = d.samples.filter((s: Sample) => s.t > cutoff).slice(-400)
        })
      }
      catch (e) {
        dbg(`error: ${e instanceof Error ? e.stack : String(e)}`)
        update((d) => {
          d.mode = "err"
        })
      }
    }
    refresh()
    // a fetch that hangs must not blank the status bar forever
    const failTimer = setTimeout(() => {
      if (state.mode === "loading") update((d) => { d.mode = "err" })
    }, 10_000)
    const timer = setInterval(refresh, 60_000)

    // no JSX syntax: OpenCode's solid transform skips node_modules, and Bun's
    // default JSX would import react, so call the solid runtime directly.
    const render = () => {
      if (state.mode === "err")
        return jsx("text", { fg: context.theme.text.muted, children: "GO ?" })
      if (state.mode === "out")
        return jsx("text", { fg: context.theme.text.muted, children: "GO –" })
      if (state.windows.length === 0)
        return jsx("text", { fg: context.theme.text.muted, children: "GO ⋯" })
      const parts = state.windows.map((w: Window, i: number) => {
        const pct = Math.round(w.percent ?? 0)
        // glyph prefix stands in for color: ! = rate-limited, ▲ = nearly spent
        const mark = w.limited ? "!" : pct >= 85 ? "▲" : ""
        const reset = w.limited ? `→${human((w.resetsAt ?? 0) - Date.now())}` : ""
        const warn = pace(state.samples.map((s: Sample) => ({ t: s.t, p: s.p[i] ?? 0 })), w.resetsAt, Date.now())
        return `${mark}${["r", "w", "m"][i]}${pct}%${reset}${warn}`
      })
      return jsx("text", { fg: context.theme.text.muted, children: `GO ${parts.join(" · ")}` })
    }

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
          const pct = Math.round(w.percent ?? 0)
          const label = ["rolling", "weekly", "monthly"][i] ?? `w${i}`
          const mark = w.limited ? "! " : pct >= 85 ? "▲ " : ""
          const reset = w.limited
            ? `limited · resets in ${human((w.resetsAt ?? 0) - Date.now())}`
            : w.resetsAt ? `resets in ${human(w.resetsAt - Date.now())}` : ""
          const warn = pace(state.samples.map((s: Sample) => ({ t: s.t, p: s.p[i] ?? 0 })), w.resetsAt, Date.now())
          rows.push(jsx("text", { fg: w.limited ? destructive : primary, children: `${mark}${label} [${bar(pct)}] ${pct}%` }))
          if (reset || warn)
            rows.push(jsx("text", { fg: muted, children: `${reset}${warn}` }))
        })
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
    return () => { clearInterval(timer); clearTimeout(failTimer); offSidebar(); offPromptFooter(); offHomeFooter() }
  },
})
