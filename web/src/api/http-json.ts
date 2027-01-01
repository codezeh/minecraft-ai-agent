export class HttpRequestError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message)
    this.name = 'HttpRequestError'
  }
}

/** The deadline includes reading the body. Writes are never automatically retried. */
export async function requestJson(
  url: string,
  init: RequestInit = {},
  options: { timeoutMs?: number } = {},
): Promise<unknown> {
  const external = init.signal
  if (external?.aborted) throw new HttpRequestError('CANCELLED', '请求已取消，没有发送', 0)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  external?.addEventListener('abort', cancel, { once: true })
  const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  let status = 0
  try {
    const headers = new Headers(init.headers)
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
    const response = await fetch(url, { credentials: 'same-origin', ...init, headers, signal: controller.signal })
    status = response.status
    const text = await response.text()
    if (timedOut || external?.aborted) throw new Error('Request interrupted')
    let data: unknown = null
    if (text) {
      try { data = JSON.parse(text) }
      catch {
        if (response.ok) throw new HttpRequestError('BAD_RESPONSE', '服务端回执不是合法 JSON，结果未知，请刷新确认', status)
      }
    }
    if (!response.ok) {
      const body = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {}
      if (status === 401 && !(typeof body.error === 'string' && body.error)) {
        throw new HttpRequestError('UNAUTHORIZED', '面板鉴权失败：握手 token 过期或缺失，请用带 ?token= 的地址重新打开', status)
      }
      throw new HttpRequestError(
        typeof body.error === 'string' && body.error ? body.error : `HTTP_${status}`,
        typeof body.message === 'string' && body.message ? body.message : `请求失败（HTTP ${status}）`, status,
      )
    }
    return data
  } catch (error) {
    if (timedOut) throw new HttpRequestError('TIMEOUT', '没有及时收到完整回执，结果未知，请刷新确认后再操作', status)
    if (external?.aborted) throw new HttpRequestError('CANCELLED', '请求已取消', status)
    if (error instanceof HttpRequestError) throw error
    throw new HttpRequestError('NETWORK', '连不上 mindserver 或响应中断，请检查服务连接', status)
  } finally {
    clearTimeout(timer)
    external?.removeEventListener('abort', cancel)
  }
}
