export function readableSpeechError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const detail = raw.replace(/^Error:\s*/, '')
  if (/HTTP\s*550/i.test(detail))
    return '语音服务暂时不可用（HTTP 550）。请检查供应商状态和转写接口路径，或在设置中切换供应商 / 浏览器识别。'
  if (/HTTP\s*404/i.test(detail))
    return '没有找到语音转写接口（HTTP 404）。请在语音设置中填写供应商支持的转写路径，常见路径为 /v1/audio/transcriptions。'
  if (/HTTP\s*(401|403)/i.test(detail))
    return '语音服务拒绝了请求。请检查转写供应商的 API Key 和访问权限。'
  return detail
}
