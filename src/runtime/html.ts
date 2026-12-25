import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'

function wantsPage(req: IncomingMessage): boolean {
  if (req.method !== 'GET') return false
  const dest = req.headers['sec-fetch-dest']
  if (dest) return dest === 'document' || dest === 'iframe'
  return /\btext\/html\b/.test(req.headers.accept || '')
}

function insert(html: string, tag: string): string {
  // On the same line as what comes before it, so line numbers of inline scripts stay right.
  const at = /<head(\s[^>]*)?>/i.exec(html) || /<html(\s[^>]*)?>/i.exec(html) || /^\s*<!doctype[^>]*>/i.exec(html)
  const index = at ? at.index + at[0].length : 0
  return html.slice(0, index) + tag + html.slice(index)
}

/** Adds the client script to a page that a server is about to send. Any other response is left alone. */
export function wrapHtml(req: IncomingMessage, res: ServerResponse, src: string): void {
  if (!wantsPage(req)) return
  // The page has to pass through here uncompressed and complete.
  delete req.headers['accept-encoding']
  delete req.headers['if-none-match']
  delete req.headers['if-modified-since']

  let decided = false
  let tag = ''
  const { writeHead, write, end } = res

  function decide(passed: OutgoingHttpHeaders | undefined, status: number): void {
    if (decided) return
    decided = true
    const header = (name: string): string => {
      const own = passed && Object.keys(passed).find((k) => k.toLowerCase() === name)
      return String((own ? passed![own] : res.getHeader(name)) ?? '')
    }
    if (!/^text\/html\b/i.test(header('content-type')) || /[^\s]/.test(header('content-encoding').replace('identity', '')) || status === 204 || status === 304) return
    const nonce = /'nonce-([^']+)'/.exec(header('content-security-policy'))
    tag = `<script data-kunai="auto" src="${src}"${nonce ? ` nonce="${nonce[1]}"` : ''}></script>`
    for (const name of ['content-length', 'etag', 'last-modified']) {
      if (passed) for (const k of Object.keys(passed)) if (k.toLowerCase() === name) delete passed[k]
      res.removeHeader(name)
    }
  }

  function add(chunk: unknown, encoding: unknown): unknown {
    if (!tag || chunk === undefined || chunk === null || typeof chunk === 'function') return chunk
    const html = typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8') : Buffer.from(chunk as Uint8Array)
    if (!html.length) return chunk
    const out = Buffer.from(insert(html.toString('latin1'), tag), 'latin1')
    tag = ''
    return out
  }

  const headArgs = (args: any[]): OutgoingHttpHeaders | undefined => {
    const last = args[args.length - 1]
    if (Array.isArray(last)) {
      const flat = Array.isArray(last[0]) ? last.flat() : last
      const headers: OutgoingHttpHeaders = {}
      for (let i = 0; i < flat.length; i += 2) headers[flat[i]] = headers[flat[i]] === undefined ? flat[i + 1] : ([] as any[]).concat(headers[flat[i]], flat[i + 1])
      args[args.length - 1] = headers
      return headers
    }
    if (last && typeof last === 'object') return (args[args.length - 1] = { ...last })
    return undefined
  }

  res.writeHead = function (this: ServerResponse, ...args: any[]) {
    try {
      decide(headArgs(args), args[0])
    } catch {}
    return writeHead.apply(this, args as any)
  } as any
  res.write = function (this: ServerResponse, ...args: any[]) {
    try {
      if (!res.headersSent) decide(undefined, res.statusCode)
      args[0] = add(args[0], args[1])
    } catch {}
    return write.apply(this, args as any)
  } as any
  res.end = function (this: ServerResponse, ...args: any[]) {
    try {
      if (!res.headersSent) decide(undefined, res.statusCode)
      if (args.length) args[0] = add(args[0], args[1])
    } catch {}
    return end.apply(this, args as any)
  } as any
}
