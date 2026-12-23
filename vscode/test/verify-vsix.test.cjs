'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

const { verifyWindowsPackagePair } = require('../scripts/verify-vsix.cjs');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content, options = {}] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const deflate = options.deflate !== false;
    const payload = deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeManifest(version, targetPlatform) {
  const targetAttr = targetPlatform ? ` TargetPlatform="${targetPlatform}"` : '';
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0">
  <Metadata>
    <Identity Language="en-US" Id="owlr" Version="${version}" Publisher="JJordan0C"${targetAttr} />
  </Metadata>
</PackageManifest>`;
}

function createFixtureDir(version = '0.1.32', changelog = '# Changelog\n\n## 0.1.32\n- Test release\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlr-vsix-test-'));
  const extensionDir = path.join(dir, 'vscode');
  fs.mkdirSync(extensionDir, { recursive: true });
  fs.writeFileSync(path.join(extensionDir, 'package.json'), JSON.stringify({ name: 'owlr', version }, null, 2));
  fs.writeFileSync(path.join(extensionDir, 'CHANGELOG.md'), changelog);
  return { dir, extensionDir, version, changelog };
}

function writePair(dir, { version, changelog, win32Files, universalFiles }) {
  const win32VsixPath = path.join(dir, `owlr-${version}-win32-x64.vsix`);
  const universalVsixPath = path.join(dir, `owlr-${version}.vsix`);

  const defaultWin32 = [
    ['extension.vsixmanifest', makeManifest(version, 'win32-x64')],
    ['extension/package.json', JSON.stringify({ name: 'owlr', version })],
    ['extension/CHANGELOG.md', changelog],
    ['extension/bin/owlr.exe', Buffer.from('MZ-cli'), { deflate: false }],
    ['extension/bin/owlr-setup.exe', Buffer.from('MZ-setup')],
  ];
  const defaultUniversal = [
    ['extension.vsixmanifest', makeManifest(version, null)],
    ['extension/package.json', JSON.stringify({ name: 'owlr', version })],
    ['extension/CHANGELOG.md', changelog.replace(/\n/g, '\r\n')],
  ];

  fs.writeFileSync(win32VsixPath, buildZip(win32Files || defaultWin32));
  fs.writeFileSync(universalVsixPath, buildZip(universalFiles || defaultUniversal));
  return { win32VsixPath, universalVsixPath };
}

test('verifyWindowsPackagePair passes for a valid win32-x64 and universal pair', () => {
  const fixture = createFixtureDir();
  try {
    const pair = writePair(fixture.dir, fixture);
    assert.doesNotThrow(() =>
      verifyWindowsPackagePair({
        ...pair,
        extensionDir: fixture.extensionDir,
      }),
    );

    const scriptPath = path.resolve(__dirname, '../scripts/verify-vsix.cjs');
    execFileSync(process.execPath, [
      scriptPath,
      '--win32',
      pair.win32VsixPath,
      '--universal',
      pair.universalVsixPath,
      '--extension',
      fixture.extensionDir,
    ]);
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('verifyWindowsPackagePair fails when a native Windows binary is missing', () => {
  const fixture = createFixtureDir();
  try {
    const pair = writePair(fixture.dir, {
      ...fixture,
      win32Files: [
        ['extension.vsixmanifest', makeManifest(fixture.version, 'win32-x64')],
        ['extension/package.json', JSON.stringify({ name: 'owlr', version: fixture.version })],
        ['extension/CHANGELOG.md', fixture.changelog],
        ['extension/bin/owlr-setup.exe', Buffer.from('MZ-setup')],
      ],
    });
    assert.throws(
      () => verifyWindowsPackagePair({ ...pair, extensionDir: fixture.extensionDir }),
      (err) => {
        assert.match(err.message, /owlr-0\.1\.32-win32-x64\.vsix/);
        assert.match(err.message, /missing required entry extension\/bin\/owlr\.exe/);
        return true;
      },
    );
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('verifyWindowsPackagePair fails when the universal archive contains a stale binary', () => {
  const fixture = createFixtureDir();
  try {
    const pair = writePair(fixture.dir, {
      ...fixture,
      universalFiles: [
        ['extension.vsixmanifest', makeManifest(fixture.version, null)],
        ['extension/package.json', JSON.stringify({ name: 'owlr', version: fixture.version })],
        ['extension/CHANGELOG.md', fixture.changelog],
        ['extension/bin/owlr-setup.exe', Buffer.from('MZ-stale')],
      ],
    });
    assert.throws(
      () => verifyWindowsPackagePair({ ...pair, extensionDir: fixture.extensionDir }),
      (err) => {
        assert.match(err.message, /owlr-0\.1\.32\.vsix/);
        assert.match(err.message, /unexpected entry extension\/bin\/owlr-setup\.exe/);
        return true;
      },
    );
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('verifyWindowsPackagePair catches manifest target, version, and changelog mismatches', () => {
  const fixture = createFixtureDir();
  try {
    const pair = writePair(fixture.dir, {
      ...fixture,
      win32Files: [
        ['extension.vsixmanifest', makeManifest('0.1.31', 'linux-x64')],
        ['extension/package.json', JSON.stringify({ name: 'owlr', version: '0.1.31' })],
        ['extension/CHANGELOG.md', '# Stale changelog\n'],
        ['extension/bin/owlr.exe', Buffer.from('MZ-cli')],
        ['extension/bin/owlr-setup.exe', Buffer.from('MZ-setup')],
      ],
      universalFiles: [
        ['extension.vsixmanifest', makeManifest(fixture.version, 'win32-x64')],
        ['extension/package.json', JSON.stringify({ name: 'owlr', version: fixture.version })],
        ['extension/CHANGELOG.md', fixture.changelog],
      ],
    });
    assert.throws(
      () => verifyWindowsPackagePair({ ...pair, extensionDir: fixture.extensionDir }),
      (err) => {
        assert.match(err.message, /extension\.vsixmanifest Version/);
        assert.match(err.message, /extension\.vsixmanifest TargetPlatform/);
        assert.match(err.message, /extension\/package\.json version/);
        assert.match(err.message, /extension\/CHANGELOG\.md does not match/);
        assert.match(err.message, /universal package must not declare TargetPlatform/);
        return true;
      },
    );
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
