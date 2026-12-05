import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const contentPolicy = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data: blob:', 'font-src data:', "frame-src 'none'", "object-src 'none'",
  "base-uri 'none'", "form-action 'none'",
].join('; ')

/** A private origin mediates messages for one opaque, sandboxed view. */
export async function serveMcpAppView(id: string, html: string, lifetime: AbortSignal): Promise<string> {
  lifetime.throwIfAborted()
  const path = '/' + id
  // Avoid putting any server HTML into the outer document's executable context.
  const content = JSON.stringify(html).replaceAll('<', '\\u003c')
  const shell = '<!doctype html><meta charset="utf-8"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0}</style>' +
    '<iframe title="MCP App view" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>' +
    '<script>const view=document.querySelector("iframe");' +
    'addEventListener("message",event=>{' +
    'if(event.source===view.contentWindow&&event.origin==="null")parent.postMessage({kind:"mcp-app",message:event.data},"*");' +
    'else if(event.source===parent&&event.data?.kind==="mcp-app")view.contentWindow.postMessage(event.data.message,"*");' +
    '});view.srcdoc=' + content + ';</script>'
  const server = createServer((request, response) => {
    if (lifetime.aborted || request.method !== 'GET' || request.url !== path) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': contentPolicy,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    }).end(shell)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  server.unref()
  const close = () => { server.close(); server.closeAllConnections() }
  if (lifetime.aborted) {
    close()
    lifetime.throwIfAborted()
  }
  lifetime.addEventListener('abort', close, { once: true })
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port + path
}
