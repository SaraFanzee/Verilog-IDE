import assert from 'node:assert/strict';
import test from 'node:test';
import { checkVersion, publish } from '../scripts/publish.mjs';
import { releaseNotes } from '../scripts/release-notes.mjs';

const tag = 'v2.0.0';
const commit = 'abc123';
const assets = ['windows', 'linux', 'notes', 'checksums'].map(name => ({ name, file: name, sha: name }));
const plan = { tag, commit, assets, notes: 'Release notes' };
const uploaded = name => ({ name, state: 'uploaded', digest: 'sha256:' + name });
const noWait = async () => {};

function fixture() {
  let release;
  const uploads = [];
  const client = {
    commit: () => commit,
    find: () => release?.id,
    create(data) {
      assert.equal(release, undefined);
      release = { ...data, id: 42, assets: [] };
      return release.id;
    },
    get(id) { assert.equal(id, 42); return release; },
    upload(version, name) {
      assert.equal(version, tag);
      assert.equal(release.draft, true);
      uploads.push(name);
      release.assets.push(uploaded(name));
    },
    publish(id, data) {
      assert.deepEqual(client.get(id).assets, assets.map(a => uploaded(a.name)));
      return Object.assign(release, data, { html_url: 'https://example.org/release' });
    },
  };
  return { client, uploads };
}

test('the v1.2.4a hotfix still requires a matching tag and lockfile', () => {
  const version = '1.2.4a';
  const lock = { version, packages: { '': { version } } };
  checkVersion(version, lock, 'v1.2.4a');
  assert.throws(() => checkVersion(version, lock, 'v1.2.4'), /tag/);
  assert.throws(() => checkVersion(version, { ...lock, version: '1.2.4' }, 'v1.2.4a'), /lock/);
  assert.throws(() => checkVersion('1.2.4b', lock, 'v1.2.4b'), /stable/);
});

test('the stable tag, lockfile and both changelogs must match the release', () => {
  const lock = { version: '2.0.0', packages: { '': { version: '2.0.0' } } };
  checkVersion('2.0.0', lock, tag);
  assert.throws(() => checkVersion('2.0.0', lock, 'v2.0.1'), /tag/);
  assert.throws(() => checkVersion('2.0.0-beta', lock, 'v2.0.0-beta'), /stable/);
  assert.throws(() => checkVersion('2.0.0', { ...lock, version: '1.0.0' }, tag), /lock/);
  const notes = '## v2.0.0\n\n- Change';
  assert.throws(() => releaseNotes(notes, '', '2.0.0'), /CHANGELOG.en/);
  assert.throws(() => releaseNotes(notes + '\n' + notes, notes, '2.0.0'), /Duplicate/);
});

test('recover a lost upload response, verify all assets and never overwrite a public release', async () => {
  const { client, uploads } = fixture();
  const upload = client.upload;
  client.upload = (...args) => {
    upload(...args);
    if (uploads.length === 1) throw new Error('Connection dropped');
  };
  await publish(client, plan, noWait);
  assert.deepEqual(uploads, assets.map(a => a.name));
  assert.equal(client.get(42).draft, false);
  assert.equal(client.get(42).body, plan.notes);
  await assert.rejects(publish(client, plan, noWait), /published/);
  assert.equal(uploads.length, 4);
});

test('failed uploads leave a resumable draft and skip already verified files', async () => {
  const { client, uploads } = fixture();
  const upload = client.upload;
  let failures = 0;
  client.upload = (...args) => {
    if (args[1] === 'linux') { failures++; throw new Error('Upload failed'); }
    upload(...args);
  };
  await assert.rejects(publish(client, plan, noWait), /Upload failed/);
  assert.equal(failures, 3);
  assert.equal(client.get(42).draft, true);
  client.upload = upload;
  await publish(client, plan, noWait);
  assert.deepEqual(uploads, assets.map(a => a.name));
});

test('a bad GitHub digest or moved tag prevents publication', async () => {
  const { client } = fixture();
  client.upload = () => {};
  await assert.rejects(publish(client, plan, noWait), /checksum/);
  const draft = client.get(42);
  draft.assets = assets.map(a => uploaded(a.name));
  draft.assets[0].digest = 'sha256:wrong';
  await assert.rejects(publish(client, plan, noWait), /checksum/);
  draft.assets[0] = uploaded('windows');
  let checks = 0;
  client.commit = () => ++checks === 1 ? commit : 'different';
  await assert.rejects(publish(client, plan, noWait), /no longer points/);
  assert.equal(draft.draft, true);
});

test('a pre-existing draft from outside this workflow is preserved', async () => {
  const { client, uploads } = fixture();
  client.create({ draft: true, tag_name: tag, body: 'Manual draft' });
  await assert.rejects(publish(client, plan, noWait), /unrelated/);
  assert.deepEqual(uploads, []);
});
