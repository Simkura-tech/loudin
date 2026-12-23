#!/usr/bin/env node
/**
 * set-version.js — set the shared app version across every package.json.
 *
 * The API and web ship together and report a single version (sidebar footer,
 * Settings → About, and GET /health). Keep root, apps/api and apps/web in
 * lockstep by running:
 *
 *     npm run set-version 1.2.3
 *
 * Replaces only the top-level "version" field in each file, leaving the rest
 * byte-for-byte unchanged so the diff stays minimal.
 */

const fs = require('fs');
const path = require('path');

const version = process.argv[2];
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

if (!version || !SEMVER.test(version)) {
  console.error('Usage: npm run set-version <x.y.z>');
  console.error('  e.g. npm run set-version 1.1.0');
  process.exit(1);
}

const root = path.resolve(__dirname, '..');
const files = [
  'package.json',
  path.join('apps', 'api', 'package.json'),
  path.join('apps', 'web', 'package.json'),
];

let changed = 0;
for (const rel of files) {
  const file = path.join(root, rel);
  const src = fs.readFileSync(file, 'utf8');
  // Only the first "version" field — the top-level package version.
  const next = src.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
  if (next === src) {
    console.warn(`!  ${rel}: version already ${version} (or no version field)`);
    continue;
  }
  fs.writeFileSync(file, next);
  console.log(`✓  ${rel} → ${version}`);
  changed++;
}

console.log(`\nSet version ${version} in ${changed} file(s).`);
