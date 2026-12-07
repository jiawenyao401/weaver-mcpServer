import { storedXmlPackage } from './zip.js';

/** Signature fixture for the legacy Word compound container and its WordDocument entry. */
export function syntheticDocSignature(): Buffer<ArrayBuffer> {
  const data = Buffer.alloc(1024);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(data);
  const stream = Buffer.from('WordDocument\0', 'utf16le');
  const entry = 640;
  stream.copy(data, entry);
  data.writeUInt16LE(stream.length, entry + 64);
  data[entry + 66] = 2;
  return data;
}

/** A minimal Office Open XML document built with stored ZIP entries. */
export function syntheticDocx(): Buffer<ArrayBuffer> {
  const parts = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic supporting material</w:t></w:r></w:p></w:body></w:document>',
  };
  return storedXmlPackage(parts);
}
