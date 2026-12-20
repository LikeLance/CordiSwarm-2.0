export const macDesktop = (window as Window & { cordiMac?: boolean }).cordiMac === true
export const desktop = macDesktop || (new URLSearchParams(location.search).has('desktop') &&
  'chrome' in window && !!(window.chrome as { webview?: unknown }).webview)
