import { defineConfig, type Plugin } from 'vite'
import { resolve, dirname } from 'path'
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'fs'
import { execFile } from 'child_process'
import type { IncomingMessage, ServerResponse } from 'http'

/**
 * Vite plugin: POST /api/sync-config writes sync-result.json to public/<trackFolder>/
 * Used by camera head position UI to persist config alongside track data.
 */
function syncConfigPlugin(): Plugin {
  return {
    name: 'sync-config-writer',
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (req.url === '/api/sync-config' && req.method === 'POST') {
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            try {
              const { trackFolder, config } = JSON.parse(body)
              if (!trackFolder || trackFolder.includes('..') || /^[/\\]/.test(trackFolder)) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: 'Invalid track folder' }))
                return
              }
              const dir = resolve(__dirname, 'public', trackFolder)
              mkdirSync(dir, { recursive: true })
              const filePath = resolve(dir, 'sync-result.json')
              writeFileSync(filePath, JSON.stringify(config, null, 2))
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: true, path: filePath }))
            } catch (e: unknown) {
              const msg = e instanceof Error ? e.message : String(e)
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: msg }))
            }
          })
          return
        }
        next()
      })
    }
  }
}

/**
 * Vite plugin: POST /api/calc-timing runs tools/calc-timing.js on an edit folder.
 * Body: { "editFolder": "C:\\...\\edit\\25-05-03\\05-03-2025-2", "scheme": "Clip2" (optional) }
 * Returns the generated sync-result.json content.
 */
function calcTimingPlugin(): Plugin {
  return {
    name: 'calc-timing-runner',
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        if (req.url === '/api/calc-timing' && req.method === 'POST') {
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            try {
              const { editFolder, scheme } = JSON.parse(body)
              if (!editFolder || typeof editFolder !== 'string') {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: 'editFolder is required' }))
                return
              }

              // Resolve calc-timing.js relative to project root (one level up from polar-visualizer)
              const scriptPath = resolve(__dirname, '..', 'tools', 'calc-timing.js')
              if (!existsSync(scriptPath)) {
                res.writeHead(500, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: `calc-timing.js not found at ${scriptPath}` }))
                return
              }

              const args = [scriptPath, editFolder, '--json']
              if (scheme) { args.push('--scheme', scheme) }

              execFile('node', args, { timeout: 30000 }, (err: Error | null, stdout: string, stderr: string) => {
                if (err) {
                  console.error('[calc-timing] error:', err.message)
                  console.error('[calc-timing] stderr:', stderr)
                  res.writeHead(500, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ error: err.message, stderr }))
                  return
                }

                // Read back the sync-result.json that calc-timing.js wrote
                const resultPath = resolve(editFolder, 'sync-result.json')
                if (!existsSync(resultPath)) {
                  res.writeHead(500, { 'Content-Type': 'application/json' })
                  res.end(JSON.stringify({ error: 'calc-timing ran but sync-result.json not found', stdout, stderr }))
                  return
                }

                const resultJson = readFileSync(resultPath, 'utf-8')
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(resultJson)
              })
            } catch (e: unknown) {
              const msg = e instanceof Error ? e.message : String(e)
              res.writeHead(500, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: msg }))
            }
          })
          return
        }
        next()
      })
    }
  }
}

/**
 * Vite plugin: wind sources for the GPS viewer's wind-source dropdown (docs/WIND-ESTIMATOR.md §8).
 *
 *   GET  /api/cloudbase-wind?folder=<f>&id=<trackId>
 *        Pulls /trackwind/<trackId> from CloudBASE (CLOUDBASE_URL, default http://localhost:9000),
 *        forwarding the browser's cookies (localhost cookies are shared across ports, so being
 *        signed in to CloudBASE in the same browser is enough). Caches the response as
 *        public/<f>/cloudbase-wind.json for offline use.
 *   POST /api/estimate-wind  { track: "<folder>/<file>", method: "filter" | "polarfit" }
 *        Runs scripts/kf-wind-export.ts (→ kf-wind.csv) or scripts/wind-diag.ts --export
 *        (→ polarfit-wind.json) on the track and returns the file written beside it.
 */
