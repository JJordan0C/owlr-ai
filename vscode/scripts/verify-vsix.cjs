'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const WINDOWS_REQUIRED_ENTRIES = [
  'extension/bin/owlr.exe',
  'extension/bin/owlr-setup.exe',
];

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, '\n');
}

function readZipEntries(archivePath) {
  const buf = fs.readFileSync(archivePath);
  const minEocdSize = 22;
  const maxCommentLength = 0xffff;
  const searchStart = Math.max(0, buf.length - minEocdSize - maxCommentLength);

  let eocdOffset = -1;
  for (let i = buf.length - minEocdSize; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`${path.basename(archivePath)}: invalid ZIP/VSIX archive (missing EOCD record)`);
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > buf.length) {
    throw new Error(`${path.basename(archivePath)}: truncated ZIP central directory`);
  }

  const entries = new Map();
  let cursor = cdOffset;
  for (let idx = 0; idx < entryCount; idx++) {
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error(`${path.basename(archivePath)}: corrupted ZIP central directory entry ${idx}`);
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const name = rawName.replace(/\\/g, '/');
    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  function readEntryBuffer(entryName) {
    const entry = entries.get(entryName);
    if (!entry) return null;
    const off = entry.localHeaderOffset;
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== LFH_SIG) {
      throw new Error(`${path.basename(archivePath)}: invalid local header for ${entryName}`);
    }
    const localNameLen = buf.readUInt16LE(off + 26);
    const localExtraLen = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);
    if (entry.compressionMethod === 0) {
      return Buffer.from(compressed);
    }
    if (entry.compressionMethod === 8) {
      return zlib.inflateRawSync(compressed);
    }
    throw new Error(
      `${path.basename(archivePath)}: unsupported ZIP compression method ${entry.compressionMethod} for ${entryName}`,
    );
  }

  return { entries, readEntryBuffer };
}

function parseIdentityAttributes(manifestXml) {
  const match = manifestXml.match(/<Identity\b([^>]*?)\/?>/i);
  if (!match) return null;
  const attrs = {};
  const attrRe = /([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = attrRe.exec(match[1])) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function verifyVsix({
  vsixPath,
  expectedVersion,
  expectedChangelog,
  targetPlatform = null,
  requiredEntries = [],
  forbiddenEntries = [],
  forbidBinDir = false,
}) {
  const pkgName = path.basename(vsixPath);
  if (!fs.existsSync(vsixPath)) {
    throw new Error(`${pkgName}: archive not found at ${vsixPath}`);
  }

  const { entries, readEntryBuffer } = readZipEntries(vsixPath);
  const errors = [];

  const manifestBuf = readEntryBuffer('extension.vsixmanifest');
  if (!manifestBuf) {
    errors.push(`${pkgName}: missing required entry extension.vsixmanifest`);
  } else {
    const identity = parseIdentityAttributes(manifestBuf.toString('utf8'));
    if (!identity) {
      errors.push(`${pkgName}: extension.vsixmanifest is missing an <Identity> element`);
    } else {
      if (identity.Version !== expectedVersion) {
        errors.push(
          `${pkgName}: extension.vsixmanifest Version=${JSON.stringify(identity.Version)} does not match expected ${JSON.stringify(expectedVersion)}`,
        );
      }
      if (targetPlatform) {
        if (identity.TargetPlatform !== targetPlatform) {
          errors.push(
            `${pkgName}: extension.vsixmanifest TargetPlatform=${JSON.stringify(identity.TargetPlatform)} does not match expected ${JSON.stringify(targetPlatform)}`,
          );
        }
      } else if (identity.TargetPlatform !== undefined) {
        errors.push(
          `${pkgName}: universal package must not declare TargetPlatform (found ${JSON.stringify(identity.TargetPlatform)})`,
        );
      }
    }
  }

  const pkgJsonBuf = readEntryBuffer('extension/package.json');
  if (!pkgJsonBuf) {
    errors.push(`${pkgName}: missing required entry extension/package.json`);
  } else {
    let packagedMeta;
    try {
      packagedMeta = JSON.parse(pkgJsonBuf.toString('utf8'));
    } catch (err) {
      errors.push(`${pkgName}: extension/package.json is not valid JSON (${err.message})`);
    }
    if (packagedMeta && packagedMeta.version !== expectedVersion) {
      errors.push(
        `${pkgName}: extension/package.json version=${JSON.stringify(packagedMeta.version)} does not match expected ${JSON.stringify(expectedVersion)}`,
      );
    }
  }

  const changelogBuf = readEntryBuffer('extension/CHANGELOG.md');
  if (!changelogBuf) {
    errors.push(`${pkgName}: missing required entry extension/CHANGELOG.md`);
  } else if (
    normalizeLineEndings(changelogBuf.toString('utf8')) !== normalizeLineEndings(expectedChangelog)
  ) {
    errors.push(`${pkgName}: extension/CHANGELOG.md does not match source vscode/CHANGELOG.md`);
  }

  for (const required of requiredEntries) {
    const entry = entries.get(required);
    if (!entry) {
      errors.push(`${pkgName}: missing required entry ${required}`);
    } else if (entry.uncompressedSize === 0) {
      errors.push(`${pkgName}: required entry ${required} is empty`);
    }
  }

  const reportedUnexpected = new Set();
  for (const forbidden of forbiddenEntries) {
    if (entries.has(forbidden)) {
      reportedUnexpected.add(forbidden);
      errors.push(`${pkgName}: unexpected entry ${forbidden}`);
    }
  }

  if (forbidBinDir) {
    for (const name of entries.keys()) {
      if (name.startsWith('extension/bin/') && !name.endsWith('/') && !reportedUnexpected.has(name)) {
        errors.push(`${pkgName}: unexpected binary entry ${name}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }
}

function verifyWindowsPackagePair({ win32VsixPath, universalVsixPath, extensionDir }) {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8'),
  );
  const expectedVersion = packageJson.version;
  const expectedChangelog = fs.readFileSync(path.join(extensionDir, 'CHANGELOG.md'), 'utf8');

  const errors = [];
  for (const check of [
    () =>
      verifyVsix({
        vsixPath: win32VsixPath,
        expectedVersion,
        expectedChangelog,
        targetPlatform: 'win32-x64',
        requiredEntries: WINDOWS_REQUIRED_ENTRIES,
      }),
    () =>
      verifyVsix({
        vsixPath: universalVsixPath,
        expectedVersion,
        expectedChangelog,
        targetPlatform: null,
        forbiddenEntries: WINDOWS_REQUIRED_ENTRIES,
        forbidBinDir: true,
      }),
  ]) {
    try {
      check();
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--win32' || flag === '--universal' || flag === '--extension') {
      const value = argv[++i];
      if (!value) {
        throw new Error(`Missing value for ${flag}`);
      }
      args[flag.slice(2)] = value;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  return args;
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (!args.win32 || !args.universal || !args.extension) {
      console.error(
        'Usage: node verify-vsix.cjs --win32 <win32-x64.vsix> --universal <universal.vsix> --extension <vscode-dir>',
      );
      process.exit(2);
    }
    verifyWindowsPackagePair({
      win32VsixPath: args.win32,
      universalVsixPath: args.universal,
      extensionDir: args.extension,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = {
  WINDOWS_REQUIRED_ENTRIES,
  readZipEntries,
  verifyVsix,
  verifyWindowsPackagePair,
};
