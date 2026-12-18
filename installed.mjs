// Resolve installed DSH peer packages without changing the system installation.
import { createRequire, registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const host = createRequire(resolve(process.env.DSH_PACKAGE, 'package.json'))
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(new URL('.', import.meta.url).href))
      return { shortCircuit: true, url: pathToFileURL(host.resolve(name)).href }
    return next(name, context)
  },
})
