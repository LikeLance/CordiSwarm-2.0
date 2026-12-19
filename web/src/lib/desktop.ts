export const desktop = new URLSearchParams(location.search).has('desktop') &&
  'chrome' in window && !!(window.chrome as { webview?: unknown }).webview
