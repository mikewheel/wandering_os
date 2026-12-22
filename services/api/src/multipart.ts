import Busboy from 'busboy'

export interface ParsedFile {
  partName: string
  filename: string
  contentType: string
  data: Buffer
  /** true when the part hit the size limit and was cut off (→ 413) */
  truncated: boolean
}

export interface ParsedMultipart {
  fields: Record<string, string>
  file?: ParsedFile
}

/**
 * Parse a multipart/form-data body. Accepts the canonical `attachment` part
 * and the v0.1.0 `blob` part alike. A file part larger than `maxFileBytes`
 * comes back `truncated`, and busboy stops buffering it one byte past the cap.
 */
export function parseMultipart(
  contentType: string,
  body: Buffer,
  maxFileBytes: number,
): Promise<ParsedMultipart> {
  return new Promise((resolve, reject) => {
    const fields: Record<string, string> = {}
    let file: ParsedFile | undefined
    const busboy = Busboy({
      headers: { 'content-type': contentType },
      // busboy cuts a part off when it reaches fileSize, so a file at the cap needs one byte more
      limits: { fileSize: maxFileBytes + 1, files: 1 },
    })
    busboy.on('field', (name, value) => {
      fields[name] = value
    })
    busboy.on('file', (name, stream, info) => {
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('limit', () => {
        file = {
          partName: name,
          filename: info.filename ?? '',
          contentType: info.mimeType ?? 'application/octet-stream',
          data: Buffer.concat(chunks),
          truncated: true,
        }
        stream.resume()
      })
      stream.on('end', () => {
        if (file?.truncated) return
        file = {
          partName: name,
          filename: info.filename ?? '',
          contentType: info.mimeType ?? 'application/octet-stream',
          data: Buffer.concat(chunks),
          truncated: false,
        }
      })
    })
    busboy.on('error', (err) => reject(err instanceof Error ? err : new Error(String(err))))
    busboy.on('close', () => resolve({ fields, file }))
    busboy.end(body)
  })
}
