export const macDesktop = (window as Window & { cordiMac?: boolean }).cordiMac === true
const win = window as Window & { chrome?: { webview?: { postMessage: (message: string) => void } } }
export const desktopWebView = new URLSearchParams(location.search).has('desktop') ? win.chrome?.webview : undefined
export const desktop = macDesktop || !!desktopWebView
