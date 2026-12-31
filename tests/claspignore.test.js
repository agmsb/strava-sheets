import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const REPO_ROOT = process.cwd();
const CLASPIGNORE_PATH = path.resolve(REPO_ROOT, '.claspignore');

function parseClaspIgnore(content) {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function globToRegExp(pattern) {
  let regex = '^';
  let i = 0;

  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      regex += '(?:.*/)?';
      i += 3;
    } else if (pattern.startsWith('**', i)) {
      regex += '.*';
      i += 2;
    } else if (pattern[i] === '*') {
      regex += '[^/]*';
      i += 1;
    } else if (pattern[i] === '?') {
      regex += '[^/]';
      i += 1;
    } else {
      regex += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }

  regex += '$';
  return new RegExp(regex);
}

function isIgnoredByClasp(relativePath, rules) {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  let ignored = false;

  for (const rule of rules) {
    const isNegated = rule.startsWith('!');
    const pattern = isNegated ? rule.slice(1) : rule;
    if (globToRegExp(pattern).test(normalized)) {
      ignored = !isNegated;
    }
  }

  return ignored;
}

function listRepoFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listRepoFiles(fullPath, baseDir));
    } else {
      results.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
    }
  }
  return results.sort();
}

describe('.claspignore allowlist rules', () => {
  const rules = parseClaspIgnore(fs.readFileSync(CLASPIGNORE_PATH, 'utf8'));

  it('defines a strict allowlist blocking all files except appsscript.json, code.js, and oauth.js', () => {
    expect(rules).toEqual([
      '**/**',
      '!appsscript.json',
      '!code.js',
      '!oauth.js',
    ]);
  });

  it('includes appsscript.json, code.js, and oauth.js for clasp push', () => {
    expect(isIgnoredByClasp('appsscript.json', rules)).toBe(false);
    expect(isIgnoredByClasp('code.js', rules)).toBe(false);
    expect(isIgnoredByClasp('oauth.js', rules)).toBe(false);
  });

  it('excludes tests, package manifests, docs, dotfiles, and nested files', () => {
    const excludedPaths = [
      'tests/code.test.js',
      'tests/claspignore.test.js',
      'package.json',
      'package-lock.json',
      'README.md',
      'LICENSE',
      '.gitignore',
      '.clasp.json',
      '.claspignore',
      'tests/code.js',
    ];

    for (const filePath of excludedPaths) {
      expect(isIgnoredByClasp(filePath, rules), `${filePath} should be ignored`).toBe(true);
    }
  });

  it('restricts the actual repository files pushed by clasp to only the three Apps Script files', () => {
    const repoFiles = listRepoFiles(REPO_ROOT);
    const includedFiles = repoFiles.filter((filePath) => !isIgnoredByClasp(filePath, rules));

    expect(includedFiles).toEqual([
      'appsscript.json',
      'code.js',
      'oauth.js',
    ]);
  });
});
