import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readReleaseNotes } from './release-notes.mjs';

export function checkVersion(version, lock, tag) {
  if ((version !== '1.2.4a' && !/^\d+\.\d+\.\d+$/.test(version)) || tag !== 'v' + version)
    throw new Error(`Expected a stable vX.Y.Z or v1.2.4a tag matching package.json (${version}), got ${tag}.`);
  if (lock.version !== version || lock.packages[''].version !== version)
    throw new Error('Synchronize package-lock.json with package.json before releasing.');
}

export async function checkPackages(directory, version, notes) {
  const prefix = 'Verilog-IDE-' + version;
  const files = ['win32-x64.zip', 'linux-x64.tar.gz', 'release-notes.md'].map(s => prefix + '-' + s);
  const path = name => resolve(directory, name);
  if (await readFile(path(files[2]), 'utf8') !== notes) throw new Error('Release notes differ from the tagged changelogs.');
  const assets = [];
  for (const name of [...files, 'SHA256SUMS.txt']) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path(name))) hash.update(chunk);
    assets.push({ name, file: path(name), sha: hash.digest('hex') });
  }
  const expected = assets.slice(0, 3).map(({ sha, name }) => sha + '  ' + name + '\n').join('');
  if (await readFile(path('SHA256SUMS.txt'), 'utf8') !== expected) throw new Error('Package checksum mismatch.');
  return assets;
}

function github(repo) {
  const gh = (args, data) => execFileSync('gh', args, {
    encoding: 'utf8', input: JSON.stringify(data), stdio: ['pipe', 'pipe', 'inherit'],
  }).trim();
  const api = (path, method = 'GET', data) => JSON.parse(gh(
    ['api', 'repos/' + repo + '/' + path, '-X', method, ...(data ? ['--input', '-'] : [])], data));
  return {
    commit: tag => gh(['api', 'repos/' + repo + '/commits/' + tag, '--jq', '.sha']),
    // The single-release-by-tag API omits drafts. Search authenticated pages instead.
    find: tag => gh(['api', 'repos/' + repo + '/releases', '--paginate', '--jq',
      `.[] | select(.tag_name == "${tag}") | .id`]),
    create: data => api('releases', 'POST', data).id,
    get: id => api('releases/' + id),
    upload: (tag, file) => gh(['release', 'upload', tag, file, '--repo', repo, '--clobber']),
    publish: (id, data) => api('releases/' + id, 'PATCH', data),
  };
}

export async function publish(client, { tag, commit, notes, assets }, pause = sleep) {
  const verifyTag = () => {
    if (client.commit(tag) !== commit) throw new Error(`${tag} no longer points to ${commit}.`);
  };
  verifyTag();
  const metadata = { name: 'Verilog IDE ' + tag, body: notes };
  // Existing tags can make GitHub report the default branch as target_commitish.
  // Bind resumable drafts to the exact build and remove the marker on publication.
  const marker = `<!-- verilog-ide-release:${commit} -->`;
  const id = client.find(tag) || client.create({
    ...metadata, body: marker + '\n' + notes, tag_name: tag, target_commitish: commit, draft: true,
  });
  const draft = () => {
    const release = client.get(id);
    if (!release.draft || release.tag_name !== tag || !release.body?.startsWith(marker))
      throw new Error(`Refusing to change a published or unrelated release for ${tag}.`);
    return release;
  };
  const matches = (release, asset) => release.assets.some(remote =>
    remote.name === asset.name && remote.state === 'uploaded' && remote.digest === 'sha256:' + asset.sha);
  for (const asset of assets) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (matches(draft(), asset)) break;
      try {
        client.upload(tag, asset.file);
        if (!matches(draft(), asset)) throw new Error('Remote checksum mismatch for ' + asset.name);
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        console.warn(`Retrying ${asset.name} after attempt ${attempt}.`);
        await pause(5000 * attempt);
      }
    }
  }
  verifyTag();
  const ready = draft();
  if (ready.assets.length !== assets.length || !assets.every(asset => matches(ready, asset)))
    throw new Error('Unexpected or incomplete release assets. Keeping the release as a draft.');
  const release = client.publish(id, { ...metadata, draft: false, prerelease: false, make_latest: 'legacy' });
  if (release.draft || release.tag_name !== tag) throw new Error('Publication failed.');
  return release.html_url;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const json = async file => JSON.parse(await readFile(file, 'utf8'));
  const { version } = await json('package.json');
  const mode = process.argv[2];
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_REPOSITORY } = process.env;
  const push = GITHUB_EVENT_NAME === 'push';
  const tag = push ? GITHUB_REF?.match(/^refs\/tags\/(.+)$/)?.[1] : 'v' + version;
  checkVersion(version, await json('package-lock.json'), tag);
  const notes = await readReleaseNotes(version);
  if (mode === '--check') process.exit(0);
  const assets = await checkPackages('output', version, notes);
  if (mode === '--verify') process.exit(0);
  if (mode !== '--publish' || !push || GITHUB_REF !== 'refs/tags/' + tag)
    throw new Error('Publishing requires a matching tag push.');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  console.log(await publish(github(GITHUB_REPOSITORY), { tag, commit, notes, assets }));
}
