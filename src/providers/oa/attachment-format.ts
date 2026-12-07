export const oaDocumentMediaTypes = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
} as const;

type DocumentExtension = keyof typeof oaDocumentMediaTypes;

export function oaDocumentExtension(name: string): DocumentExtension | undefined {
  const suffix = /\.(pdf|docx?)(?![\s\S])/iu.exec(name)?.[1];
  return suffix?.toLowerCase() as DocumentExtension | undefined;
}

export const oaInvoiceMediaTypes = { pdf: oaDocumentMediaTypes.pdf, ofd: 'application/ofd' } as const;
export function oaInvoiceExtension(name: string): keyof typeof oaInvoiceMediaTypes | undefined {
  const suffix = /\.(pdf|ofd)(?![\s\S])/iu.exec(name)?.[1];
  return suffix?.toLowerCase() as keyof typeof oaInvoiceMediaTypes | undefined;
}

const compoundFileSignature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const wordDocumentStream = Buffer.from('WordDocument\0', 'utf16le');

/** Match the Word binary file's compound-file signature and mandatory stream directory entry. */
export function hasWordBinarySignature(bytes: Buffer): boolean {
  if (!bytes.subarray(0, compoundFileSignature.length).equals(compoundFileSignature)) return false;
  // MS-CFB directory entries occupy aligned 128-byte slots after the file header.
  for (let offset = 512; offset + 128 <= bytes.length; offset += 128) {
    if (bytes[offset + 66] === 2 && bytes.readUInt16LE(offset + 64) === wordDocumentStream.length &&
        bytes.subarray(offset, offset + wordDocumentStream.length).equals(wordDocumentStream)) return true;
  }
  return false;
}

const zipLocalHeader = 0x04034b50;
const zipCentralHeader = 0x02014b50;
const zipDirectoryEnd = 0x06054b50;
const zipDirectoryEndLength = 22;

function zipEndOffset(bytes: Buffer): number {
  // The standard ZIP end record has a 16-bit trailing comment length.
  const last = bytes.length - zipDirectoryEndLength;
  for (let offset = last; offset >= Math.max(0, last - 0xffff); offset--) {
    if (bytes.readUInt32LE(offset) === zipDirectoryEnd && bytes.readUInt16LE(offset + 20) === last - offset) return offset;
  }
  return -1;
}

function hasZipLocalPart(bytes: Buffer, offset: number, directoryStart: number, name: Buffer, compressedSize: number): boolean {
  if (offset + 30 + name.length > directoryStart || bytes.readUInt32LE(offset) !== zipLocalHeader) return false;
  const dataStart = offset + 30 + name.length + bytes.readUInt16LE(offset + 28);
  return compressedSize > 0 && dataStart + compressedSize <= directoryStart && bytes.readUInt16LE(offset + 26) === name.length &&
    bytes.subarray(offset + 30, offset + 30 + name.length).equals(name);
}

/** Check the package signature and required named parts without inflating untrusted contents. */
function hasZipPackageParts(bytes: Buffer, parts: readonly string[]): boolean {
  if (bytes.length < zipDirectoryEndLength || bytes.readUInt32LE(0) !== zipLocalHeader) return false;
  const end = zipEndOffset(bytes);
  if (end < 0 || bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== bytes.readUInt16LE(end + 10)) return false;
  const directoryStart = bytes.readUInt32LE(end + 16);
  if (directoryStart + bytes.readUInt32LE(end + 12) !== end) return false;
  const needed = new Set(parts);
  let offset = directoryStart;
  for (let entry = 0; entry < bytes.readUInt16LE(end + 10); entry++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== zipCentralHeader) return false;
    const nameEnd = offset + 46 + bytes.readUInt16LE(offset + 28);
    const next = nameEnd + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (next > end) return false;
    const name = bytes.subarray(offset + 46, nameEnd);
    const part = name.toString('utf8');
    if (needed.has(part) && hasZipLocalPart(bytes, bytes.readUInt32LE(offset + 42), directoryStart, name, bytes.readUInt32LE(offset + 20))) needed.delete(part);
    offset = next;
  }
  return offset === end && needed.size === 0;
}

export function hasWordPackageSignature(bytes: Buffer): boolean {
  return hasZipPackageParts(bytes, ['[Content_Types].xml', 'word/document.xml']);
}

export function hasOfdPackageSignature(bytes: Buffer): boolean {
  return hasZipPackageParts(bytes, ['OFD.xml']);
}
