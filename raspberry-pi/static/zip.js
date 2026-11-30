const LOCAL_HEADER_BYTES = 30;
const DIRECTORY_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
const ZIP_VERSION = 20;
const UTF8_FLAG = 0x0800;
const DOS_DATE_1980 = 0x0021;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let remainder = index;
  for (let bit = 0; bit < 8; bit += 1) {
    remainder = (remainder >>> 1) ^ (remainder & 1 ? 0xedb88320 : 0);
  }
  return remainder;
});

function crc32(bytes) {
  let remainder = MAX_UINT32;
  for (const byte of bytes) {
    remainder = (remainder >>> 8) ^ crcTable[(remainder ^ byte) & 0xff];
  }
  return (remainder ^ MAX_UINT32) >>> 0;
}

// These fields appear in both the local header and the central directory.
function writeFileFields(view, offset, entry) {
  view.setUint16(offset, ZIP_VERSION, true);
  view.setUint16(offset + 2, UTF8_FLAG, true);
  view.setUint16(offset + 8, DOS_DATE_1980, true);
  view.setUint32(offset + 10, entry.checksum, true);
  view.setUint32(offset + 14, entry.content.length, true);
  view.setUint32(offset + 18, entry.content.length, true);
  view.setUint16(offset + 22, entry.name.length, true);
}

export function zipFiles(files) {
  const encoder = new TextEncoder();
  let directoryOffset = 0;
  let directoryLength = 0;
  const entries = Object.entries(files).map(([path, text]) => {
    const name = encoder.encode(path);
    const content = encoder.encode(text);
    if (!name.length || name.length > MAX_UINT16) throw new RangeError("Invalid ZIP entry name length");
    const entry = { name, content, checksum: crc32(content), offset: directoryOffset };
    directoryOffset += LOCAL_HEADER_BYTES + name.length + content.length;
    directoryLength += DIRECTORY_HEADER_BYTES + name.length;
    return entry;
  });
  const endOffset = directoryOffset + directoryLength;
  if (entries.length >= MAX_UINT16 || endOffset + END_RECORD_BYTES >= MAX_UINT32) {
    throw new RangeError("ZIP archive is too large");
  }

  // The zero-filled buffer also sets the method to stored and leaves optional fields empty.
  const archive = new Uint8Array(endOffset + END_RECORD_BYTES);
  const view = new DataView(archive.buffer);
  let directoryEntryOffset = directoryOffset;
  for (const entry of entries) {
    view.setUint32(entry.offset, 0x04034b50, true);
    writeFileFields(view, entry.offset + 4, entry);
    const nameOffset = entry.offset + LOCAL_HEADER_BYTES;
    archive.set(entry.name, nameOffset);
    archive.set(entry.content, nameOffset + entry.name.length);

    view.setUint32(directoryEntryOffset, 0x02014b50, true);
    view.setUint16(directoryEntryOffset + 4, ZIP_VERSION, true);
    writeFileFields(view, directoryEntryOffset + 6, entry);
    view.setUint32(directoryEntryOffset + 42, entry.offset, true);
    archive.set(entry.name, directoryEntryOffset + DIRECTORY_HEADER_BYTES);
    directoryEntryOffset += DIRECTORY_HEADER_BYTES + entry.name.length;
  }

  view.setUint32(endOffset, 0x06054b50, true);
  view.setUint16(endOffset + 8, entries.length, true);
  view.setUint16(endOffset + 10, entries.length, true);
  view.setUint32(endOffset + 12, directoryLength, true);
  view.setUint32(endOffset + 16, directoryOffset, true);
  return archive;
}
