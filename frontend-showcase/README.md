# CordiSwarm Frontend Showcase

Static preview of the CordiSwarm contributor interface. All names, avatars, and activity entries on these pages are mock data.

Open `index.html` directly in a modern browser. The showcase needs no build step and no backend: all markup, CSS, JavaScript, icons, and mock data are static files inside this folder.

- `index.html` - orchestration overview
- `workspace.html` - interactive mission graph
- `agents.html` - searchable agent directory
- `activity.html` - filterable audit timeline

## Dependency

`assets/styles.css` imports the application font from the main app's public assets:

```css
@import url("../../web/public/fonts/misans/misans.css");
```

MiSans is a full CJK subset (~7 MB of woff2 across three weights), so it is referenced rather than duplicated here. If that path moves or is removed, the pages fall back to system fonts; nothing else in this folder reads files outside it.

## Responsive breakpoints

You can ignore this section unless you are comparing the showcase against the running app.

The showcase uses its own breakpoints — `1180 / 980 / 720 / 430` px — and they serve page layout only. The app in `web/` splits the shell at `1024` px (sidebar collapses to a 56 px rail) and `720` px (right dock becomes an overlay). These are different scales answering different questions, so changing one does not require changing the other. Treat `web/src/components/WorkbenchShell.vue` as the source of truth for shell behaviour.

## Progressive enhancement

`.reveal` elements are visible by default. A small inline script adds `js` to `<html>`, and only then does the CSS hide them so they can animate in. If JavaScript fails to load, or the file is opened with scripting disabled, the page content still renders and a `<noscript>` note explains that navigation, filtering, and search are unavailable.
