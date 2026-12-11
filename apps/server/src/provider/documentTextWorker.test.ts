// @effect-diagnostics nodeBuiltinImport:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeZlib from "node:zlib";

import { extractDocumentText } from "./documentTextWorker.ts";

function buildStoredZip(entries: ReadonlyArray<readonly [name: string, content: string]>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content, "utf8");
    const crc = NodeZlib.crc32(dataBuf) >>> 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + dataBuf.length;
  }
  const centralSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

it.effect("extracts DOCX document2.xml, outline headings, and inline footnotes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const docx = path.join(dir, "sample.docx");
    yield* fs.writeFile(
      docx,
      buildStoredZip([
        [
          "_rels/.rels",
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document2.xml"/></Relationships>',
        ],
        [
          "word/_rels/document2.xml.rels",
          '<Relationships><Relationship Id="rIdF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/></Relationships>',
        ],
        [
          "word/footnotes.xml",
          '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:t>Citation detail</w:t></w:r></w:p></w:footnote></w:footnotes>',
        ],
        [
          "word/document2.xml",
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Section Title</w:t></w:r></w:p><w:p><w:r><w:t>Body text</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p></w:body></w:document>',
        ],
      ]),
    );
    const out = yield* Effect.promise(() => extractDocumentText(docx, ".docx"));
    assert.equal(out, "## Section Title\nBody text[Note: Citation detail]");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("extracts PPTX slides with speaker notes, XLSX sheets, ODF, EPUB ruby, and RTF", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();

    const pptx = path.join(dir, "deck.pptx");
    yield* fs.writeFile(
      pptx,
      buildStoredZip([
        [
          "ppt/presentation.xml",
          '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
        ],
        [
          "ppt/_rels/presentation.xml.rels",
          '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>',
        ],
        [
          "ppt/slides/slide1.xml",
          '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hello Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
        ],
        [
          "ppt/slides/_rels/slide1.xml.rels",
          '<Relationships><Relationship Id="rN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
        ],
        [
          "ppt/notesSlides/notesSlide1.xml",
          '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Speaker note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
        ],
      ]),
    );
    const pptxText = yield* Effect.promise(() => extractDocumentText(pptx, ".pptx"));
    assert.include(pptxText, "## Slide 1\nHello Slide");
    assert.include(pptxText, "Notes:\nSpeaker note");

    const xlsx = path.join(dir, "book.xlsx");
    yield* fs.writeFile(
      xlsx,
      buildStoredZip([
        [
          "xl/workbook.xml",
          '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
        ],
        [
          "xl/_rels/workbook.xml.rels",
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
        ],
        ["xl/sharedStrings.xml", "<sst><si><t>Metric</t></si></sst>"],
        [
          "xl/worksheets/sheet1.xml",
          '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>',
        ],
      ]),
    );
    const xlsxText = yield* Effect.promise(() => extractDocumentText(xlsx, ".xlsx"));
    assert.equal(xlsxText, "## Sheet: Data\nMetric\t42");

    const odp = path.join(dir, "slides.odp");
    yield* fs.writeFile(
      odp,
      buildStoredZip([
        [
          "content.xml",
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:presentation><draw:page><text:table-of-content-source><text:p>Template</text:p></text:table-of-content-source><text:p>Slide body</text:p><presentation:notes><text:p>ODP note</text:p></presentation:notes></draw:page></office:presentation></office:body></office:document-content>',
        ],
      ]),
    );
    const odpText = yield* Effect.promise(() => extractDocumentText(odp, ".odp"));
    assert.include(odpText, "## Slide 1\nSlide body");
    assert.include(odpText, "Notes:\nODP note");
    assert.notInclude(odpText, "Template");

    const epub = path.join(dir, "book.epub");
    yield* fs.writeFile(
      epub,
      buildStoredZip([
        [
          "META-INF/container.xml",
          '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
        ],
        [
          "OEBPS/content.opf",
          '<package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>',
        ],
        [
          "OEBPS/ch1.xhtml",
          "<html><body><p><ruby>漢字<rt>かんじ</rt></ruby> &mdash; text</p></body></html>",
        ],
      ]),
    );
    const epubText = yield* Effect.promise(() => extractDocumentText(epub, ".epub"));
    assert.equal(epubText, "## Chapter 1\n漢字(かんじ) — text");

    const rtfPath = path.join(dir, "note.rtf");
    yield* fs.writeFileString(rtfPath, "{\\rtf1\\ansi Hello {\\deleted gone}world\\par Second}");
    const rtfText = yield* Effect.promise(() => extractDocumentText(rtfPath, ".rtf"));
    assert.equal(rtfText, "Hello world\nSecond");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