function windSourcePlugin(): Plugin {
  const publicDir = resolve(__dirname, 'public')
  const tsxCli = resolve(__dirname, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const running = new Map<string, Promise<void>>()

  /** Absolute path for a public/-relative path, or null if it escapes public/ */
  const inPublic = (rel: unknown): string | null => {
    if (typeof rel !== 'string' || !rel || rel.includes('..') || /^[/\\]|:/.test(rel)) return null
    const abs = resolve(publicDir, rel)
    return abs.startsWith(publicDir) ? abs : null
  }
  const send = (res: ServerResponse, status: number, body: string, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
    res.end(body)
  }
  const fail = (res: ServerResponse, status: number, error: string) => send(res, status, JSON.stringify({ error }))

  const runScript = (outPath: string, args: string[]): Promise<void> => {
    let p = running.get(outPath)
    if (!p) {
      const before = existsSync(outPath) ? statSync(outPath).mtimeMs : -1
      p = new Promise<void>((ok, ko) => {
        execFile(process.execPath, [tsxCli, ...args], { cwd: __dirname, timeout: 300000, maxBuffer: 16 << 20 },
          (err: Error | null, _stdout: string, stderr: string) => {
            // a stale file from an earlier run must not pass as this run's output
            const written = existsSync(outPath) && statSync(outPath).mtimeMs !== before
            if (err || !written) ko(new Error(`${err?.message ?? 'no output written'}\n${stderr}`.trim()))
            else ok()
          })
      }).finally(() => running.delete(outPath))
      running.set(outPath, p)
    }
    return p
  }

  return {
    name: 'wind-source',
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const url = new URL(req.url ?? '/', 'http://localhost')

        if (url.pathname === '/api/cloudbase-wind' && req.method === 'GET') {
          const dir = inPublic(url.searchParams.get('folder'))
          const id = url.searchParams.get('id') ?? ''
          if (!dir || !/^[0-9a-f-]{36}$/i.test(id)) return fail(res, 400, 'folder and a CloudBASE track id (uuid) are required')
          const base = (process.env.CLOUDBASE_URL ?? 'http://localhost:9000').replace(/\/$/, '')
          fetch(`${base}/trackwind/${id}`, { headers: { cookie: req.headers.cookie ?? '', accept: 'application/json' } })
            .then(async (r) => {
              const text = await r.text()
              if (!r.ok) return fail(res, r.status, `CloudBASE ${base} returned ${r.status} for track ${id} (signed in to CloudBASE in this browser? right track id?)`)
              let parsed: { winddata?: unknown }
              try { parsed = JSON.parse(text) } catch { return fail(res, 502, `CloudBASE returned non-JSON for track ${id}`) }
              if (!Array.isArray(parsed.winddata)) return fail(res, 404, `CloudBASE has no saved wind for track ${id}`)
              mkdirSync(dir, { recursive: true })
              writeFileSync(resolve(dir, 'cloudbase-wind.json'), text)
              send(res, 200, text)
            })
            .catch((e: unknown) => fail(res, 502, `CloudBASE unreachable at ${base}: ${e instanceof Error ? e.message : String(e)}`))
          return
        }

        if (url.pathname === '/api/estimate-wind' && req.method === 'POST') {
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            let track: unknown, method: unknown
            try { ({ track, method } = JSON.parse(body)) } catch { return fail(res, 400, 'invalid JSON body') }
            const trackAbs = inPublic(track)
            if (!trackAbs || !existsSync(trackAbs)) return fail(res, 400, `track not found under public/: ${String(track)}`)
            const dir = dirname(trackAbs)
            const job = method === 'filter'
              ? { out: resolve(dir, 'kf-wind.csv'), args: ['scripts/kf-wind-export.ts', trackAbs, resolve(dir, 'kf-wind.csv')], type: 'text/csv' }
              : method === 'polarfit'
                ? { out: resolve(dir, 'polarfit-wind.json'), args: ['scripts/wind-diag.ts', '--export', String(track)], type: 'application/json' }
                : null
            if (!job) return fail(res, 400, `unknown method: ${String(method)}`)
            runScript(job.out, job.args)
              .then(() => send(res, 200, readFileSync(job.out, 'utf-8'), job.type))
              .catch((e: Error) => fail(res, 500, `${method} estimate failed: ${e.message}`))
          })
          return
        }

        next()
      })
    }
  }
}

export default defineConfig({
  base: './',
  server: {
    port: 5173,
    open: false,
    fs: {
      strict: false,     // allow /@fs/ access to absolute paths (gyroflow CSV in cloud storage)
    },
  },
  plugins: [syncConfigPlugin(), calcTimingPlugin(), windSourcePlugin()],
  build: {
    outDir: 'dist',
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        gps: resolve(__dirname, 'gps.html'),
      },
    },
  }
})
