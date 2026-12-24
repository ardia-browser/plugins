# Arc-ify

Makes Ardia look and feel like Arc: tabs and the address field in a 228 pt sidebar, the page in an inset card with a
soft shadow, Arc's sidebar sizes and colours, the Command Bar on ⌘T, and the Library one swipe past your first profile.

It's a theme, a few settings and options you can switch off one by one. It runs no code.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mantrakp04/ardia-plugins/main/install.sh | sh -s -- arc-ify
```

Then turn it on in **Settings › Plugins › Plugin Access › Arc-ify**. The card lists the theme and every setting it
changes before you turn it on.

## What it changes

The Arc-ify theme: white tab plates at 85% with a small shadow, 5% fills for the address field and favorites, 36 pt tab
rows at a 41 pt pitch, 47 pt favorite tiles, a 6 pt page card corner with no stroke and a light shadow, the traffic
lights 20 pt from the left, and New Tab at the top of the list.

These settings: `tabLayout` and `addressBar` `sidebar`, `sidebarWidth` `228`, `pageFrame` `10` (the gap around the
page card), `elementOutlines` `false`, `interfaceStyle` `classic` and `selectedTopApp` `fill`.

## Options

Each of these is on to start. Switch any of them off under **Options** on the plugin's card; the change shows at once.

| Option | What it owns |
|---|---|
| Favorites grow to fill | `layout.pinnedRows`, `metrics.pinnedMinWidth` |
| Controls on hover only | `layout.fieldControls`, `layout.closeButton` |
| Coloured space icons | `layout.spaceIcon` |
| Space colours | `layout.spacePalette` `derived`, `spacePresets` (Arc's nine colours at 0.8 intensity, no grain), `spaceDefaults` |
| Arrow cursor | `layout.pointerCursor` |
| Command Bar | the `commandBar*` colours, `metrics.commandBar`, `layout.commandBarHint`, `layout.openTabLabel`, `commandBarFooter` in `layout.hide`, and the settings `newTabOpens` `commandBar` and `commandBarPlacement` `centred` |
| Library in the sidebar | the setting `sidebarLibrary` `true` |
| Light sidebar in Dark Mode | `layout.darkChrome` `tinted` |
| Peek and small windows | `metrics.peek`, `metrics.smallWindow`, `peekScrim`, `peekScrimBorder`, `smallWindowField`, `smallWindowFieldHover` |

A setting your `config.json` already sets stays yours. Switching an option off puts back what it changed, unless you
changed it since.

## Turn it off

Turn **Enabled** off on its card. Every setting goes back to what it was before you turned the plugin on, unless you
changed it since, and Ardia's own colours come back.

To remove it:

```sh
curl -fsSL https://raw.githubusercontent.com/mantrakp04/ardia-plugins/main/install.sh | sh -s -- --remove arc-ify
```

Removing the folder has the same effect as turning it off.

## Keep your own colours

A `theme` in `config.json` wins over the plugin's theme. To keep Ardia's own colours and still get the layout:

```sh
ardia config set theme null
```

## Arc's shortcuts

Ardia already has most of Arc's keys. Two differ: Arc uses ⇧⌘L to show the Library and ⌘D to move a tab to Pinned. Set
them yourself in **Settings › Shortcuts** if you want them.
