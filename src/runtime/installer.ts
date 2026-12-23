import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repository = 'contractual-dev/contractual';
const signerWorkflow = `${repository}/.github/workflows/native-candidate.yml`;
const exactVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;

export interface NativeAsset {
  archive: string;
  executable: string;
}

export function selectNativeAsset(version: string, platform = process.platform, arch = process.arch): NativeAsset {
  if (!exactVersion.test(version)) {
    throw new Error('native-cli-version must be an exact release version (e.g. 1.2.3 or 1.2.3-beta.1)');
  }
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
    throw new Error(`Unsupported native CLI platform: ${platform}`);
  }
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Unsupported native CLI architecture: ${arch}`);
  }
  const os = platform === 'win32' ? 'windows' : platform;
  const goarch = arch === 'x64' ? 'amd64' : arch;
  return {
    archive: `contractual_${version}_${os}_${goarch}.${os === 'windows' ? 'zip' : 'tar.gz'}`,
    executable: os === 'windows' ? 'contractual.exe' : 'contractual',
  };
}

export function verifyChecksum(archivePath: string, assetName: string, checksums: string): void {
  // sha256sum manifests may use an optional '*' before binary-mode filenames.
  const entries = checksums.split(/\r?\n/).map(line => /^([a-fA-F0-9]{64})[ \t]+\*?([^\r\n]+)$/.exec(line));
  const matching = entries.filter(entry => entry?.[2] === assetName);
  if (matching.length !== 1) throw new Error(`Expected one SHA-256 checksum for ${assetName}`);
  const actual = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  if (actual !== matching[0]![1].toLowerCase()) throw new Error(`SHA-256 mismatch for ${assetName}`);
}

function gh(args: string[], token: string): string {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    env: { ...process.env, GH_TOKEN: token, GH_HOST: 'github.com' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

interface GitObject { type: string; sha: string }

function sourceDigest(tag: string, token: string): string {
  const ref = JSON.parse(gh(['api', '--hostname', 'github.com', `repos/${repository}/git/ref/tags/${tag}`], token)) as { object: GitObject };
  let object = ref.object;
  // The release process requires an annotated signed tag. Resolve it to the
  // source commit so provenance binds both the ref and its exact content.
  if (object?.type !== 'tag' || !/^[a-f0-9]{40}$/.test(object.sha)) {
    throw new Error(`Expected an annotated release tag: ${tag}`);
  }
  const annotated = JSON.parse(gh(['api', '--hostname', 'github.com', `repos/${repository}/git/tags/${object.sha}`], token)) as {
    object: GitObject;
    verification?: { verified: boolean };
  };
  object = annotated.object;
  if (!annotated.verification?.verified || object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(object.sha)) {
    throw new Error(`Release tag ${tag} must be signed and point to a commit`);
  }
  return object.sha;
}

async function download(tag: string, asset: string): Promise<Buffer> {
  const url = `https://github.com/${repository}/releases/download/${tag}/${asset}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed for ${asset} at ${tag}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Extract only the expected root executable from a verified release archive. */
export function extractNativeCli(archivePath: string, executable: string, destination: string, version: string): string {
  if (executable !== 'contractual' && executable !== 'contractual.exe') throw new Error('Invalid native executable name');
  const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const members = execFileSync(tar, ['-tf', archivePath], { encoding: 'utf8' }).split(/\r?\n/);
  if (members.filter(member => member === executable).length !== 1) {
    throw new Error(`Archive must contain one root ${executable} executable`);
  }
  mkdirSync(destination, { recursive: true });
  execFileSync(tar, ['-xf', archivePath, '-C', destination, executable], { stdio: 'pipe' });
  const path = join(destination, executable);
  if (!lstatSync(path).isFile()) throw new Error('Native CLI archive executable must be a regular file');
  if (process.platform !== 'win32') chmodSync(path, 0o755);
  const installedVersion = execFileSync(path, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (installedVersion !== version) throw new Error(`Native CLI version mismatch: expected ${version}, got ${installedVersion}`);
  return path;
}

/** Fetch a pinned release from the official repository and verify before extraction. */
export async function installNativeCli(version: string, token: string): Promise<string> {
  const asset = selectNativeAsset(version);
  const tag = `v${version}`;
  const digest = sourceDigest(tag, token);
  const directory = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'contractual-native-'));
  try {
    const archivePath = join(directory, asset.archive);
    const [archive, manifest] = await Promise.all([download(tag, asset.archive), download(tag, 'checksums.txt')]);
    writeFileSync(archivePath, archive, { flag: 'wx' });
    verifyChecksum(archivePath, asset.archive, manifest.toString('utf8'));
    gh([
      'attestation', 'verify', archivePath, '--repo', repository, '--hostname', 'github.com',
      '--signer-workflow', signerWorkflow, '--source-ref', `refs/tags/${tag}`, '--source-digest', digest,
      '--deny-self-hosted-runners',
    ], token);
    return extractNativeCli(archivePath, asset.executable, join(directory, 'bin'), version);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
