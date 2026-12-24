import path from 'node:path'
import PDFDocument from 'pdfkit'
import { Document, Packer, Paragraph, TextRun } from 'docx'

export async function documentBuffer(input: {
  format: 'pdf' | 'docx'
  title?: string
  content: string
}): Promise<Buffer> {
  if (input.format === 'docx') {
    const lines = [input.title ?? '', ...input.content.split(/\r?\n/)]
    return await Packer.toBuffer(
      new Document({
        sections: [
          {
            children: lines.map(
              (line, i) =>
                new Paragraph({
                  children: [
                    new TextRun({
                      text: line.replace(/^#{1,6}\s*/, ''),
                      font: 'Noto Sans CJK SC',
                      size: i === 0 ? 36 : 22,
                      bold: i === 0 || /^#/.test(line),
                    }),
                  ],
                  spacing: { after: 140 },
                }),
            ),
          },
        ],
      }),
    )
  }
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: input.title ?? 'CordiSwarm' } })
  const chunks: Buffer[] = []
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })
  doc.font(path.resolve(import.meta.dirname, '../../assets/NotoSansCJKsc-Regular.otf'))
  if (input.title) doc.fontSize(21).text(input.title).moveDown()
  for (const line of input.content.split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.*)/.exec(line)
    doc
      .fontSize(heading ? Math.max(12, 20 - heading[1].length * 2) : 11)
      .text(heading ? heading[2] : line || ' ', { lineGap: 4 })
  }
  doc.end()
  return done
}
