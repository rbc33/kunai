export interface Frame {
  /** The function, if it has a name. */
  name?: string
  /** File path or URL. */
  url: string
  line: number
  /** 1-based. */
  column: number
}

const V8 = /^\s*at (?:async )?(?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/
const PYTHON = /^\s*File "(.+)", line (\d+), in (.+)$/
const GECKO = /^(?:[^@]*@)?(.+?):(\d+):(\d+)$/

const SKIP = /^(node:|internal\/|native|<anonymous>|\[|about:|rsc:|bun:)|\/__kunai\/|[\\/]\.kunai[\\/]|\/@vite\/|\/@react-refresh|\/@id\/|[\\/]node_modules[\\/]|\/_next\/.*node_modules/

/** Kunai's own functions in an instrumented file. */
const PROBE = /^(?:\w+\.)?\$k[0-9a-z]{4,8}$/

/** The frames of a stack that can be user code, innermost first. */
export function parseStack(stack: string): Frame[] {
  const frames: Frame[] = []
  for (const line of stack.split('\n')) {
    const python = PYTHON.exec(line)
    if (python) {
      frames.push({ name: python[3], url: python[1], line: Number(python[2]), column: 1 })
      continue
    }
    if (line.includes('eval at ') || line.includes('> eval')) continue
    const v8 = V8.exec(line)
    const gecko = v8 ? null : GECKO.exec(line.trim())
    const match = v8 ? v8.slice(2) : gecko?.slice(1)
    if (!match) continue
    // Not a stack line but a message that ends like one.
    if (!v8 && !/^(\/|[a-z][\w-]*:)/i.test(match[0])) continue
    if (SKIP.test(match[0]) || PROBE.test(v8?.[1] ?? line.trim().split('@')[0])) continue
    frames.push({ name: (v8?.[1]?.includes('<anonymous>') ? '' : v8?.[1]?.replace(/ \[as .*\]$/, '').replace(/^(Object|Timeout|Immediate|Window|process|Module)\.(?=[\w$]+$)/, '')) || (gecko && line.includes('@') ? line.trim().split('@')[0] : '') || undefined, url: match[0], line: Number(match[1]), column: Number(match[2]) })
  }
  return frames
}
