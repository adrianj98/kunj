import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseKeepSync, keptWarning } from '../keepsync';
import { envFileText, PROFILE_HOOK_SCRIPT } from '../envfile';

describe('keep sync', () => {
  it('reads the script\'s lines and ignores anything else', () => {
    expect(parseKeepSync('applied\ta.env\nsame\tdir/b.md\nkept\tc\nfailed\td\nnoise\n\tx\n')).toEqual({ applied: ['a.env'], same: ['dir/b.md'], kept: ['c'], failed: ['d'] });
  });

  it('names the force command in its warning', () => {
    expect(keptWarning(['a', 'b'], 'feat')).toBe('keep files a, b changed in the container, so they are not replaced; kunj ct keep apply feat --force replaces them');
  });
});

describe('keepEntries', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kunj-keepsync-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('leaves out a path the line-based record cannot hold', () => {
    jest.isolateModules(() => {
      jest.doMock('../../keep', () => ({ getKeepDir: () => tmp, listKeptFiles: () => ['ok.env', 'bad\tname'] }));
      fs.writeFileSync(path.join(tmp, 'ok.env'), 'x');
      fs.writeFileSync(path.join(tmp, 'bad\tname'), 'y');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { keepEntries } = require('../keepsync');
      expect(keepEntries().map((e: { path: string }) => e.path)).toEqual(['ok.env']);
    });
  });
});

describe('env file', () => {
  it('quotes every value, sorts the names and leaves out what a shell could not hold', () => {
    expect(envFileText({ B: "it's", A: 'x y $HOME `id`', 'BAD-NAME': '1', ML: 'a\nb' })).toBe(
      "# Written by kunj ct start from container.env and secrets; replaced on every start\n" +
      "export A='x y $HOME `id`'\n" +
      "export B='it'\\''s'\n");
  });

  it('the profile hook holds no value and sources the user\'s own file', () => {
    expect(PROFILE_HOOK_SCRIPT).toContain('/etc/profile.d/kunj-env.sh');
    expect(PROFILE_HOOK_SCRIPT).toContain('$HOME/.kunj/env.sh');
  });
});
