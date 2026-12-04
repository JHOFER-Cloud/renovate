import { isNonEmptyStringAndNotWhitespace, isTruthy } from '@sindresorhus/is';
import { quote } from 'shlex';
import { logger } from '../../../logger/index.ts';
import { findGithubToken } from '../../../util/check-token.ts';
import { getEnv } from '../../../util/env.ts';
import { exec } from '../../../util/exec/index.ts';
import type { ExecOptions, ExtraEnv } from '../../../util/exec/types.ts';
import {
  ensureCacheDir,
  getSiblingFileName,
  readLocalFile,
  writeLocalFile,
} from '../../../util/fs/index.ts';
import { getGitEnvironmentVariables } from '../../../util/git/auth.ts';
import { getRepoStatus } from '../../../util/git/index.ts';
import * as hostRules from '../../../util/host-rules.ts';
import { regEx } from '../../../util/regex.ts';
import { parseUrl } from '../../../util/url.ts';
import { updateVendorHashes } from '../nix-update/rehash.ts';
import type {
  UpdateArtifact,
  UpdateArtifactsConfig,
  UpdateArtifactsResult,
  Upgrade,
} from '../types.ts';
import { resolveToolConstraint } from '../util.ts';

// Only the nixpkgs input decides which toolchains produce vendor FODs, so
// other inputs moving cannot change their hashes.
function shouldUpdateVendorHashes(
  config: UpdateArtifactsConfig,
  updatedDeps: Upgrade[],
): boolean {
  if (!config.postUpdateOptions?.includes('nixUpdateVendorHashes')) {
    return false;
  }
  return (
    !!config.isLockFileMaintenance ||
    updatedDeps.some((dep) => dep.depName === 'nixpkgs')
  );
}

export async function updateArtifacts({
  packageFileName,
  config,
  updatedDeps,
  newPackageFileContent,
}: UpdateArtifact): Promise<UpdateArtifactsResult[] | null> {
  const lockFileName = getSiblingFileName(packageFileName, 'flake.lock');
  const existingLockFileContent = await readLocalFile(lockFileName);

  logger.trace({ packageFileName, updatedDeps }, 'nix.updateArtifacts');

  if (!existingLockFileContent) {
    logger.debug('No flake.lock found');
    return null;
  }

  await writeLocalFile(packageFileName, newPackageFileContent);

  let cmd = `nix --extra-experimental-features 'nix-command flakes' `;

  const token = findGithubToken(
    hostRules.find({
      hostType: 'github',
      url: 'https://api.github.com/',
    }),
  );

  // Per-org rules have matchHost like 'https://github.com/OrgName/' (set by cross-org trust groups)
  const accessTokenMap = new Map<string, string>();
  if (token) {
    accessTokenMap.set('github.com', token);
  }
  for (const rule of hostRules.getAll()) {
    if (rule.hostType !== 'github' || !rule.matchHost) {
      continue;
    }
    const ruleUrl = parseUrl(rule.matchHost);
    if (ruleUrl) {
      const pathParts = ruleUrl.pathname.split('/').filter(isTruthy);
      if (ruleUrl.hostname === 'github.com' && pathParts.length === 1) {
        const orgToken = findGithubToken(rule);
        if (orgToken) {
          accessTokenMap.set(`github.com/${pathParts[0]}`, orgToken);
        }
      }
    }
  }

  // Not argv: /proc/<pid>/cmdline is world-readable. In nix config whitespace
  // truncates a value and `#` opens a comment, so refuse rather than mangle.
  const tokenEntries: string[] = [];
  for (const [host, tok] of accessTokenMap) {
    if (regEx(/[\s#]/).test(tok)) {
      logger.warn(
        { host },
        'GitHub token is not expressible in NIX_CONFIG, not passing it to nix',
      );
    } else {
      tokenEntries.push(`${host}=${tok}`);
    }
  }
  const nixConfigEnv: ExtraEnv = {};
  if (tokenEntries.length > 0) {
    // Ours last: for a repeated host nix keeps the first value, so theirs wins.
    nixConfigEnv.NIX_CONFIG = [
      getEnv().NIX_CONFIG,
      `extra-access-tokens = ${tokenEntries.join(' ')}`,
    ]
      .filter(isNonEmptyStringAndNotWhitespace)
      .join('\n');
  }

  if (config.isLockFileMaintenance) {
    cmd += 'flake update';
  } else {
    const inputs = updatedDeps
      .map(({ depName }: { depName?: string }) => depName)
      .filter(isNonEmptyStringAndNotWhitespace)
      .map((depName: string) => quote(depName))
      .join(' ');
    cmd += `flake update ${inputs}`;
  }
  const execOptions: ExecOptions = {
    cwdFile: packageFileName,
    // extraEnv forwards it into the Docker sidecar but is only the lowest
    // precedence layer; env forces it past an ambient NIX_CONFIG.
    extraEnv: {
      ...getGitEnvironmentVariables({}),
      NIX_CACHE_HOME: await ensureCacheDir('nix'),
      ...nixConfigEnv,
    },
    env: nixConfigEnv,
    toolConstraints: [
      {
        toolName: 'nix',
        constraint: await resolveToolConstraint(config, 'nix'),
      },
    ],
    docker: {},
  };

  try {
    await exec(cmd, execOptions);

    const status = await getRepoStatus();
    if (!status.modified.includes(lockFileName)) {
      return null;
    }
    logger.debug('Returning updated flake.lock');
    const results: UpdateArtifactsResult[] = [
      {
        file: {
          type: 'addition',
          path: lockFileName,
          contents: await readLocalFile(lockFileName),
        },
      },
    ];
    if (shouldUpdateVendorHashes(config, updatedDeps)) {
      results.push(...(await updateVendorHashes(config)));
    }
    return results;
  } catch (err) {
    logger.warn({ err }, 'Error updating flake.lock');
    return [
      {
        artifactError: {
          fileName: lockFileName,
          stderr: err.message,
        },
      },
    ];
  }
}
