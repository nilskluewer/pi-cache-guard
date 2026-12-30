import assert from "node:assert/strict"
import { stripVTControlCharacters } from "node:util"
import { initTheme } from "@earendil-works/pi-coding-agent"
import { getKeybindings } from "@earendil-works/pi-tui"

export async function renderSettings(factory, interact) {
  initTheme("dark")
  const terminal = { rows: 24, columns: 100 }
  const tui = { terminal, requestRender() {} }
  const theme = { fg: (_color, text) => text, bold: text => text }
  const results = []
  const component = await factory(tui, theme, getKeybindings(), result => results.push(result))
  const render = () => component.render(terminal.columns).map(stripVTControlCharacters)
  const press = data => component.handleInput(data)
  interact({ component, terminal, render, press })
  assert.equal(results.length, 1, "One selection or cancellation closes the settings tree")
  return results[0]
}
