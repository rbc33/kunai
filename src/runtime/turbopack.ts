// Turbopack evaluates the modules of a hot update as text. This gives Kunai a look at them, to add probes and to keep
// their source maps, which are nowhere else.

/** The scripts with Turbopack's runtime, in the server and in the page. */
export const SERVER_RUNTIME = /[\\/]\[turbopack\]_runtime\.js$/
export const PAGE_RUNTIME = /\/_next\/static\/chunks\/(turbopack-|%5Bturbopack%5D|\[turbopack\])[^?]*\.js(\?|$)/

const TAKE = '(globalThis.__kunaiEval||((c)=>c))(code)'

/** Changes nothing if a new version of Turbopack looks different. */
export function patchRuntime(code: string): string {
  return code
    .replace(/(function inlineSourcemaps\(entry\) \{[\s\S]{0,1500}?return )code;/, (_, before: string) => `${before}${TAKE};`)
    .replace(/(function _eval\(\{ ?code, url, map ?\}\) \{[\s\S]{0,1500}?return eval\()code\);/, (_, before: string) => `${before}${TAKE});`)
}

/** The source maps of evaluated modules, by the name that they have in a stack. */
export class Evals {
  private readonly maps = new Map<string, string>()

  add(code: string): void {
    const tail = code.slice(code.lastIndexOf('//# sourceURL='))
    const url = /^\/\/# sourceURL=(\S+)/.exec(tail)?.[1]
    const map = /\/\/# sourceMappingURL=(data:\S+)/.exec(tail)?.[1]
    if (!url || !map) return
    this.maps.delete(url)
    this.maps.set(url, map)
    if (this.maps.size > 200) this.maps.delete(this.maps.keys().next().value!)
  }

  /** Those that some stacks need. */
  of(stacks: string[]): Record<string, string> | undefined {
    let found: Record<string, string> | undefined
    for (const [url, map] of this.maps) if (stacks.some((s) => s.includes(url))) (found ??= {})[url] = map
    return found
  }
}
