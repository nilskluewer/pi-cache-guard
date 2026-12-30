import { getSelectListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent"
import { SelectList, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"

interface Setting {
  id: string
  label: string
  state?: string
  description: string
  run: () => void | Promise<void>
}

interface Group {
  title: string
  items: Setting[]
}

/** One selection opens an action. Section headings are never keyboard or mouse targets. */
export async function showCacheSettings(ctx: ExtensionContext, groups: Group[], focus?: string) {
  const title = "Cache guard settings"
  const rows = groups.flatMap(({ title, items }) => items.map((item, index) => ({
    ...item,
    group: title,
    heading: index === 0,
    branch: index === items.length - 1 ? "└─" : "├─",
  })))

  if (ctx.mode !== "tui" || !ctx.ui.custom) {
    const options = rows.map(({ group, label, state, description }) =>
      [group, label, state, description].filter(Boolean).join(" · "))
    const choice = await ctx.ui.select(title, options)
    if (choice) await rows[options.indexOf(choice)]?.run()
    return
  }

  const picked = await ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    const labelWidth = Math.max(...rows.map(row => visibleWidth(row.label)))
    const items = rows.map(({ id, branch, label, state, description }) => ({
      value: id,
      label: `${branch} ${label}` + (state ? " ".repeat(labelWidth - visibleWidth(label) + 2) + state : ""),
      description,
    }))
    const columnWidth = Math.max(...items.map(item => visibleWidth(item.label))) + 2
    const list = new SelectList(items, items.length, getSelectListTheme(), { maxPrimaryColumnWidth: columnWidth })
    if (focus) list.setSelectedIndex(rows.findIndex(row => row.id === focus))
    list.onSelect = item => done(item.value)
    list.onCancel = () => done(undefined)
    const hint = `↑↓ navigate · ${keys.getKeys("tui.select.confirm").join("/")} select · ${keys.getKeys("tui.select.cancel").join("/")} close`
    let targets: (number | undefined)[] = []
    return {
      capturesViewportInput: list.capturesViewportInput,
      invalidate: () => list.invalidate(),
      render(columns) {
        const lines: { text: string; index?: number }[] = []
        const selected = list.getSelectedItem()?.value
        let cursor = 0
        list.render(columns).forEach((text, index) => {
          const row = rows[index]
          if (row.heading) lines.push({ text: theme.fg("accent", theme.bold("  " + row.group)) })
          if (row.id === selected) cursor = lines.length
          lines.push({ text, index })
        })
        // Reserve the title, keyboard hint and two lines for Pi’s surrounding UI.
        const height = Math.max(1, tui.terminal.rows - 4)
        const top = Math.max(0, Math.min(cursor - Math.floor(height / 2), lines.length - height))
        const visible = lines.slice(top, top + height)
        targets = [undefined, ...visible.map(line => line.index)]
        return [theme.bold(title), ...visible.map(line => line.text), theme.fg("dim", hint)]
          .map(line => truncateToWidth(line, columns))
      },
      handleInput(data) {
        list.handleInput(data === "j" ? "\x1b[B" : data === "k" ? "\x1b[A" : data)
        tui.requestRender()
      },
      handleMouse(event) {
        const index = targets[event.y]
        if (event.type === "wheel") return list.handleMouse(event)
        if (index !== undefined) return list.handleMouse({ ...event, y: index })
      },
    }
  }, { blocked: { kind: "question", message: title } })

  await rows.find(row => row.id === picked)?.run()
}
