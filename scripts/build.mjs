import * as esbuild from 'esbuild'
import fs from 'node:fs'

const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const watch = process.argv.includes('--watch')
const common = { bundle: true, legalComments: 'none', logLevel: 'info' }

// Marks the page client as "ignored" for DevTools, so its console keeps linking to the user's own line.
const ignoreList = {
  name: 'ignore-list',
  setup(build) {
    build.onEnd((result) => {
      const file = (suffix) => result.outputFiles?.find((f) => f.path.endsWith(suffix))
      const js = file('client.js'), map = file('client.js.map')
      if (!js || !map) return
      const json = JSON.parse(map.text)
      json.ignoreList = json.x_google_ignoreList = json.sources.map((_, i) => i)
      const data = Buffer.from(JSON.stringify(json)).toString('base64')
      fs.mkdirSync('dist', { recursive: true })
      fs.writeFileSync('dist/client.js', `${js.text}\n//# sourceMappingURL=data:application/json;base64,${data}\n`)
    })
  },
}

fs.cpSync('src/python', 'dist/python', { recursive: true, filter: (f) => !f.includes('__pycache__') })

const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node18', external: ['vscode'], mainFields: ['module', 'main'], minify: !watch },
  { ...common, entryPoints: ['src/runtime/hook.ts'], outfile: 'dist/hook.cjs', platform: 'node', format: 'cjs', target: 'node14' },
  { ...common, entryPoints: ['src/runtime/loader.ts'], outfile: 'dist/loader.cjs', platform: 'node', format: 'cjs', target: 'node14', mainFields: ['module', 'main'], minify: !watch },
  { ...common, entryPoints: ['src/runtime/mcp.ts'], outfile: 'dist/mcp.cjs', platform: 'node', format: 'cjs', target: 'node18', define: { KUNAI_VERSION: JSON.stringify(version) } },
  { ...common, entryPoints: ['src/runtime/client.ts'], outfile: 'dist/client.js', platform: 'browser', format: 'iife', target: 'es2018', sourcemap: 'external', write: false, plugins: [ignoreList] },
  { ...common, entryPoints: ['src/runtime/graph-view.ts'], outfile: 'dist/graph.js', platform: 'browser', format: 'iife', target: 'es2020', minify: !watch },
  // Editor-independent modules, for the tests.
  { ...common, entryPoints: ['src/core.ts'], outfile: 'dist/test/core.mjs', platform: 'node', format: 'esm', target: 'node18', mainFields: ['module', 'main'] },
]
for (const options of builds) {
  if (watch) await (await esbuild.context(options)).watch()
  else await esbuild.build(options)
}
