#!/usr/bin/env bash
set -euo pipefail
image="${1:?Expected the exact built PaperTrade image}"
fixtures="$(mktemp -d)"
trap 'rm -rf -- "$fixtures"' EXIT
chmod 0755 "$fixtures"
python3 - "$fixtures" <<'PY'
import sys
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZIP_STORED

root = Path(sys.argv[1])
with ZipFile(root / "sample.docx", "w", ZIP_DEFLATED) as docx:
    docx.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
    docx.writestr("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
    pages = ''.join('<w:p><w:r><w:t>PaperTrade author qualification preserves the document text.</w:t></w:r></w:p>' + ('<w:p><w:r><w:br w:type="page"/></w:r></w:p>' if i < 4 else '') for i in range(5))
    docx.writestr("word/document.xml", f'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{pages}</w:body></w:document>')

with ZipFile(root / "sample.epub", "w", ZIP_DEFLATED) as epub:
    epub.writestr("mimetype", "application/epub+zip", compress_type=ZIP_STORED)
    epub.writestr("META-INF/container.xml", '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
    manifest = ''.join(f'<item id="page{i}" href="page{i}.xhtml" media-type="application/xhtml+xml"/>' for i in range(1, 6))
    spine = ''.join(f'<itemref idref="page{i}"/>' for i in range(1, 6))
    epub.writestr("book.opf", f'<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="qa" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>PaperTrade author check</dc:title><dc:identifier id="qa">urn:papertrade:qa</dc:identifier><dc:language>en</dc:language></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>')
    for i in range(1, 6):
        epub.writestr(f"page{i}.xhtml", f'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter {i}</title></head><body><h1>Chapter {i}</h1><p>PaperTrade author qualification preserves the document text.</p></body></html>')
PY
docker run --rm -i --network none --cap-drop ALL --security-opt=no-new-privileges --user 1000:1000 \
  --volume "$fixtures:/qualification-input:ro" --env DATA_DIR=/tmp/papertrade-author-check \
  "$image" node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { processPublicationFile } from './dist/server/content.js'
const base = process.env.DATA_DIR
await mkdir(base, { recursive: true })
for (const format of ['docx','epub']) {
  const path = `${base}/sample.${format}`
  await copyFile(`/qualification-input/sample.${format}`, path)
  const result = await processPublicationFile(format, path, `sample.${format}`)
  assert(result.pageCount >= 5)
  assert.equal(result.pages.length, result.pageCount)
  const pages = await Promise.all(result.pages.map(page => readFile(page.textPath, 'utf8')))
  assert(pages.some(text => text.includes('PaperTrade author qualification')))
  console.log(`Author upload rendered and indexed: ${format}`)
}
JS
