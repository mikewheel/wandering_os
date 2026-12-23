import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const listen = async (server: Server): Promise<number> => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

/** Answers DynamoDB with no zones and no rows, and S3 with an empty bucket. */
const emptyAws = () =>
  createHttpServer((request, response) => {
    request.resume()
    const target = String(request.headers['x-amz-target'] ?? '')
    if (target.endsWith('.GetItem')) response.end('{"Item":{"zones":{"L":[]}}}')
    else if (target.endsWith('.Query')) response.end('{"Items":[],"Count":0}')
    else response.end('<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>')
  })

it('just publish ends although the graph holds its connection open without a word', async () => {
  const sockets: Socket[] = []
  const graph = createServer((socket) => void sockets.push(socket.on('error', () => {})))
  const aws = emptyAws()
  const [graphPort, awsPort] = await Promise.all([listen(graph), listen(aws)])
  const command = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('../src/publish.ts', import.meta.url)), '--trip', 'test-nowhere'],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        PATH: process.env.PATH,
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'test',
        AWS_SECRET_ACCESS_KEY: 'test',
        AWS_ENDPOINT_URL: `http://127.0.0.1:${awsPort}`,
        WOS_WEB_BUCKET: 'test-web',
        WOS_ASSETS_BUCKET: 'test-assets',
        WOS_ZONES_TABLE: 'test-zones',
        WOS_ARCHIVE_BUCKET: 'test-archive',
        WOS_GRAPH_URI: `bolt://127.0.0.1:${graphPort}`,
      },
    },
  )
  let printed = ''
  command.stdout.on('data', (chunk) => (printed += chunk))
  command.stderr.on('data', (chunk) => (printed += chunk))
  try {
    const [code] = await once(command, 'exit')
    expect({ code, printed }).toEqual({ code: 1, printed: expect.stringContaining('test-nowhere') })
    expect(sockets).toHaveLength(1)
  } finally {
    command.kill('SIGKILL')
    for (const socket of sockets) socket.destroy()
    graph.close()
    aws.close()
  }
}, 60_000)
